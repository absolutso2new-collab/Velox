use crate::ffmpeg::{hide_window, resolve_binaries};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompressJobRequest {
    pub id: String,
    pub input_path: String,
    pub output_dir: Option<String>,
    pub encoder: String,          // e.g. "av1_amf", "libsvtav1", "hevc_nvenc", "libx265"
    pub mode: String,             // "vmaf" | "quality" | "target_size"
    pub target_vmaf: f64,         // e.g. 95.0, 92.0, 88.0
    pub quality_crf: u32,         // 14..45 (lower = better)
    pub target_size_mb: f64,      // e.g. 50.0, 100.0
    pub speed_preset: String,     // "fast" | "balanced" | "max_compression"
    pub resolution: String,       // "orig" | "2160" | "1440" | "1080" | "720"
    pub fps: String,              // "orig" | "60" | "30"
    pub audio_mode: String,       // "opus_128" | "aac_192" | "aac_128" | "copy" | "none"
    pub container: String,        // "mp4" | "mkv" | "webm"
    pub trim_start: Option<f64>,  // seconds
    pub trim_end: Option<f64>,    // seconds
    pub duration_sec: f64,
    pub keep_metadata: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProgressEvent {
    pub id: String,
    pub stage: String, // "vmaf_tuning" | "encoding" | "done" | "cancelled" | "error"
    pub detail: String,
    pub percent: f64,
    pub speed: String,
    pub eta_sec: f64,
    pub current_size_bytes: u64,
    pub chosen_crf: Option<u32>,
    pub measured_vmaf: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompressResult {
    pub id: String,
    pub output_path: String,
    pub input_size_bytes: u64,
    pub output_size_bytes: u64,
    pub saved_percent: f64,
    pub elapsed_sec: f64,
    pub chosen_crf: Option<u32>,
    pub measured_vmaf: Option<f64>,
}

pub struct EngineState {
    pub cancelled: Arc<AtomicBool>,
    pub active_pid: Arc<Mutex<Option<u32>>>,
}

impl Default for EngineState {
    fn default() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            active_pid: Arc::new(Mutex::new(None)),
        }
    }
}

pub async fn kill_active_process(state: &EngineState) {
    state.cancelled.store(true, Ordering::SeqCst);
    let pid_opt = { *state.active_pid.lock().await };
    if let Some(pid) = pid_opt {
        #[cfg(windows)]
        {
            let mut k = Command::new("taskkill");
            hide_window(&mut k);
            let _ = k.args(["/PID", &pid.to_string(), "/T", "/F"]).status().await;
        }
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill").args(["-9", &pid.to_string()]).status().await;
        }
    }
}

fn build_output_path(req: &CompressJobRequest) -> PathBuf {
    let input = Path::new(&req.input_path);
    let stem = input
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "video".into());
    let dir = req
        .output_dir
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| input.parent().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."));

    let ext = match req.container.as_str() {
        "mkv" => "mkv",
        "webm" => "webm",
        _ => "mp4",
    };

    let base_name = format!("{stem}_velox.{ext}");
    let mut candidate = dir.join(&base_name);
    let mut idx = 2u32;
    while candidate.exists() {
        candidate = dir.join(format!("{stem}_velox_{idx}.{ext}"));
        idx += 1;
    }
    candidate
}

fn build_video_filter(req: &CompressJobRequest) -> Option<String> {
    let mut filters: Vec<String> = Vec::new();
    match req.resolution.as_str() {
        "2160" => filters.push("scale=-2:'min(2160,ih)'".into()),
        "1440" => filters.push("scale=-2:'min(1440,ih)'".into()),
        "1080" => filters.push("scale=-2:'min(1080,ih)'".into()),
        "720" => filters.push("scale=-2:'min(720,ih)'".into()),
        _ => {}
    }
    match req.fps.as_str() {
        "60" => filters.push("fps=60".into()),
        "30" => filters.push("fps=30".into()),
        _ => {}
    }
    if filters.is_empty() {
        None
    } else {
        Some(filters.join(","))
    }
}

fn push_encoder_quality_args(args: &mut Vec<String>, encoder: &str, q: u32, speed: &str) {
    args.extend(["-c:v".into(), encoder.into()]);
    match encoder {
        "libsvtav1" => {
            let preset = match speed {
                "fast" => "8",
                "max_compression" => "4",
                _ => "6",
            };
            args.extend([
                "-crf".into(),
                q.to_string(),
                "-preset".into(),
                preset.into(),
                "-pix_fmt".into(),
                "yuv420p10le".into(),
                "-svtav1-params".into(),
                "tune=0".into(),
            ]);
        }
        "libx265" => {
            let preset = match speed {
                "fast" => "fast",
                "max_compression" => "slow",
                _ => "medium",
            };
            args.extend([
                "-crf".into(),
                q.to_string(),
                "-preset".into(),
                preset.into(),
                "-pix_fmt".into(),
                "yuv420p10le".into(),
                "-tag:v".into(),
                "hvc1".into(),
            ]);
        }
        "libx264" => {
            let preset = match speed {
                "fast" => "fast",
                "max_compression" => "slow",
                _ => "medium",
            };
            args.extend([
                "-crf".into(),
                q.to_string(),
                "-preset".into(),
                preset.into(),
                "-pix_fmt".into(),
                "yuv420p".into(),
            ]);
        }
        "av1_amf" => {
            let qual = match speed {
                "fast" => "speed",
                "max_compression" => "high_quality",
                _ => "quality",
            };
            // AMF AV1 uses qvbr/cqp; qp_i/qp_p in 0..255 scale or 1..63? AMF AV1 accepts qp_i/qp_p 1..255 (typical 100..180) OR cqp_q in ffmpeg 8/9:
            // Map standard CRF 16..45 -> AMF AV1 QP 70..200
            let amf_qp = ((q as f64 - 14.0) * 4.2 + 72.0).clamp(50.0, 220.0) as u32;
            args.extend([
                "-rc".into(),
                "cqp".into(),
                "-qp_i".into(),
                amf_qp.to_string(),
                "-qp_p".into(),
                amf_qp.to_string(),
                "-quality".into(),
                qual.into(),
            ]);
        }
        "hevc_amf" | "h264_amf" => {
            let qual = match speed {
                "fast" => "speed",
                "max_compression" => "quality",
                _ => "balanced",
            };
            let qp = q.clamp(14, 48);
            args.extend([
                "-rc".into(),
                "cqp".into(),
                "-qp_i".into(),
                qp.to_string(),
                "-qp_p".into(),
                qp.to_string(),
                "-quality".into(),
                qual.into(),
            ]);
            if encoder == "hevc_amf" {
                args.extend(["-tag:v".into(), "hvc1".into()]);
            }
        }
        "av1_nvenc" | "hevc_nvenc" | "h264_nvenc" => {
            let preset = match speed {
                "fast" => "p4",
                "max_compression" => "p7",
                _ => "p6",
            };
            args.extend([
                "-rc".into(),
                "vbr".into(),
                "-cq".into(),
                q.clamp(14, 48).to_string(),
                "-b:v".into(),
                "0".into(),
                "-preset".into(),
                preset.into(),
                "-spatial-aq".into(),
                "1".into(),
            ]);
            if encoder == "hevc_nvenc" {
                args.extend(["-tag:v".into(), "hvc1".into()]);
            }
        }
        "av1_qsv" | "hevc_qsv" | "h264_qsv" => {
            let preset = match speed {
                "fast" => "faster",
                "max_compression" => "veryslow",
                _ => "medium",
            };
            args.extend([
                "-global_quality".into(),
                q.clamp(14, 48).to_string(),
                "-preset".into(),
                preset.into(),
            ]);
            if encoder == "hevc_qsv" {
                args.extend(["-tag:v".into(), "hvc1".into()]);
            }
        }
        _ => {
            args.extend(["-crf".into(), q.to_string()]);
        }
    }
}

fn push_encoder_bitrate_args(args: &mut Vec<String>, encoder: &str, video_kbps: u64, speed: &str) {
    args.extend(["-c:v".into(), encoder.into()]);
    let bv = format!("{video_kbps}k");
    let maxr = format!("{}k", (video_kbps as f64 * 1.35) as u64);
    let bufs = format!("{}k", video_kbps * 2);
    args.extend([
        "-b:v".into(),
        bv,
        "-maxrate".into(),
        maxr,
        "-bufsize".into(),
        bufs,
    ]);
    match encoder {
        "libsvtav1" => {
            let preset = if speed == "fast" { "8" } else { "6" };
            args.extend(["-preset".into(), preset.into(), "-pix_fmt".into(), "yuv420p10le".into()]);
        }
        "libx265" => {
            let preset = if speed == "fast" { "fast" } else { "medium" };
            args.extend([
                "-preset".into(),
                preset.into(),
                "-pix_fmt".into(),
                "yuv420p10le".into(),
                "-tag:v".into(),
                "hvc1".into(),
            ]);
        }
        "libx264" => {
            let preset = if speed == "fast" { "fast" } else { "medium" };
            args.extend(["-preset".into(), preset.into(), "-pix_fmt".into(), "yuv420p".into()]);
        }
        "hevc_amf" | "hevc_nvenc" | "hevc_qsv" => {
            args.extend(["-tag:v".into(), "hvc1".into()]);
        }
        _ => {}
    }
}

fn push_audio_args(args: &mut Vec<String>, audio_mode: &str, container: &str) {
    match audio_mode {
        "none" => {
            args.push("-an".into());
        }
        "copy" => {
            args.extend(["-c:a".into(), "copy".into()]);
        }
        "opus_128" => {
            args.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), "128k".into()]);
        }
        "aac_128" => {
            if container == "webm" {
                args.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), "128k".into()]);
            } else {
                args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "128k".into()]);
            }
        }
        _ => {
            // aac_192 default
            if container == "webm" {
                args.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), "160k".into()]);
            } else {
                args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "192k".into()]);
            }
        }
    }
}

fn audio_kbps_estimate(audio_mode: &str) -> f64 {
    match audio_mode {
        "none" => 0.0,
        "opus_128" | "aac_128" => 128.0,
        "aac_192" => 192.0,
        "copy" => 192.0,
        _ => 128.0,
    }
}

/// Binary search CRF/QP on short samples using FFmpeg's built-in libvmaf
async fn tune_vmaf_crf(
    app: &tauri::AppHandle,
    ffmpeg: &Path,
    req: &CompressJobRequest,
    eff_start: f64,
    eff_dur: f64,
    state: &EngineState,
) -> Result<(u32, f64), String> {
    let tmp_dir = std::env::temp_dir().join(format!("velox_vmaf_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;

    // Pick 1..3 representative sample offsets
    let sample_len = eff_dur.min(2.5).max(0.8);
    let offsets: Vec<f64> = if eff_dur >= 18.0 {
        vec![
            eff_start + eff_dur * 0.22,
            eff_start + eff_dur * 0.52,
            eff_start + eff_dur * 0.78,
        ]
    } else if eff_dur >= 8.0 {
        vec![eff_start + eff_dur * 0.25, eff_start + eff_dur * 0.65]
    } else {
        vec![eff_start + (eff_dur - sample_len).max(0.0) * 0.5]
    };

    let vf = build_video_filter(req);

    // Search range depends on encoder
    let mut low: i32 = 16;
    let mut high: i32 = if req.encoder.contains("av1") { 44 } else { 38 };
    let mut best_crf: u32 = 26;
    let mut best_vmaf: f64 = 0.0;

    let max_iters = 5;
    for iter in 1..=max_iters {
        if state.cancelled.load(Ordering::SeqCst) {
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Err("Отменено пользователем".into());
        }
        if low > high {
            break;
        }
        let mid = ((low + high) / 2) as u32;

        let _ = app.emit(
            "velox-progress",
            ProgressEvent {
                id: req.id.clone(),
                stage: "vmaf_tuning".into(),
                detail: format!(
                    "VMAF-анализ ({iter}/{max_iters}): тест качества Q={mid} (цель {:.0})...",
                    req.target_vmaf
                ),
                percent: (iter as f64 / (max_iters as f64 + 1.0)) * 18.0,
                speed: String::new(),
                eta_sec: 0.0,
                current_size_bytes: 0,
                chosen_crf: Some(mid),
                measured_vmaf: if best_vmaf > 0.0 { Some(best_vmaf) } else { None },
            },
        );

        let mut scores = Vec::new();
        for (si, &off) in offsets.iter().enumerate() {
            if state.cancelled.load(Ordering::SeqCst) {
                let _ = std::fs::remove_dir_all(&tmp_dir);
                return Err("Отменено пользователем".into());
            }
            let sample_out = tmp_dir.join(format!("s_{iter}_{si}.mkv"));
            let mut enc_args: Vec<String> = vec![
                "-hide_banner".into(),
                "-loglevel".into(),
                "error".into(),
                "-y".into(),
                "-ss".into(),
                format!("{off:.2}"),
                "-t".into(),
                format!("{sample_len:.2}"),
                "-i".into(),
                req.input_path.clone(),
                "-an".into(),
                "-sn".into(),
            ];
            if let Some(ref f) = vf {
                enc_args.extend(["-vf".into(), f.clone()]);
            }
            push_encoder_quality_args(&mut enc_args, &req.encoder, mid, &req.speed_preset);
            enc_args.push(sample_out.to_string_lossy().to_string());

            let mut ecmd = Command::new(ffmpeg);
            hide_window(&mut ecmd);
            ecmd.args(&enc_args).stdout(Stdio::null()).stderr(Stdio::null());
            let ok = ecmd.status().await.map(|s| s.success()).unwrap_or(false);
            if !ok || !sample_out.is_file() {
                continue;
            }

            // Compute libvmaf against reference segment
            let filter_complex = if let Some(ref f) = vf {
                format!(
                    "[1:v]{f},setpts=PTS-STARTPTS[ref];[0:v]setpts=PTS-STARTPTS[dist];[dist][ref]libvmaf=n_subsample=4:n_threads=0"
                )
            } else {
                "[0:v]setpts=PTS-STARTPTS[dist];[1:v]setpts=PTS-STARTPTS[ref];[dist][ref]libvmaf=n_subsample=4:n_threads=0".into()
            };

            let mut vcmd = Command::new(ffmpeg);
            hide_window(&mut vcmd);
            let vout = vcmd
                .args([
                    "-hide_banner",
                    "-i",
                    &sample_out.to_string_lossy(),
                    "-ss",
                    &format!("{off:.2}"),
                    "-t",
                    &format!("{sample_len:.2}"),
                    "-i",
                    &req.input_path,
                    "-lavfi",
                    &filter_complex,
                    "-f",
                    "null",
                    "-",
                ])
                .output()
                .await;

            let _ = std::fs::remove_file(&sample_out);
            if let Ok(o) = vout {
                let stderr = String::from_utf8_lossy(&o.stderr);
                if let Some(score) = parse_vmaf_score(&stderr) {
                    scores.push(score);
                }
            }
        }

        if scores.is_empty() {
            // libvmaf unavailable or failed on this stream; fallback cleanly
            let _ = std::fs::remove_dir_all(&tmp_dir);
            return Ok((req.quality_crf, 0.0));
        }

        let avg_vmaf = scores.iter().sum::<f64>() / scores.len() as f64;
        if avg_vmaf >= req.target_vmaf {
            // Meets quality -> try even higher CRF (smaller file!)
            best_crf = mid;
            best_vmaf = avg_vmaf;
            low = mid as i32 + 1;
        } else {
            // Below target -> lower CRF (higher quality)
            if best_vmaf == 0.0 {
                best_crf = mid;
                best_vmaf = avg_vmaf;
            }
            high = mid as i32 - 1;
        }
    }

    let _ = std::fs::remove_dir_all(&tmp_dir);
    Ok((best_crf, (best_vmaf * 100.0).round() / 100.0))
}

fn parse_vmaf_score(stderr: &str) -> Option<f64> {
    for line in stderr.lines().rev() {
        if let Some(pos) = line.find("VMAF score:") {
            let rest = line[pos + "VMAF score:".len()..].trim();
            if let Some(tok) = rest.split_whitespace().next() {
                if let Ok(val) = tok.parse::<f64>() {
                    return Some(val);
                }
            }
        }
    }
    None
}

pub async fn compress_video_impl(
    app: &tauri::AppHandle,
    req: CompressJobRequest,
    state: &EngineState,
) -> Result<CompressResult, String> {
    state.cancelled.store(false, Ordering::SeqCst);
    let (ffmpeg, _) = resolve_binaries().ok_or("FFmpeg не найден")?;

    let input_meta = std::fs::metadata(&req.input_path).map_err(|e| e.to_string())?;
    let input_size_bytes = input_meta.len();
    let output_path = build_output_path(&req);

    let eff_start = req.trim_start.unwrap_or(0.0).max(0.0);
    let eff_end = req
        .trim_end
        .filter(|&e| e > eff_start + 0.1)
        .unwrap_or(req.duration_sec);
    let eff_dur = (eff_end - eff_start).max(0.5);

    let started = std::time::Instant::now();

    let mut chosen_crf: Option<u32> = None;
    let mut measured_vmaf: Option<f64> = None;

    if req.mode == "vmaf" {
        let (crf, vmaf) = tune_vmaf_crf(app, &ffmpeg, &req, eff_start, eff_dur, state).await?;
        chosen_crf = Some(crf);
        if vmaf > 0.0 {
            measured_vmaf = Some(vmaf);
        }
    } else if req.mode == "quality" {
        chosen_crf = Some(req.quality_crf);
    }

    if state.cancelled.load(Ordering::SeqCst) {
        return Err("Отменено пользователем".into());
    }

    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
    ];

    if eff_start > 0.05 {
        args.extend(["-ss".into(), format!("{eff_start:.3}")]);
    }
    args.extend(["-i".into(), req.input_path.clone()]);
    if req.trim_end.is_some() && eff_end < req.duration_sec - 0.05 {
        args.extend(["-t".into(), format!("{eff_dur:.3}")]);
    }

    if let Some(vf) = build_video_filter(&req) {
        args.extend(["-vf".into(), vf]);
    }

    if req.mode == "target_size" {
        let total_kbps = (req.target_size_mb * 8192.0 * 0.96) / eff_dur;
        let audio_k = audio_kbps_estimate(&req.audio_mode);
        let video_kbps = (total_kbps - audio_k).max(150.0) as u64;
        push_encoder_bitrate_args(&mut args, &req.encoder, video_kbps, &req.speed_preset);
    } else {
        let q = chosen_crf.unwrap_or(req.quality_crf);
        push_encoder_quality_args(&mut args, &req.encoder, q, &req.speed_preset);
    }

    push_audio_args(&mut args, &req.audio_mode, &req.container);

    if req.keep_metadata {
        args.extend(["-map_metadata".into(), "0".into()]);
    } else {
        args.extend(["-map_metadata".into(), "-1".into()]);
    }

    if req.container == "mp4" {
        args.extend(["-movflags".into(), "+faststart".into()]);
    }

    args.extend([
        "-progress".into(),
        "pipe:1".into(),
        "-nostats".into(),
        output_path.to_string_lossy().to_string(),
    ]);

    let mut cmd = Command::new(&ffmpeg);
    hide_window(&mut cmd);
    cmd.args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("Не удалось запустить FFmpeg: {e}"))?;
    {
        let mut guard = state.active_pid.lock().await;
        *guard = child.id();
    }

    let stdout = child.stdout.take().ok_or("No stdout")?;
    let mut reader = BufReader::new(stdout).lines();

    let mut cur_out_time_us: f64 = 0.0;
    let mut cur_speed = String::new();
    let mut cur_size: u64 = 0;

    let base_pct = if req.mode == "vmaf" { 18.0 } else { 0.0 };
    let span_pct = 100.0 - base_pct;

    while let Ok(Some(line)) = reader.next_line().await {
        if let Some(val) = line.strip_prefix("out_time_us=") {
            if let Ok(us) = val.trim().parse::<f64>() {
                cur_out_time_us = us.max(0.0);
            }
        } else if let Some(val) = line.strip_prefix("speed=") {
            cur_speed = val.trim().to_string();
        } else if let Some(val) = line.strip_prefix("total_size=") {
            if let Ok(sz) = val.trim().parse::<u64>() {
                cur_size = sz;
            }
        } else if line.starts_with("progress=") {
            let done_sec = cur_out_time_us / 1_000_000.0;
            let raw_pct = (done_sec / eff_dur).clamp(0.0, 1.0);
            let pct = (base_pct + raw_pct * span_pct).min(99.5);
            let speed_num = cur_speed
                .trim_end_matches('x')
                .parse::<f64>()
                .unwrap_or(0.0);
            let eta = if speed_num > 0.01 {
                ((eff_dur - done_sec).max(0.0)) / speed_num
            } else {
                0.0
            };

            let detail = match (chosen_crf, measured_vmaf) {
                (Some(c), Some(v)) => format!("Кодирование (Q={c}, VMAF {v:.1})"),
                (Some(c), None) => format!("Кодирование (Q={c})"),
                _ => "Кодирование под целевой размер...".into(),
            };

            let _ = app.emit(
                "velox-progress",
                ProgressEvent {
                    id: req.id.clone(),
                    stage: "encoding".into(),
                    detail,
                    percent: pct,
                    speed: cur_speed.clone(),
                    eta_sec: eta,
                    current_size_bytes: cur_size,
                    chosen_crf,
                    measured_vmaf,
                },
            );
        }
    }

    let output = child.wait_with_output().await.map_err(|e| e.to_string())?;
    {
        let mut guard = state.active_pid.lock().await;
        *guard = None;
    }

    if state.cancelled.load(Ordering::SeqCst) {
        let _ = std::fs::remove_file(&output_path);
        let _ = app.emit(
            "velox-progress",
            ProgressEvent {
                id: req.id.clone(),
                stage: "cancelled".into(),
                detail: "Отменено".into(),
                percent: 0.0,
                speed: String::new(),
                eta_sec: 0.0,
                current_size_bytes: 0,
                chosen_crf,
                measured_vmaf,
            },
        );
        return Err("Отменено пользователем".into());
    }

    if !output.status.success() {
        let _ = std::fs::remove_file(&output_path);
        let err_txt = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let short_err = err_txt
            .lines()
            .rev()
            .take(3)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join(" | ");
        return Err(if short_err.is_empty() {
            "Ошибка кодирования FFmpeg".into()
        } else {
            short_err
        });
    }

    let output_size_bytes = std::fs::metadata(&output_path)
        .map(|m| m.len())
        .unwrap_or(0);
    let saved_percent = if input_size_bytes > 0 {
        ((1.0 - (output_size_bytes as f64 / input_size_bytes as f64)) * 1000.0).round() / 10.0
    } else {
        0.0
    };
    let elapsed_sec = (started.elapsed().as_secs_f64() * 10.0).round() / 10.0;

    let _ = app.emit(
        "velox-progress",
        ProgressEvent {
            id: req.id.clone(),
            stage: "done".into(),
            detail: "Готово".into(),
            percent: 100.0,
            speed: cur_speed,
            eta_sec: 0.0,
            current_size_bytes: output_size_bytes,
            chosen_crf,
            measured_vmaf,
        },
    );

    Ok(CompressResult {
        id: req.id,
        output_path: output_path.to_string_lossy().to_string(),
        input_size_bytes,
        output_size_bytes,
        saved_percent,
        elapsed_sec,
        chosen_crf,
        measured_vmaf,
    })
}
