mod engine;
mod ffmpeg;

use engine::{compress_video_impl, kill_active_process, CompressJobRequest, CompressResult, EngineState};
use ffmpeg::{detect_capabilities_impl, install_ffmpeg_impl, probe_video_impl, SystemCapabilities, VideoInfo};
use tauri::{AppHandle, State};

#[tauri::command]
async fn detect_capabilities() -> SystemCapabilities {
    detect_capabilities_impl().await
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
async fn reveal_in_folder(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .args(["/select,", &path])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(EngineState::default())
        .invoke_handler(tauri::generate_handler![
            detect_capabilities,
            install_ffmpeg,
            probe_video,
            compress_video,
            cancel_compression,
            reveal_in_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Velox");
}
