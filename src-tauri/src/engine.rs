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

fn is_hw_encoder(encoder: &str) -> bool {
    encoder.ends_with("_amf") || encoder.ends_with("_nvenc") || encoder.ends_with("_qsv")
}

fn push_encoder_quality_args(args: &mut Vec<String>, encoder: &str, q: u32, speed: &str) {
    let cpu_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    args.extend(["-c:v".into(), encoder.into()]);
    match encoder {
        "libsvtav1" => {
            let preset = match speed {
                "fast" => "9",
                "max_compression" => if cpu_threads >= 12 { "5" } else { "6" },
                _ => if cpu_threads >= 12 { "6" } else { "8" },
            };
            args.extend([
                "-crf".into(),
                q.to_string(),
                "-preset".into(),
                preset.into(),
                "-pix_fmt".into(),
                "yuv420p10le".into(),
                "-svtav1-params".into(),
                "tune=0:fast-decode=1".into(),
            ]);
        }
        "libx265" => {
            let preset = match speed {
                "fast" => "veryfast",
                "max_compression" => if cpu_threads >= 12 { "medium" } else { "fast" },
                _ => "fast",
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
                "fast" => "veryfast",
                "max_compression" => "medium",
                _ => "fast",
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
                "max_compression" => "quality",
                _ => "balanced",
            };
            let amf_qp = ((q as f64 - 14.0) * 3.8 + 56.0).clamp(40.0, 210.0) as u32;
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
                "fast" => "p3",
                "max_compression" => "p6",
                _ => "p5",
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
                "fast" => "veryfast",
                "max_compression" => "slow",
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
    if encoder.ends_with("_amf") {
        args.extend(["-rc".into(), "vbr_peak".into()]);
    }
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
            let preset = if speed == "fast" { "9" } else { "7" };
            args.extend(["-preset".into(), preset.into(), "-pix_fmt".into(), "yuv420p10le".into()]);
        }
        "libx265" => {
            let preset = if speed == "fast" { "veryfast" } else { "fast" };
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
            let preset = if speed == "fast" { "veryfast" } else { "fast" };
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
            if container == "webm" {
                args.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), "128k".into()]);
            } else {
                args.extend(["-c:a".into(), "copy".into()]);
            }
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

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Fast 3-step binary search CRF/QP on 1-2 short 1.5s samples using libvmaf (n_subsample=8)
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
    let _guard = TempDirGuard(tmp_dir.clone());

    let sample_len = eff_dur.min(1.5).max(0.7);
    let offsets: Vec<f64> = if eff_dur >= 12.0 {
        vec![eff_start + eff_dur * 0.30, eff_start + eff_dur * 0.70]
    } else {
        vec![eff_start + (eff_dur - sample_len).max(0.0) * 0.5]
    };

    let vf = build_video_filter(req);

    // Narrow search range around realistic target VMAF for 3x faster convergence
    let mut low: i32 = if req.target_vmaf >= 94.0 { 16 } else { 20 };
    let mut high: i32 = if req.encoder.contains("av1") { 44 } else { 38 };
    let mut best_crf: u32 = req.quality_crf;
    let mut best_vmaf: f64 = 0.0;
    let mut met_target = false;

    let max_iters = 3;
    for iter in 1..=max_iters {
        if state.cancelled.load(Ordering::SeqCst) {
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
                    "VMAF ({iter}/{max_iters}): Q={mid} (цель {:.0})",
                    req.target_vmaf
                ),
                percent: (iter as f64 / (max_iters as f64 + 1.0)) * 12.0,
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
                "-map".into(),
                "0:v:0".into(),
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
            let mut child = match ecmd.spawn() {
                Ok(c) => c,
                Err(_) => continue,
            };
            {
                let mut g = state.active_pid.lock().await;
                *g = child.id();
            }
            let ok = child.wait().await.map(|s| s.success()).unwrap_or(false);
            {
                let mut g = state.active_pid.lock().await;
                *g = None;
            }
            if state.cancelled.load(Ordering::SeqCst) {
                return Err("Отменено пользователем".into());
            }
            if !ok || !sample_out.is_file() {
                continue;
            }

            let filter_complex = if let Some(ref f) = vf {
                format!(
                    "[1:v]{f},setpts=PTS-STARTPTS[ref];[0:v]setpts=PTS-STARTPTS[dist];[dist][ref]libvmaf=n_subsample=8:n_threads=0"
                )
            } else {
                "[0:v]setpts=PTS-STARTPTS[dist];[1:v]setpts=PTS-STARTPTS[ref];[dist][ref]libvmaf=n_subsample=8:n_threads=0".into()
            };

            let mut vcmd = Command::new(ffmpeg);
            hide_window(&mut vcmd);
            vcmd.args([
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
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

            if let Ok(vchild) = vcmd.spawn() {
                {
                    let mut g = state.active_pid.lock().await;
                    *g = vchild.id();
                }
                let vout = vchild.wait_with_output().await;
                {
                    let mut g = state.active_pid.lock().await;
                    *g = None;
                }
                let _ = std::fs::remove_file(&sample_out);
                if state.cancelled.load(Ordering::SeqCst) {
                    return Err("Отменено пользователем".into());
                }
                if let Ok(o) = vout {
                    let stderr = String::from_utf8_lossy(&o.stderr);
                    if let Some(score) = parse_vmaf_score(&stderr) {
                        scores.push(score);
                    }
                }
            } else {
                let _ = std::fs::remove_file(&sample_out);
            }
        }

        if scores.is_empty() {
            return Ok((req.quality_crf, 0.0));
        }

        let avg_vmaf = scores.iter().sum::<f64>() / scores.len() as f64;
        if avg_vmaf >= req.target_vmaf {
            met_target = true;
            best_crf = mid;
            best_vmaf = avg_vmaf;
            if avg_vmaf - req.target_vmaf <= 0.8 {
                break;
            }
            low = mid as i32 + 1;
        } else {
            if !met_target && avg_vmaf > best_vmaf {
                best_crf = mid;
                best_vmaf = avg_vmaf;
            }
            high = mid as i32 - 1;
        }
    }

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

async fn run_ffmpeg_encode_pass(
    app: &tauri::AppHandle,
    ffmpeg: &Path,
    req: &CompressJobRequest,
    output_path: &Path,
    eff_start: f64,
    eff_end: f64,
    eff_dur: f64,
    chosen_crf: Option<u32>,
    measured_vmaf: Option<f64>,
    use_hwaccel_decode: bool,
    state: &EngineState,
) -> Result<(bool, String, String), String> {
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-y".into(),
    ];

    if use_hwaccel_decode {
        args.extend(["-hwaccel".into(), "auto".into()]);
    }

    if eff_start > 0.05 {
        args.extend(["-ss".into(), format!("{eff_start:.3}")]);
    }
    args.extend(["-i".into(), req.input_path.clone()]);
    if req.trim_end.is_some() && eff_end < req.duration_sec - 0.05 {
        args.extend(["-t".into(), format!("{eff_dur:.3}")]);
    }

    // Explicit stream mapping avoids crashes on iPhone/camera tmcd/data streams
    args.extend(["-map".into(), "0:v:0".into()]);
    if req.audio_mode != "none" {
        args.extend(["-map".into(), "0:a:0?".into()]);
    }

    if let Some(vf) = build_video_filter(req) {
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

    let mut cmd = Command::new(ffmpeg);
    hide_window(&mut cmd);
    cmd.args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Не удалось запустить FFmpeg: {e}"))?;
    {
        let mut guard = state.active_pid.lock().await;
        *guard = child.id();
    }

    // Drain stderr concurrently to prevent 64KB pipe buffer deadlocks on large files (10-100+ GB)
    let stderr_pipe = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(pipe) = stderr_pipe {
            let mut r = BufReader::new(pipe).lines();
            while let Ok(Some(line)) = r.next_line().await {
                if buf.len() > 8192 {
                    buf.drain(..buf.len() - 4096);
                }
                buf.push_str(&line);
                buf.push('\n');
            }
        }
        buf
    });

    let stdout = child.stdout.take().ok_or("No stdout")?;
    let mut reader = BufReader::new(stdout).lines();

    let mut cur_out_time_us: f64 = 0.0;
    let mut cur_speed = String::new();
    let mut cur_size: u64 = 0;

    let base_pct = if req.mode == "vmaf" { 12.0 } else { 0.0 };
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
                (Some(c), Some(v)) => format!("Q={c} · VMAF {v:.1}"),
                (Some(c), None) => format!("Q={c}"),
                _ => "Кодирование".into(),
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

    let status = child.wait().await.map_err(|e| e.to_string())?;
    {
        let mut guard = state.active_pid.lock().await;
        *guard = None;
    }
    let err_txt = stderr_task.await.unwrap_or_default();
    Ok((status.success(), cur_speed, err_txt))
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

    // Try with -hwaccel auto when using a hardware encoder; fallback cleanly to CPU decode if needed
    let try_hw_dec = is_hw_encoder(&req.encoder);
    let (mut ok, mut cur_speed, mut err_txt) = run_ffmpeg_encode_pass(
        app,
        &ffmpeg,
        &req,
        &output_path,
        eff_start,
        eff_end,
        eff_dur,
        chosen_crf,
        measured_vmaf,
        try_hw_dec,
        state,
    )
    .await?;

    if !ok && try_hw_dec && !state.cancelled.load(Ordering::SeqCst) {
        let _ = std::fs::remove_file(&output_path);
        let retry = run_ffmpeg_encode_pass(
            app,
            &ffmpeg,
            &req,
            &output_path,
            eff_start,
            eff_end,
            eff_dur,
            chosen_crf,
            measured_vmaf,
            false,
            state,
        )
        .await?;
        ok = retry.0;
        cur_speed = retry.1;
        err_txt = retry.2;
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

    if !ok {
        let _ = std::fs::remove_file(&output_path);
        let short_err = err_txt
            .trim()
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
