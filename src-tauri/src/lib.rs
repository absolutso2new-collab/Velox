mod engine;
mod ffmpeg;

use engine::{compress_video_impl, kill_active_process, CompressJobRequest, CompressResult, EngineState};
use ffmpeg::{
    cleanup_stale_temp_dirs, default_compressed_dir, detect_capabilities_impl, install_ffmpeg_impl,
    probe_video_impl, SystemCapabilities, VideoInfo,
};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State, WindowEvent};
use tauri_plugin_opener::OpenerExt;

const ALLOWED_VIDEO_EXTS: &[&str] = &[
    "mp4", "mkv", "webm", "mov", "avi", "m4v", "ts", "mts", "mpg", "mpeg", "flv", "wmv",
];

fn strip_win_verbatim(p: &Path) -> String {
    let s = p.to_string_lossy().to_string();
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

fn validate_local_video_path(path: &str) -> Result<PathBuf, String> {
    let canon = std::fs::canonicalize(path).map_err(|_| "Файл не найден".to_string())?;
    if !canon.is_file() {
        return Err("Указанный путь не является файлом".into());
    }
    let raw = canon.to_string_lossy();
    if raw.starts_with(r"\\?\UNC\") || raw.starts_with(r"\\") && !raw.starts_with(r"\\?\") {
        return Err("Сетевые UNC-пути запрещены".into());
    }
    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if !ALLOWED_VIDEO_EXTS.contains(&ext.as_str()) {
        return Err("Неподдерживаемый тип файла".into());
    }
    Ok(canon)
}

#[tauri::command]
async fn detect_capabilities(app: AppHandle) -> SystemCapabilities {
    detect_capabilities_impl(&app).await
}

#[tauri::command]
async fn install_ffmpeg(app: AppHandle) -> Result<SystemCapabilities, String> {
    install_ffmpeg_impl(&app).await
}

#[tauri::command]
async fn probe_video(path: String) -> Result<VideoInfo, String> {
    probe_video_impl(&path).await
}

#[tauri::command]
async fn compress_video(
    app: AppHandle,
    req: CompressJobRequest,
    state: State<'_, EngineState>,
) -> Result<CompressResult, String> {
    compress_video_impl(&app, req, &state).await
}

#[tauri::command]
async fn cancel_compression(state: State<'_, EngineState>) -> Result<(), String> {
    kill_active_process(&state).await;
    Ok(())
}

#[tauri::command]
async fn open_video_file(path: String) -> Result<(), String> {
    let canon = validate_local_video_path(&path)?;
    let clean = strip_win_verbatim(&canon);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let rundll = PathBuf::from(sys_root).join("System32").join("rundll32.exe");
        // OpenAs_RunDLL treats the entire remainder of the command line as a raw unquoted file path.
        // Passing .arg(&clean) wraps paths containing spaces in quotes, which causes OpenAs_RunDLL to silently fail.
        if clean.contains('\r') || clean.contains('\n') {
            return Err("Некорректный путь к файлу".into());
        }
        std::process::Command::new(rundll)
            .creation_flags(0x0800_0000)
            .raw_arg(format!("shell32.dll,OpenAs_RunDLL {clean}"))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn open_output_folder(app: AppHandle, path: Option<String>) -> Result<(), String> {
    let dir = match path.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(p) => PathBuf::from(p),
        None => default_compressed_dir(&app),
    };
    let _ = std::fs::create_dir_all(&dir);
    let canon = std::fs::canonicalize(&dir).map_err(|_| "Папка не найдена".to_string())?;
    if !canon.is_dir() {
        return Err("Указанный путь не является папкой".into());
    }
    let clean = strip_win_verbatim(&canon);
    #[cfg(windows)]
    {
        let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let explorer = PathBuf::from(sys_root).join("explorer.exe");
        std::process::Command::new(explorer)
            .arg(&clean)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn reveal_in_folder(app: AppHandle, path: String) -> Result<(), String> {
    let canon = validate_local_video_path(&path)?;
    let clean = strip_win_verbatim(&canon);
    app.opener()
        .reveal_item_in_dir(&clean)
        .map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    cleanup_stale_temp_dirs();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(EngineState::default())
        .setup(|app| {
            let _ = default_compressed_dir(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed) {
                let app = window.app_handle().clone();
                tauri::async_runtime::spawn(async move {
                    let state = app.state::<EngineState>();
                    kill_active_process(&state).await;
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            detect_capabilities,
            install_ffmpeg,
            probe_video,
            compress_video,
            cancel_compression,
            open_video_file,
            open_output_folder,
            reveal_in_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Velox");
}
