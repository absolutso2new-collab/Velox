use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::Emitter;
use tokio::process::Command;

#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn hide_window(cmd: &mut Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncoderInfo {
    pub id: String,
    pub label: String,
    pub codec: String, // "av1" | "hevc" | "h264"
    pub hw: bool,
    pub vendor: String, // "AMD" | "NVIDIA" | "Intel" | "CPU"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemCapabilities {
    pub ffmpeg_found: bool,
    pub ffmpeg_path: String,
    pub ffprobe_path: String,
    pub ffmpeg_version: String,
    pub has_vmaf: bool,
    pub cpu_threads: usize,
    pub encoders: Vec<EncoderInfo>,
    pub recommended_encoder: String,
    pub recommended_tier: String, // "basic" | "strong" | "super"
    pub recommended_audio: String,
    pub default_output_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VideoInfo {
    pub path: String,
    pub file_name: String,
    pub size_bytes: u64,
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub video_codec: String,
    pub audio_codec: String,
    pub bitrate_kbps: u64,
    pub audio_bitrate_kbps: u64,
    pub rotation: i32,
    pub is_hdr: bool,
    pub thumbnail_data_url: Option<String>,
}

pub fn default_compressed_dir(app: &tauri::AppHandle) -> PathBuf {
    use tauri::Manager;
    let base = app
        .path()
        .video_dir()
        .ok()
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .map(|p| PathBuf::from(p).join("Videos"))
        })
        .unwrap_or_else(|| PathBuf::from("."));
    let dir = base.join("compressions_video");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

pub fn local_ffmpeg_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let p = PathBuf::from(local).join("Velox").join("bin");
            if p.is_absolute() {
                return Ok(p);
            }
        }
        Err("LOCALAPPDATA не задан".into())
    }
    #[cfg(not(windows))]
    {
        Err("Неподдерживаемая ОС".into())
    }
}

fn find_binary(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let exe_name = format!("{name}.exe");
    #[cfg(not(windows))]
    let exe_name = name.to_string();

    // 1. Next to Velox.exe or in ./bin/
    if let Ok(curr) = std::env::current_exe() {
        if let Some(dir) = curr.parent() {
            let p1 = dir.join(&exe_name);
            if p1.is_file() {
                return Some(p1);
            }
            let p2 = dir.join("bin").join(&exe_name);
            if p2.is_file() {
                return Some(p2);
            }
        }
    }

    // 2. %LOCALAPPDATA%\Velox\bin
    if let Ok(local_dir) = local_ffmpeg_dir() {
        let local_p = local_dir.join(&exe_name);
        if local_p.is_file() {
            return Some(local_p);
        }
    }

    // 3. Absolute directories in PATH only (prevents CWD hijacking)
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            if !dir.is_absolute() {
                continue;
            }
            let candidate = dir.join(&exe_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

pub fn resolve_binaries() -> Option<(PathBuf, PathBuf)> {
    let ffmpeg = find_binary("ffmpeg")?;
    // Strictly resolve ffprobe from the exact same directory as ffmpeg
    let mut ffprobe = ffmpeg.clone();
    #[cfg(windows)]
    ffprobe.set_file_name("ffprobe.exe");
    #[cfg(not(windows))]
    ffprobe.set_file_name("ffprobe");
    if ffprobe.is_file() {
        Some((ffmpeg, ffprobe))
    } else {
        None
    }
}

async fn test_encoder(ffmpeg: &Path, encoder_id: &str) -> bool {
    let mut cmd = Command::new(ffmpeg);
    hide_window(&mut cmd);
    cmd.kill_on_drop(true);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=256x256:d=0.04:r=25",
        "-frames:v",
        "1",
        "-c:v",
        encoder_id,
        "-f",
        "null",
        "-",
    ])
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    match tokio::time::timeout(std::time::Duration::from_secs(2), cmd.status()).await {
        Ok(Ok(status)) => status.success(),
        _ => false,
    }
}

pub fn cleanup_stale_temp_dirs() {
    let tmp = std::env::temp_dir();
    if let Ok(entries) = std::fs::read_dir(&tmp) {
        for e in entries.flatten() {
            let name = e.file_name();
            if name.to_string_lossy().starts_with("velox_vmaf_") {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
}

pub async fn detect_capabilities_impl(app: &tauri::AppHandle) -> SystemCapabilities {
    let cpu_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);

    let default_output_dir = default_compressed_dir(app).to_string_lossy().to_string();

    let Some((ffmpeg, ffprobe)) = resolve_binaries() else {
        return SystemCapabilities {
            ffmpeg_found: false,
            ffmpeg_path: String::new(),
            ffprobe_path: String::new(),
            ffmpeg_version: String::new(),
            has_vmaf: false,
            cpu_threads,
            encoders: vec![],
            recommended_encoder: "libsvtav1".into(),
            recommended_tier: "super".into(),
            recommended_audio: "copy".into(),
            default_output_dir,
        };
    };

    // Version
    let mut vcmd = Command::new(&ffmpeg);
    hide_window(&mut vcmd);
    let version_out = vcmd
        .args(["-hide_banner", "-version"])
        .output()
        .await
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let ffmpeg_version = version_out
        .lines()
        .next()
        .unwrap_or("ffmpeg")
        .split(" Copyright")
        .next()
        .unwrap_or("ffmpeg")
        .trim()
        .to_string();

    // Check libvmaf filter
    let mut fcmd = Command::new(&ffmpeg);
    hide_window(&mut fcmd);
    let filters_out = fcmd
        .args(["-hide_banner", "-filters"])
        .output()
        .await
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    let has_vmaf = filters_out.contains("libvmaf");

    // Check available encoders text first so we don't waste time testing absent ones
    let mut ecmd = Command::new(&ffmpeg);
    hide_window(&mut ecmd);
    let enc_out = ecmd
        .args(["-hide_banner", "-encoders"])
        .output()
        .await
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();

    let candidates: Vec<(&str, &str, &str, bool, &str)> = vec![
        ("av1_nvenc", "AV1 · NVIDIA NVENC (GPU)", "av1", true, "NVIDIA"),
        ("av1_amf", "AV1 · AMD AMF (GPU)", "av1", true, "AMD"),
        ("av1_qsv", "AV1 · Intel QSV (GPU)", "av1", true, "Intel"),
        ("hevc_nvenc", "HEVC H.265 · NVIDIA NVENC (GPU)", "hevc", true, "NVIDIA"),
        ("hevc_amf", "HEVC H.265 · AMD AMF (GPU)", "hevc", true, "AMD"),
        ("hevc_qsv", "HEVC H.265 · Intel QSV (GPU)", "hevc", true, "Intel"),
        ("h264_nvenc", "H.264 · NVIDIA NVENC (GPU)", "h264", true, "NVIDIA"),
        ("h264_amf", "H.264 · AMD AMF (GPU)", "h264", true, "AMD"),
        ("h264_qsv", "H.264 · Intel QSV (GPU)", "h264", true, "Intel"),
        ("libsvtav1", "AV1 · SVT-AV1 10-bit (CPU)", "av1", false, "CPU"),
        ("libx265", "HEVC H.265 · x265 10-bit (CPU)", "hevc", false, "CPU"),
        ("libx264", "H.264 · x264 (CPU)", "h264", false, "CPU"),
    ];

    let mut handles = Vec::new();
    for (id, label, codec, hw, vendor) in candidates {
        if !enc_out.contains(id) {
            continue;
        }
        let ff = ffmpeg.clone();
        let id_s = id.to_string();
        let label_s = label.to_string();
        let codec_s = codec.to_string();
        let vendor_s = vendor.to_string();
        handles.push(tokio::spawn(async move {
            let ok = if hw {
                test_encoder(&ff, &id_s).await
            } else {
                true
            };
            if ok {
                Some(EncoderInfo {
                    id: id_s,
                    label: label_s,
                    codec: codec_s,
                    hw,
                    vendor: vendor_s,
                })
            } else {
                None
            }
        }));
    }

    let mut encoders = Vec::new();
    for h in handles {
        if let Ok(Some(info)) = h.await {
            encoders.push(info);
        }
    }

    // Hardware-aware best default encoder (max speed + universal playback compatibility):
    // 1. Hardware HEVC (hvc1 — fast, compact, plays everywhere: Windows/Telegram/iOS/Android)
    // 2. Hardware AV1 (RTX 40/50, RX 7000/9000, Intel Arc)
    // 3. CPU x265 / SVT-AV1
    // 4. Hardware H.264 / x264 fallback
    let recommended_encoder = encoders
        .iter()
        .find(|e| e.hw && e.codec == "hevc")
        .or_else(|| encoders.iter().find(|e| e.hw && e.codec == "av1"))
        .or_else(|| {
            if cpu_threads >= 8 {
                encoders.iter().find(|e| e.id == "libsvtav1")
            } else {
                encoders.iter().find(|e| e.id == "libx265")
            }
        })
        .or_else(|| encoders.iter().find(|e| e.id == "libx265"))
        .or_else(|| encoders.iter().find(|e| e.id == "libsvtav1"))
        .or_else(|| encoders.iter().find(|e| e.hw && e.codec == "h264"))
        .or_else(|| encoders.first())
        .map(|e| e.id.clone())
        .unwrap_or_else(|| "libx264".into());

    let has_hw_modern = encoders
        .iter()
        .any(|e| e.id == recommended_encoder && e.hw && (e.codec == "av1" || e.codec == "hevc"));
    let recommended_tier = if has_hw_modern || cpu_threads >= 8 {
        "super".into()
    } else {
        "basic".into()
    };
    let recommended_audio = "copy".into();

    SystemCapabilities {
        ffmpeg_found: true,
        ffmpeg_path: ffmpeg.to_string_lossy().to_string(),
        ffprobe_path: ffprobe.to_string_lossy().to_string(),
        ffmpeg_version,
        has_vmaf,
        cpu_threads,
        encoders,
        recommended_encoder,
        recommended_tier,
        recommended_audio,
        default_output_dir,
    }
}

pub async fn probe_video_impl(path: &str) -> Result<VideoInfo, String> {
    let (ffmpeg, ffprobe) = resolve_binaries().ok_or("FFmpeg не найден")?;
    let canon = std::fs::canonicalize(path).map_err(|_| format!("Файл не найден: {path}"))?;
    if !canon.is_file() {
        return Err(format!("Файл не найден: {path}"));
    }
    let clean_path = canon
        .to_string_lossy()
        .strip_prefix(r"\\?\")
        .unwrap_or(&canon.to_string_lossy())
        .to_string();

    let meta = std::fs::metadata(&canon).map_err(|e| e.to_string())?;
    let size_bytes = meta.len();
    let file_name = canon
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| clean_path.clone());

    let mut cmd = Command::new(&ffprobe);
    hide_window(&mut cmd);
    cmd.kill_on_drop(true);
    let out = cmd
        .args([
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            "-i",
            &clean_path,
        ])
        .output()
        .await
        .map_err(|e| format!("Ошибка ffprobe: {e}"))?;

    if !out.status.success() {
        return Err("Не удалось прочитать метаданные видео".into());
    }

    let v: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|e| format!("Ошибка JSON ffprobe: {e}"))?;

    let mut duration_sec = v["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);

    let mut width = 0u32;
    let mut height = 0u32;
    let mut fps = 0.0f64;
    let mut video_codec = String::from("unknown");
    let mut audio_codec = String::from("none");
    let mut audio_bitrate_kbps = 0u64;
    let mut rotation: i32 = 0;
    let mut is_hdr = false;

    if let Some(streams) = v["streams"].as_array() {
        for s in streams {
            let ctype = s["codec_type"].as_str().unwrap_or("");
            if duration_sec <= 0.0 {
                if let Some(sd) = s["duration"].as_str().and_then(|d| d.parse::<f64>().ok()) {
                    if sd > 0.0 {
                        duration_sec = sd;
                    }
                }
            }
            if ctype == "video" && width == 0 {
                width = s["width"].as_u64().unwrap_or(0) as u32;
                height = s["height"].as_u64().unwrap_or(0) as u32;
                video_codec = s["codec_name"].as_str().unwrap_or("unknown").to_uppercase();
                let rate_str = s["avg_frame_rate"]
                    .as_str()
                    .filter(|r| *r != "0/0")
                    .or_else(|| s["r_frame_rate"].as_str())
                    .unwrap_or("0/1");
                if let Some((num, den)) = rate_str.split_once('/') {
                    let n: f64 = num.parse().unwrap_or(0.0);
                    let d: f64 = den.parse().unwrap_or(1.0);
                    if d > 0.0 {
                        fps = (n / d * 100.0).round() / 100.0;
                    }
                }
                if let Some(rot) = s["tags"]["rotate"].as_str().and_then(|r| r.parse::<i32>().ok()) {
                    rotation = rot;
                } else if let Some(sd_list) = s["side_data_list"].as_array() {
                    for sd in sd_list {
                        if let Some(rot) = sd["rotation"].as_i64() {
                            rotation = rot as i32;
                            break;
                        }
                    }
                }
                if rotation.abs() % 180 == 90 {
                    std::mem::swap(&mut width, &mut height);
                }
                let transfer = s["color_transfer"].as_str().unwrap_or("");
                is_hdr = transfer.contains("smpte2084") || transfer.contains("arib-std-b67");
            } else if ctype == "audio" && audio_codec == "none" {
                audio_codec = s["codec_name"].as_str().unwrap_or("none").to_uppercase();
                audio_bitrate_kbps = s["bit_rate"]
                    .as_str()
                    .and_then(|b| b.parse::<u64>().ok())
                    .map(|b| b / 1000)
                    .unwrap_or(192);
            }
        }
    }

    let bitrate_kbps = v["format"]["bit_rate"]
        .as_str()
        .and_then(|s| s.parse::<u64>().ok())
        .map(|b| b / 1000)
        .unwrap_or_else(|| {
            if duration_sec > 0.1 {
                ((size_bytes as f64 * 8.0) / duration_sec / 1000.0) as u64
            } else {
                0
            }
        });

    let thumbnail_data_url = generate_thumbnail(&ffmpeg, &clean_path, duration_sec).await;

    Ok(VideoInfo {
        path: clean_path,
        file_name,
        size_bytes,
        duration_sec,
        width,
        height,
        fps,
        video_codec,
        audio_codec,
        bitrate_kbps,
        audio_bitrate_kbps,
        rotation,
        is_hdr,
        thumbnail_data_url,
    })
}

async fn generate_thumbnail(ffmpeg: &Path, path: &str, duration_sec: f64) -> Option<String> {
    let seek = if duration_sec > 2.0 {
        (duration_sec * 0.15).min(15.0)
    } else {
        0.0
    };
    let mut cmd = Command::new(ffmpeg);
    hide_window(&mut cmd);
    cmd.kill_on_drop(true);
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        cmd.args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            &format!("{seek:.2}"),
            "-i",
            path,
            "-frames:v",
            "1",
            "-vf",
            "scale=320:-2",
            "-q:v",
            "6",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ])
        .output(),
    )
    .await
    .ok()?
    .ok()?;

    if !out.status.success() || out.stdout.is_empty() {
        return None;
    }
    Some(format!("data:image/jpeg;base64,{}", base64_encode(&out.stdout)))
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

struct CleanupDir(PathBuf);
impl Drop for CleanupDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub async fn install_ffmpeg_impl(app: &tauri::AppHandle) -> Result<SystemCapabilities, String> {
    let bin_dir = local_ffmpeg_dir()?;
    std::fs::create_dir_all(&bin_dir).map_err(|e| e.to_string())?;
    let zip_path = bin_dir.join("ffmpeg_download.zip");
    let extract_dir = bin_dir.join("tmp_extract");
    let _ = std::fs::remove_dir_all(&extract_dir);
    std::fs::create_dir_all(&extract_dir).map_err(|e| e.to_string())?;
    let _guard = CleanupDir(extract_dir.clone());

    let _ = app.emit("velox-ffmpeg-install", "Скачивание FFmpeg Full (AV1 + VMAF)...");

    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let curl_exe = PathBuf::from(&sys_root).join("System32").join("curl.exe");
    let tar_exe = PathBuf::from(&sys_root).join("System32").join("tar.exe");

    let url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-full.zip";
    let mut dl = Command::new(&curl_exe);
    hide_window(&mut dl);
    dl.kill_on_drop(true);
    let status = dl
        .args([
            "-L",
            "-f",
            "--proto",
            "=https",
            "--tlsv1.2",
            "--retry",
            "2",
            "-o",
            &zip_path.to_string_lossy(),
            url,
        ])
        .status()
        .await
        .map_err(|e| format!("Ошибка curl: {e}"))?;

    if !status.success() {
        let _ = std::fs::remove_file(&zip_path);
        return Err("Не удалось скачать FFmpeg. Проверьте интернет.".into());
    }

    let _ = app.emit("velox-ffmpeg-install", "Распаковка ffmpeg.exe и ffprobe.exe...");

    let mut tar = Command::new(&tar_exe);
    hide_window(&mut tar);
    tar.kill_on_drop(true);
    let t_status = tar
        .args([
            "-xf",
            &zip_path.to_string_lossy(),
            "-C",
            &extract_dir.to_string_lossy(),
        ])
        .status()
        .await
        .map_err(|e| format!("Ошибка распаковки: {e}"))?;

    let _ = std::fs::remove_file(&zip_path);
    if !t_status.success() {
        return Err("Не удалось распаковать архив FFmpeg".into());
    }

    let canon_extract = std::fs::canonicalize(&extract_dir).map_err(|e| e.to_string())?;
    let mut found_ff = None;
    let mut found_fp = None;
    if let Ok(entries) = std::fs::read_dir(&extract_dir) {
        for e in entries.flatten() {
            let bdir = e.path().join("bin");
            let ff = bdir.join("ffmpeg.exe");
            let fp = bdir.join("ffprobe.exe");
            if ff.symlink_metadata().map(|m| m.file_type().is_file()).unwrap_or(false)
                && std::fs::canonicalize(&ff)
                    .map(|c| c.starts_with(&canon_extract))
                    .unwrap_or(false)
            {
                found_ff = Some(ff);
                if fp.symlink_metadata().map(|m| m.file_type().is_file()).unwrap_or(false)
                    && std::fs::canonicalize(&fp)
                        .map(|c| c.starts_with(&canon_extract))
                        .unwrap_or(false)
                {
                    found_fp = Some(fp);
                }
                break;
            }
        }
    }

    if let (Some(ff), Some(fp)) = (found_ff, found_fp) {
        std::fs::copy(&ff, bin_dir.join("ffmpeg.exe")).map_err(|e| e.to_string())?;
        std::fs::copy(&fp, bin_dir.join("ffprobe.exe")).map_err(|e| e.to_string())?;
        let _ = app.emit("velox-ffmpeg-install", "Готово!");
        Ok(detect_capabilities_impl(app).await)
    } else {
        Err("В архиве не найдены ffmpeg.exe / ffprobe.exe".into())
    }
}
