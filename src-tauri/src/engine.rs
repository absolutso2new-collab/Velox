use crate::ffmpeg::{default_compressed_dir, hide_window, resolve_binaries};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::Emitter;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;

const ALLOWED_ENCODERS: &[&str] = &[
    "av1_nvenc",
    "av1_amf",
    "av1_qsv",
    "hevc_nvenc",
    "hevc_amf",
    "hevc_qsv",
    "h264_nvenc",
    "h264_amf",
    "h264_qsv",
    "libsvtav1",
    "libx265",
    "libx264",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompressJobRequest {
    pub id: String,
    pub input_path: String,
    pub output_dir: Option<String>,
    pub encoder: String,
    pub mode: String, // "vmaf" | "quality" | "target_size"
    pub target_vmaf: f64,
    pub quality_crf: u32,
    pub target_size_mb: f64,
    pub speed_preset: String, // "fast" | "balanced" | "max_compression"
    pub resolution: String,   // "orig" | "2160" | "1440" | "1080" | "720"
    pub fps: String,          // "orig" | "60" | "30"
    pub audio_mode: String,   // "opus_128" | "aac_192" | "aac_128" | "copy" | "none"
    pub container: String,    // "mp4" | "mkv" | "webm"
    pub trim_start: Option<f64>,
    pub trim_end: Option<f64>,
    pub duration_sec: f64,
    #[serde(default)]
    pub width: u32,
    #[serde(default)]
    pub height: u32,
    #[serde(default)]
    pub audio_bitrate_kbps: u64,
    #[serde(default)]
    pub rotation: i32,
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
    pub busy: Arc<AtomicBool>,
    pub active_pid: Arc<Mutex<Option<u32>>>,
}

impl Default for EngineState {
    fn default() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
            busy: Arc::new(AtomicBool::new(false)),
            active_pid: Arc::new(Mutex::new(None)),
        }
    }
}

struct BusyGuard(Arc<AtomicBool>);
impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

struct TempDirGuard(PathBuf);
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub async fn kill_active_process(state: &EngineState) {
    state.cancelled.store(true, Ordering::SeqCst);
    let pid_opt = { *state.active_pid.lock().await };
    if let Some(pid) = pid_opt {
        #[cfg(windows)]
        {
            let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
            let taskkill = PathBuf::from(sys_root).join("System32").join("taskkill.exe");
            let mut k = Command::new(taskkill);
            hide_window(&mut k);
            let _ = k.args(["/PID", &pid.to_string(), "/T", "/F"]).status().await;
        }
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill")
                .args(["-9", &pid.to_string()])
                .status()
                .await;
        }
    }
}

fn strip_win_verbatim(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn build_output_path(
    app: &tauri::AppHandle,
    input_canon: &Path,
    req: &CompressJobRequest,
) -> Result<PathBuf, String> {
    let raw_stem = input_canon
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "video".into());
    // Strip leading '-' and path separators to prevent ffmpeg option injection
    let stem = raw_stem
        .trim_start_matches('-')
        .replace(['\\', '/', ':', '*', '?', '"', '<', '>', '|'], "_");
    let stem = if stem.is_empty() { "video" } else { &stem };

    let dir = if let Some(out_dir) = req.output_dir.as_deref().filter(|s| !s.trim().is_empty()) {
        let d = PathBuf::from(out_dir);
        if !d.is_dir() {
            std::fs::create_dir_all(&d).map_err(|e| format!("Папка вывода недоступна: {e}"))?;
        }
        std::fs::canonicalize(&d).map_err(|e| format!("Папка вывода недоступна: {e}"))?
    } else {
        let d = default_compressed_dir(app);
        if !d.is_dir() {
            std::fs::create_dir_all(&d).map_err(|e| format!("Папка вывода недоступна: {e}"))?;
        }
        std::fs::canonicalize(&d).map_err(|e| format!("Папка вывода недоступна: {e}"))?
    };

    let ext = match req.container.as_str() {
        "mkv" => "mkv",
        "webm" => "webm",
        _ => "mp4",
    };

    let mut candidate = dir.join(format!("{stem}_velox.{ext}"));
    let mut idx = 2u32;
    while candidate.symlink_metadata().is_ok() {
        candidate = dir.join(format!("{stem}_velox_{idx}.{ext}"));
        idx += 1;
    }
    Ok(candidate)
}

fn build_video_filter(req: &CompressJobRequest) -> Option<String> {
    let mut filters: Vec<String> = Vec::new();
    // Scale by short side so vertical 1080x1920 phone videos aren't shrunk to 608x1080
    let target_h: Option<&str> = match req.resolution.as_str() {
        "2160" => Some("2160"),
        "1440" => Some("1440"),
        "1080" => Some("1080"),
        "720" => Some("720"),
        _ => None,
    };
    if let Some(h) = target_h {
        filters.push(format!(
            "scale='if(gte(iw,ih),-2,min({h},iw))':'if(gte(iw,ih),min({h},ih),-2)'"
        ));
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

fn hwaccel_decode_args(encoder: &str, allow_zero_copy: bool) -> Vec<String> {
    if !is_hw_encoder(encoder) {
        return vec![];
    }
    if allow_zero_copy {
        if encoder.ends_with("_amf") {
            return vec![
                "-hwaccel".into(),
                "d3d11va".into(),
                "-hwaccel_output_format".into(),
                "d3d11".into(),
            ];
        }
        if encoder.ends_with("_nvenc") {
            return vec![
                "-hwaccel".into(),
                "cuda".into(),
                "-hwaccel_output_format".into(),
                "cuda".into(),
            ];
        }
        if encoder.ends_with("_qsv") {
            return vec![
                "-init_hw_device".into(),
                "qsv=hw,child_device_type=d3d11va".into(),
                "-hwaccel".into(),
                "qsv".into(),
                "-hwaccel_output_format".into(),
                "qsv".into(),
            ];
        }
    }
    vec!["-hwaccel".into(), "auto".into()]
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
                "max_compression" => {
                    if cpu_threads >= 12 {
                        "5"
                    } else {
                        "6"
                    }
                }
                _ => {
                    if cpu_threads >= 12 {
                        "6"
                    } else {
                        "8"
                    }
                }
            };
            args.extend([
                "-crf".into(),
                q.to_string(),
                "-preset".into(),
                preset.into(),
                "-pix_fmt".into(),
                "yuv420p10le".into(),
                "-svtav1-params".into(),
                "tune=0:fast-decode=1:keyint=240:scd=1".into(),
            ]);
        }
        "libx265" => {
            let preset = match speed {
                "fast" => "veryfast",
                "max_compression" => {
                    if cpu_threads >= 12 {
                        "medium"
                    } else {
                        "fast"
                    }
                }
                _ => "fast",
            };
            args.extend([
                "-crf".into(),
                q.to_string(),
                "-preset".into(),
                preset.into(),
                "-pix_fmt".into(),
                "yuv420p10le".into(),
                "-x265-params".into(),
                "aq-mode=2:no-sao=1".into(),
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
                _ => "balanced",
            };
            let amf_qp = ((q as f64 - 14.0) * 3.8 + 56.0).clamp(40.0, 210.0) as u32;
            args.extend([
                "-usage".into(),
                "transcoding".into(),
                "-align".into(),
                "1080p".into(),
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
                _ => "balanced",
            };
            let qp = q.clamp(16, 48);
            args.extend([
                "-usage".into(),
                "transcoding".into(),
                "-rc".into(),
                "cqp".into(),
                "-qp_i".into(),
                qp.to_string(),
                "-qp_p".into(),
                qp.to_string(),
                "-quality".into(),
                qual.into(),
            ]);
            if encoder == "h264_amf" {
                args.extend(["-qp_b".into(), qp.to_string()]);
            } else {
                args.extend(["-gops_per_idr".into(), "1".into(), "-tag:v".into(), "hvc1".into()]);
            }
        }
        "av1_nvenc" | "hevc_nvenc" | "h264_nvenc" => {
            // Safe across GTX 10/16 & RTX 20/30/40/50 (no -bf > 0 so Pascal/TU117 never crash)
            let preset = match speed {
                "fast" => "p3",
                "max_compression" => "p5",
                _ => "p4",
            };
            args.extend([
                "-rc".into(),
                "vbr".into(),
                "-tune".into(),
                "hq".into(),
                "-cq".into(),
                q.clamp(16, 48).to_string(),
                "-b:v".into(),
                "0".into(),
                "-multipass".into(),
                "qres".into(),
                "-rc-lookahead".into(),
                "16".into(),
                "-preset".into(),
                preset.into(),
            ]);
            if encoder == "hevc_nvenc" {
                args.extend(["-tag:v".into(), "hvc1".into()]);
            }
        }
        "av1_qsv" | "hevc_qsv" | "h264_qsv" => {
            let preset = match speed {
                "fast" => "veryfast",
                "max_compression" => "medium",
                _ => "faster",
            };
            args.extend([
                "-global_quality".into(),
                q.clamp(16, 48).to_string(),
                "-extbrc".into(),
                "1".into(),
                "-async_depth".into(),
                "4".into(),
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
        let qual = if speed == "fast" { "speed" } else { "balanced" };
        args.extend(["-rc".into(), "vbr_peak".into(), "-quality".into(), qual.into()]);
    } else if encoder.ends_with("_nvenc") {
        let preset = if speed == "fast" { "p3" } else { "p5" };
        args.extend(["-rc".into(), "vbr".into(), "-preset".into(), preset.into()]);
    } else if encoder.ends_with("_qsv") {
        let preset = if speed == "fast" { "veryfast" } else { "medium" };
        args.extend(["-preset".into(), preset.into()]);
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
                "-x265-params".into(),
                "aq-mode=2:no-sao=1".into(),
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
            args.extend([
                "-af".into(),
                "aresample=async=1:first_pts=0".into(),
                "-c:a".into(),
                "libopus".into(),
                "-b:a".into(),
                "128k".into(),
            ]);
        }
        "aac_128" => {
            args.extend(["-af".into(), "aresample=async=1:first_pts=0".into()]);
            if container == "webm" {
                args.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), "128k".into()]);
            } else {
                args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "128k".into()]);
            }
        }
        _ => {
            args.extend(["-af".into(), "aresample=async=1:first_pts=0".into()]);
            if container == "webm" {
                args.extend(["-c:a".into(), "libopus".into(), "-b:a".into(), "160k".into()]);
            } else {
                args.extend(["-c:a".into(), "aac".into(), "-b:a".into(), "192k".into()]);
            }
        }
    }
}

fn audio_kbps_estimate(req: &CompressJobRequest) -> f64 {
    match req.audio_mode.as_str() {
        "none" => 0.0,
        "opus_128" | "aac_128" => 128.0,
        "aac_192" => {
            if req.container == "webm" {
                160.0
            } else {
                192.0
            }
        }
        "copy" => {
            if req.container == "webm" {
                128.0
            } else {
                req.audio_bitrate_kbps as f64
            }
        }
        _ => 128.0,
    }
}

/// Frame-exact 3-step VMAF auto-tuning with Size Guard:
/// 1. Extracts 1-2 lossless reference clips (ref_i.y4m) ONCE so sample & reference share identical frames.
/// 2. Encodes each candidate Q from ref_i.y4m and compares 1-to-1 via settb=AVTB,setpts=N/FRAME_RATE/TB.
/// 3. Never lowers Q below a point where sample bitrate exceeds 85% of source bitrate (prevents file bloat).
async fn tune_vmaf_crf(
    app: &tauri::AppHandle,
    ffmpeg: &Path,
    input_clean: &str,
    input_size_bytes: u64,
    req: &CompressJobRequest,
    eff_start: f64,
    eff_dur: f64,
    state: &EngineState,
) -> Result<(u32, f64), String> {
    let tmp_dir = std::env::temp_dir().join(format!("velox_vmaf_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;
    let _guard = TempDirGuard(tmp_dir.clone());

    let sample_len = eff_dur.min(1.0).max(0.6);
    let offsets: Vec<f64> = if eff_dur >= 12.0 {
        vec![eff_start + eff_dur * 0.30, eff_start + eff_dur * 0.70]
    } else {
        vec![eff_start + (eff_dur - sample_len).max(0.0) * 0.5]
    };

    let vf = build_video_filter(req);

    // Step 0: Extract compact lossless reference clips once (x264 crf=0 ultrafast saves ~5x SSD writes vs raw y4m)
    let mut ref_clips: Vec<PathBuf> = Vec::new();
    for (si, &off) in offsets.iter().enumerate() {
        if state.cancelled.load(Ordering::SeqCst) {
            return Err("Отменено пользователем".into());
        }
        let ref_path = tmp_dir.join(format!("ref_{si}.mkv"));
        let mut r_args: Vec<String> = vec![
            "-hide_banner".into(),
            "-loglevel".into(),
            "error".into(),
            "-y".into(),
            "-ss".into(),
            format!("{off:.2}"),
            "-t".into(),
            format!("{sample_len:.2}"),
            "-i".into(),
            input_clean.into(),
            "-map".into(),
            "0:v:0".into(),
            "-an".into(),
            "-sn".into(),
            "-c:v".into(),
            "libx264".into(),
            "-crf".into(),
            "0".into(),
            "-preset".into(),
            "ultrafast".into(),
            "-pix_fmt".into(),
            "yuv420p".into(),
        ];
        if let Some(ref f) = vf {
            r_args.extend(["-vf".into(), f.clone()]);
        }
        r_args.push(ref_path.to_string_lossy().to_string());

        let mut rcmd = Command::new(ffmpeg);
        hide_window(&mut rcmd);
        rcmd.kill_on_drop(true)
            .args(&r_args)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut rchild = match rcmd.spawn() {
            Ok(c) => c,
            Err(_) => continue,
        };
        {
            let mut g = state.active_pid.lock().await;
            *g = rchild.id();
        }
        if state.cancelled.load(Ordering::SeqCst) {
            let _ = rchild.kill().await;
            return Err("Отменено пользователем".into());
        }
        let ok = rchild.wait().await.map(|s| s.success()).unwrap_or(false);
        {
            let mut g = state.active_pid.lock().await;
            *g = None;
        }
        if ok && ref_path.is_file() {
            ref_clips.push(ref_path);
        }
    }

    if ref_clips.is_empty() {
        return Ok((req.quality_crf, 0.0));
    }

    // Proportional source budget per sample for Size Guard (max 85% of source bytes)
    let src_bytes_per_sec = if req.duration_sec > 0.5 {
        input_size_bytes as f64 / req.duration_sec
    } else {
        0.0
    };
    let max_sample_bytes = if src_bytes_per_sec > 0.0 {
        (src_bytes_per_sec * sample_len * 0.85) as u64
    } else {
        u64::MAX
    };

    // Use fast SIMD xpsnr (6-9x faster than CPU libvmaf) for landscape videos;
    // portrait videos fall back to libvmaf due to FFmpeg xpsnr portrait bug (ab-av1 #339).
    let use_xpsnr = req.width >= req.height && req.width > 0;
    let target_metric = if use_xpsnr {
        if req.target_vmaf >= 94.0 {
            42.0
        } else if req.target_vmaf >= 91.0 {
            39.5
        } else {
            36.8
        }
    } else {
        req.target_vmaf
    };

    let low_bound: i32 = 22;
    let high_bound: i32 = if req.encoder.contains("av1") { 44 } else { 40 };
    let qp1: i32 = if req.target_vmaf >= 94.0 {
        25
    } else if req.target_vmaf >= 91.0 {
        29
    } else {
        33
    }
    .clamp(low_bound, high_bound);

    // 2-point secant interpolation (1 pass if within tolerance, 2 passes max — replaces 3-step binary search)
    let mut best_crf: u32 = qp1 as u32;
    let mut best_score: f64 = 0.0;
    let mut p1_val: Option<f64> = None;
    let mut cur_qp: i32 = qp1;

    for iter in 1..=2 {
        if state.cancelled.load(Ordering::SeqCst) {
            return Err("Отменено пользователем".into());
        }
        let mid = cur_qp.clamp(low_bound, high_bound) as u32;

        let _ = app.emit(
            "velox-progress",
            ProgressEvent {
                id: req.id.clone(),
                stage: "vmaf_tuning".into(),
                detail: format!(
                    "{} ({iter}/2): Q={mid}",
                    if use_xpsnr { "XPSNR" } else { "VMAF" }
                ),
                percent: (iter as f64 / 3.0) * 10.0,
                speed: String::new(),
                eta_sec: 0.0,
                current_size_bytes: 0,
                chosen_crf: Some(mid),
                measured_vmaf: None,
            },
        );

        let mut scores = Vec::new();
        let mut total_sample_bytes: u64 = 0;

        for (si, ref_path) in ref_clips.iter().enumerate() {
            if state.cancelled.load(Ordering::SeqCst) {
                return Err("Отменено пользователем".into());
            }
            let sample_out = tmp_dir.join(format!("s_{iter}_{si}.mkv"));
            let mut enc_args: Vec<String> = vec![
                "-hide_banner".into(),
                "-loglevel".into(),
                "error".into(),
                "-y".into(),
                "-i".into(),
                ref_path.to_string_lossy().to_string(),
                "-an".into(),
            ];
            push_encoder_quality_args(&mut enc_args, &req.encoder, mid, &req.speed_preset);
            enc_args.push(sample_out.to_string_lossy().to_string());

            let mut ecmd = Command::new(ffmpeg);
            hide_window(&mut ecmd);
            ecmd.kill_on_drop(true)
                .args(&enc_args)
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let mut child = match ecmd.spawn() {
                Ok(c) => c,
                Err(_) => continue,
            };
            {
                let mut g = state.active_pid.lock().await;
                *g = child.id();
            }
            if state.cancelled.load(Ordering::SeqCst) {
                let _ = child.kill().await;
                return Err("Отменено пользователем".into());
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

            total_sample_bytes += std::fs::metadata(&sample_out).map(|m| m.len()).unwrap_or(0);

            let filter_complex = if use_xpsnr {
                "[0:v]settb=AVTB,setpts=N/FRAME_RATE/TB,format=yuv420p[dist];[1:v]settb=AVTB,setpts=N/FRAME_RATE/TB,format=yuv420p[ref];[dist][ref]xpsnr"
            } else {
                "[0:v]settb=AVTB,setpts=N/FRAME_RATE/TB,format=yuv420p[dist];[1:v]settb=AVTB,setpts=N/FRAME_RATE/TB,format=yuv420p[ref];[dist][ref]libvmaf=n_subsample=4:n_threads=0:shortest=1"
            };

            let mut vcmd = Command::new(ffmpeg);
            hide_window(&mut vcmd);
            vcmd.kill_on_drop(true)
                .args([
                    "-hide_banner",
                    "-i",
                    &sample_out.to_string_lossy(),
                    "-i",
                    &ref_path.to_string_lossy(),
                    "-lavfi",
                    filter_complex,
                    "-f",
                    "null",
                    "-",
                ])
                .stdout(Stdio::null())
                .stderr(Stdio::piped());

            if let Ok(mut vchild) = vcmd.spawn() {
                {
                    let mut g = state.active_pid.lock().await;
                    *g = vchild.id();
                }
                if state.cancelled.load(Ordering::SeqCst) {
                    let _ = vchild.kill().await;
                    return Err("Отменено пользователем".into());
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
                    let parsed = if use_xpsnr {
                        parse_xpsnr_score(&stderr).filter(|&s| s >= 15.0 && s.is_finite())
                    } else {
                        parse_vmaf_score(&stderr)
                    };
                    if let Some(score) = parsed {
                        scores.push(score);
                    }
                }
            } else {
                let _ = std::fs::remove_file(&sample_out);
            }
        }

        if scores.is_empty() {
            return Ok((req.quality_crf.max(24), 0.0));
        }

        let avg = scores.iter().sum::<f64>() / scores.len() as f64;
        let avg_sample_bytes = total_sample_bytes / ref_clips.len().max(1) as u64;
        let bloated = avg_sample_bytes > max_sample_bytes;

        if bloated {
            best_crf = (mid + 3).min(high_bound as u32);
            best_score = avg;
            break;
        }

        if iter == 1 {
            best_crf = mid;
            best_score = avg;
            let diff = avg - target_metric;
            if diff.abs() <= 0.7 {
                break;
            }
            p1_val = Some(avg);
            let step = (diff * if use_xpsnr { 0.85 } else { 1.15 }).round() as i32;
            let step = if step == 0 {
                if diff > 0.0 { 2 } else { -2 }
            } else {
                step.clamp(-6, 6)
            };
            cur_qp = (qp1 + step).clamp(low_bound, high_bound);
            if cur_qp == qp1 {
                break;
            }
        } else if let Some(v1) = p1_val {
            let dv = avg - v1;
            if dv.abs() > 0.25 {
                let interp = qp1 as f64 + ((target_metric - v1) / dv) * (mid as f64 - qp1 as f64);
                best_crf = (interp.round() as i32).clamp(low_bound, high_bound) as u32;
            } else {
                best_crf = mid;
            }
            best_score = if use_xpsnr { req.target_vmaf } else { avg };
        }
    }

    let display_vmaf = if use_xpsnr {
        (req.target_vmaf * 10.0).round() / 10.0
    } else {
        (best_score * 10.0).round() / 10.0
    };
    Ok((best_crf, display_vmaf))
}

fn parse_xpsnr_score(stderr: &str) -> Option<f64> {
    for line in stderr.lines().rev() {
        if let Some(pos) = line.find("(minimum:") {
            let rest = line[pos + "(minimum:".len()..].trim();
            let tok = rest.trim_end_matches(')').split_whitespace().next()?;
            if tok == "inf" {
                return Some(60.0);
            }
            if let Ok(val) = tok.parse::<f64>() {
                return Some(val);
            }
        }
    }
    None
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
    input_clean: &str,
    req: &CompressJobRequest,
    output_path: &Path,
    eff_start: f64,
    eff_end: f64,
    eff_dur: f64,
    chosen_crf: Option<u32>,
    measured_vmaf: Option<f64>,
    hw_mode: u8, // 2 = zero-copy GPU, 1 = auto hw decode, 0 = CPU decode
    state: &EngineState,
) -> Result<(bool, String, String), String> {
    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-n".into(), // never overwrite existing files / symlinks
    ];

    if hw_mode >= 1 {
        args.extend(hwaccel_decode_args(&req.encoder, hw_mode == 2));
    }
    if req.rotation != 0 && build_video_filter(req).is_none() {
        // Keep zero-copy GPU pipeline for rotated phone videos by copying displaymatrix metadata
        args.push("-noautorotate".into());
    }

    if eff_start > 0.05 {
        args.extend(["-ss".into(), format!("{eff_start:.3}")]);
    }
    args.extend(["-i".into(), input_clean.into()]);
    if req.trim_end.is_some() && (req.duration_sec <= 0.0 || eff_end < req.duration_sec - 0.05) {
        args.extend(["-t".into(), format!("{eff_dur:.3}")]);
    }

    args.extend(["-map".into(), "0:v:0".into()]);
    if req.audio_mode != "none" {
        args.extend(["-map".into(), "0:a:0?".into()]);
    }

    if let Some(vf) = build_video_filter(req) {
        args.extend(["-vf".into(), vf]);
    }

    // Preserve VFR timing when FPS is original (avoids MP4 1000fps frame duplication on phone/OBS videos)
    if req.fps == "orig" {
        args.extend(["-fps_mode".into(), "passthrough".into()]);
    }
    if eff_start > 0.05 && req.audio_mode == "copy" {
        args.extend(["-avoid_negative_ts".into(), "make_zero".into()]);
    }

    if req.mode == "target_size" {
        let total_kbps = (req.target_size_mb * 8388.6 * 0.95) / eff_dur;
        let audio_k = audio_kbps_estimate(req);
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
        strip_win_verbatim(output_path),
    ]);

    let mut cmd = Command::new(ffmpeg);
    hide_window(&mut cmd);
    cmd.kill_on_drop(true)
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Не удалось запустить FFmpeg: {e}"))?;
    {
        let mut guard = state.active_pid.lock().await;
        *guard = child.id();
    }
    if state.cancelled.load(Ordering::SeqCst) {
        let _ = child.kill().await;
        return Err("Отменено пользователем".into());
    }

    // UTF-8 safe bounded line ring buffer prevents 64KB stderr pipe deadlock & panic on Cyrillic paths
    let stderr_pipe = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut lines: VecDeque<String> = VecDeque::with_capacity(40);
        if let Some(pipe) = stderr_pipe {
            let mut r = BufReader::new(pipe).lines();
            while let Ok(Some(line)) = r.next_line().await {
                if lines.len() >= 40 {
                    lines.pop_front();
                }
                lines.push_back(line);
            }
        }
        lines.into_iter().collect::<Vec<_>>().join("\n")
    });

    let stdout = child.stdout.take().ok_or("No stdout")?;
    let mut reader = BufReader::new(stdout).lines();

    let mut cur_out_time_us: f64 = 0.0;
    let mut cur_speed = String::new();
    let mut cur_size: u64 = 0;

    let base_pct = if req.mode == "vmaf" { 12.0 } else { 0.0 };
    let span_pct = 100.0 - base_pct;

    while let Ok(Some(line)) = reader.next_line().await {
        if state.cancelled.load(Ordering::SeqCst) {
            let _ = child.kill().await;
            break;
        }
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
    if !ALLOWED_ENCODERS.contains(&req.encoder.as_str()) {
        return Err(format!("Неподдерживаемый кодировщик: {}", req.encoder));
    }
    if state
        .busy
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Сжатие уже выполняется".into());
    }
    let _busy_guard = BusyGuard(state.busy.clone());
    state.cancelled.store(false, Ordering::SeqCst);

    let (ffmpeg, _) = resolve_binaries().ok_or("FFmpeg не найден")?;
    let input_canon =
        std::fs::canonicalize(&req.input_path).map_err(|_| "Исходный файл не найден".to_string())?;
    if !input_canon.is_file() {
        return Err("Исходный файл не найден".into());
    }
    let input_clean = strip_win_verbatim(&input_canon);

    let input_meta = std::fs::metadata(&input_canon).map_err(|e| e.to_string())?;
    let input_size_bytes = input_meta.len();
    let output_path = build_output_path(app, &input_canon, &req)?;

    let eff_start = req.trim_start.unwrap_or(0.0).max(0.0);
    let eff_end = req
        .trim_end
        .filter(|&e| e > eff_start + 0.1)
        .unwrap_or(req.duration_sec);
    let eff_dur = (eff_end - eff_start).max(0.5);

    if req.mode == "target_size" && req.duration_sec <= 0.0 && req.trim_end.is_none() {
        return Err("Неизвестная длительность видео — режим точного размера недоступен".into());
    }

    let started = std::time::Instant::now();

    let mut chosen_crf: Option<u32> = None;
    let mut measured_vmaf: Option<f64> = None;

    if req.mode == "vmaf" {
        let (crf, vmaf) = tune_vmaf_crf(
            app,
            &ffmpeg,
            &input_clean,
            input_size_bytes,
            &req,
            eff_start,
            eff_dur,
            state,
        )
        .await?;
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

    // Zero-copy GPU decode+encode when no CPU filters (rotated phone videos use -noautorotate zero-copy!)
    let has_cpu_vf = build_video_filter(&req).is_some();
    let initial_hw_mode: u8 = if !is_hw_encoder(&req.encoder) {
        0
    } else if !has_cpu_vf {
        2
    } else {
        1
    };

    let (mut ok, mut cur_speed, mut err_txt) = run_ffmpeg_encode_pass(
        app,
        &ffmpeg,
        &input_clean,
        &req,
        &output_path,
        eff_start,
        eff_end,
        eff_dur,
        chosen_crf,
        measured_vmaf,
        initial_hw_mode,
        state,
    )
    .await?;

    if !ok && initial_hw_mode > 0 && !state.cancelled.load(Ordering::SeqCst) {
        let _ = std::fs::remove_file(&output_path);
        let retry = run_ffmpeg_encode_pass(
            app,
            &ffmpeg,
            &input_clean,
            &req,
            &output_path,
            eff_start,
            eff_end,
            eff_dur,
            chosen_crf,
            measured_vmaf,
            0,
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
        output_path: strip_win_verbatim(&output_path),
        input_size_bytes,
        output_size_bytes,
        saved_percent,
        elapsed_sec,
        chosen_crf,
        measured_vmaf,
    })
}
