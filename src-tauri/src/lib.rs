mod db;
mod engine;
mod hls_capture;
mod media_server;
mod models;
mod stripchat;

use db::Database;
use engine::StudioEngine;
use models::{
    DiagnosticsInfo, HealthInfo, LogEntry, OkResponse, PlaybackSession, PreviewInfo, ProbeResult,
    RecordingSession, RecordingView, Settings, StreamInput, StreamView, SystemInfo,
};
use reqwest::Client;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
fn get_media_base_url(engine: State<'_, StudioEngine>) -> String {
    engine.media_base_url()
}

#[tauri::command]
fn get_health(engine: State<'_, StudioEngine>) -> HealthInfo {
    engine.health()
}

#[tauri::command]
fn get_diagnostics(engine: State<'_, StudioEngine>) -> Result<DiagnosticsInfo, String> {
    engine.diagnostics()
}

#[tauri::command]
fn get_system_info(engine: State<'_, StudioEngine>) -> SystemInfo {
    engine.get_system_info()
}

#[tauri::command]
fn list_streams(engine: State<'_, StudioEngine>) -> Result<Vec<StreamView>, String> {
    engine.list_streams()
}

#[tauri::command]
fn create_stream(engine: State<'_, StudioEngine>, payload: StreamInput) -> Result<StreamView, String> {
    engine.create_stream(payload)
}

#[tauri::command]
fn update_stream(
    engine: State<'_, StudioEngine>,
    id: i64,
    payload: StreamInput,
) -> Result<StreamView, String> {
    engine.update_stream(id, payload)
}

#[tauri::command]
fn delete_stream(engine: State<'_, StudioEngine>, id: i64) -> Result<OkResponse, String> {
    engine.delete_stream(id)
}

#[tauri::command]
async fn probe_url(engine: State<'_, StudioEngine>, url: String) -> Result<ProbeResult, String> {
    engine.probe_url(&url).await
}

#[tauri::command]
async fn probe_stream(engine: State<'_, StudioEngine>, id: i64) -> Result<ProbeResult, String> {
    engine.probe_stream(id).await
}

#[tauri::command]
async fn start_recording(
    engine: State<'_, StudioEngine>,
    id: i64,
) -> Result<RecordingSession, String> {
    engine.start_recording(id).await
}

#[tauri::command]
fn stop_recording(engine: State<'_, StudioEngine>, id: i64) -> Result<OkResponse, String> {
    engine.stop_recording(id)
}

#[tauri::command]
async fn start_preview(engine: State<'_, StudioEngine>, id: i64) -> Result<PreviewInfo, String> {
    engine.start_preview(id).await
}

#[tauri::command]
fn stop_preview(engine: State<'_, StudioEngine>, id: i64) -> OkResponse {
    engine.stop_preview(id);
    OkResponse { ok: true, state: None }
}

#[tauri::command]
async fn start_timeshift(
    engine: State<'_, StudioEngine>,
    id: i64,
) -> Result<PlaybackSession, String> {
    engine.start_timeshift(id).await
}

#[tauri::command]
fn stop_timeshift(engine: State<'_, StudioEngine>, id: i64) -> OkResponse {
    engine.stop_timeshift(id);
    OkResponse { ok: true, state: None }
}

#[tauri::command]
fn list_recordings(engine: State<'_, StudioEngine>) -> Result<Vec<RecordingView>, String> {
    engine.list_recordings()
}

#[tauri::command]
fn delete_recording(engine: State<'_, StudioEngine>, id: i64) -> Result<OkResponse, String> {
    engine.delete_recording(id)
}

#[tauri::command]
fn get_settings(engine: State<'_, StudioEngine>) -> Result<Settings, String> {
    engine.get_settings()
}

#[tauri::command]
fn save_settings(
    engine: State<'_, StudioEngine>,
    patch: HashMap<String, serde_json::Value>,
) -> Result<Settings, String> {
    engine.save_settings(patch)
}

#[tauri::command]
fn list_logs(engine: State<'_, StudioEngine>) -> Result<Vec<LogEntry>, String> {
    engine.list_logs()
}

#[tauri::command]
fn open_path(app: AppHandle, path: String) -> Result<OkResponse, String> {
    let target = PathBuf::from(path.trim());
    if !target.exists() {
        return Err("Target file or folder does not exist.".to_string());
    }
    app.opener()
        .open_path(target.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("Could not open path: {e}"))?;
    Ok(OkResponse { ok: true, state: None })
}

#[tauri::command]
fn open_external_browser(app: AppHandle, url: String) -> Result<OkResponse, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        return Err("Enter a valid HTTP or HTTPS URL.".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("Could not open browser: {e}"))?;
    Ok(OkResponse { ok: true, state: None })
}

#[tauri::command]
fn open_in_external_player(
    engine: State<'_, StudioEngine>,
    url: String,
    title: Option<String>,
) -> Result<String, String> {
    engine.open_in_external_player(&url, title.as_deref())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| {
                    dirs::data_local_dir()
                        .unwrap_or_else(std::env::temp_dir)
                        .join("StreamXStudio")
                });
            let default_recordings_dir = dirs::video_dir()
                .unwrap_or_else(|| data_dir.clone())
                .join("StreamX Recordings");
            let media_dir = data_dir.join("media");
            let previews_dir = media_dir.join("previews");
            let timeshift_dir = media_dir.join("timeshift");

            fs::create_dir_all(&previews_dir)?;
            fs::create_dir_all(&timeshift_dir)?;
            fs::create_dir_all(&default_recordings_dir)?;

            let db_path = data_dir.join("streamx.db");
            let db = Database::open(db_path, default_recordings_dir)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            let http = Client::builder()
                .redirect(reqwest::redirect::Policy::limited(8))
                .build()?;

            let media_port = tauri::async_runtime::block_on(media_server::start_media_server(
                db.clone(),
                http.clone(),
                media_dir,
            ))
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;

            let engine = StudioEngine::new(
                db,
                http,
                app.handle().clone(),
                media_port,
                data_dir,
                previews_dir,
                timeshift_dir,
            );

            app.manage(engine);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_media_base_url,
            get_health,
            get_diagnostics,
            get_system_info,
            list_streams,
            create_stream,
            update_stream,
            delete_stream,
            probe_url,
            probe_stream,
            start_recording,
            stop_recording,
            start_preview,
            stop_preview,
            start_timeshift,
            stop_timeshift,
            list_recordings,
            delete_recording,
            get_settings,
            save_settings,
            list_logs,
            open_path,
            open_external_browser,
            open_in_external_player,
        ])
        .build(tauri::generate_context!())
        .expect("error while building StreamX Studio");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { .. } | RunEvent::Exit = event {
            if let Some(engine) = app_handle.try_state::<StudioEngine>() {
                engine.shutdown_all();
            }
        }
    });
}
