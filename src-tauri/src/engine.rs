use crate::db::Database;
use crate::hls_capture::{probe_hls_is_fmp4, run_native_hls_recording, run_native_hls_timeshift};
use crate::models::{
    AvailabilityInfo, DiagnosticsInfo, DiskInfo, HealthInfo, OkResponse, PlaybackSession,
    PreviewInfo, ProbeResult, RecordingSession, RecordingView, ResolverStatus, Settings,
    StreamInput, StreamRecord, StreamView, SystemInfo,
};
use crate::stripchat::{is_stripchat_url, resolve_stripchat_stream, select_variant};
use chrono::Utc;
use reqwest::Client;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::{Disks, Networks, System};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::oneshot;

struct ActiveRecording {
    recording_id: i64,
    stream_id: i64,
    name: String,
    url: String,
    state: String,
    started_at: Instant,
    path: String,
    error: Option<String>,
    retry_count: u32,
    resolution: Option<String>,
    bitrate: Option<u64>,
    stopping: bool,
    stop_tx: Option<oneshot::Sender<()>>,
}

struct ActivePreview {
    state: String,
    url: String,
    error: Option<String>,
    started_at_secs: f64,
    dir: PathBuf,
    stop_tx: Option<oneshot::Sender<()>>,
}

struct ActiveTimeShift {
    session_id: String,
    stream_id: i64,
    state: String,
    error: Option<String>,
    url: String,
    started_at: Instant,
    started_at_secs: f64,
    buffer_minutes: u64,
    dir: PathBuf,
    stop_tx: Option<oneshot::Sender<()>>,
}

struct TelemetryState {
    system: System,
    networks: Networks,
    disks: Disks,
    prev_net_bytes: u64,
    prev_net_time: Instant,
}

struct StudioInner {
    db: Database,
    http: Client,
    app_handle: AppHandle,
    media_port: u16,
    data_dir: PathBuf,
    previews_dir: PathBuf,
    timeshift_dir: PathBuf,
    has_ffmpeg: bool,
    has_ffprobe: bool,
    gstreamer_ready: bool,
    gstreamer_missing: Option<String>,
    active_recordings: Mutex<HashMap<i64, ActiveRecording>>,
    stream_recording_map: Mutex<HashMap<i64, i64>>,
    active_previews: Mutex<HashMap<i64, ActivePreview>>,
    active_timeshifts: Mutex<HashMap<i64, ActiveTimeShift>>,
    monitor_status: Mutex<HashMap<i64, AvailabilityInfo>>,
    telemetry: Mutex<TelemetryState>,
}

#[derive(Clone)]
pub struct StudioEngine {
    inner: Arc<StudioInner>,
}

fn now_unix_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

fn file_size_safe(path: &str) -> u64 {
    fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn dir_size_safe(dir: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    let mut total = 0u64;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('_');
    if trimmed.is_empty() {
        "stream".to_string()
    } else {
        trimmed.to_string()
    }
}

fn command_no_window(program: &str) -> Command {
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn detect_binary(program: &str) -> bool {
    #[allow(unused_mut)]
    let mut cmd = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd.arg("-version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn detect_gstreamer_support() -> (bool, Option<String>) {
    if let Ok(status) = std::process::Command::new("gst-inspect-1.0")
        .arg("autoaudiosink")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
    {
        if status.success() {
            return (true, None);
        }
        return (
            false,
            Some("GStreamer element autoaudiosink (gst-plugins-good) not found".to_string()),
        );
    }

    let mut search_dirs: Vec<PathBuf> = vec![
        PathBuf::from("/usr/lib/x86_64-linux-gnu/gstreamer-1.0"),
        PathBuf::from("/usr/lib/aarch64-linux-gnu/gstreamer-1.0"),
        PathBuf::from("/usr/lib/gstreamer-1.0"),
        PathBuf::from("/usr/lib64/gstreamer-1.0"),
        PathBuf::from("/usr/local/lib/gstreamer-1.0"),
    ];
    for var in ["GST_PLUGIN_PATH", "GST_PLUGIN_SYSTEM_PATH_1_0"] {
        if let Ok(val) = std::env::var(var) {
            for entry in std::env::split_paths(&val) {
                search_dirs.push(entry);
            }
        }
    }

    for dir in search_dirs {
        if dir.join("libgstautodetect.so").exists() {
            return (true, None);
        }
    }

    (
        false,
        Some("GStreamer element autoaudiosink (gst-plugins-good) not found".to_string()),
    )
}

#[cfg(not(target_os = "linux"))]
fn detect_gstreamer_support() -> (bool, Option<String>) {
    (true, None)
}

fn total_network_bytes(networks: &Networks) -> u64 {
    networks
        .iter()
        .filter(|(name, _)| !name.eq_ignore_ascii_case("lo") && !name.starts_with("Loopback"))
        .map(|(_, data)| data.total_received().saturating_add(data.total_transmitted()))
        .sum()
}

fn build_hls_proxy_url(port: u16, target_url: &str, mode: &str) -> String {
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("url", target_url)
        .append_pair("mode", mode)
        .finish();
    format!("http://127.0.0.1:{port}/api/hls-proxy?{query}")
}

impl StudioEngine {
    pub fn new(
        db: Database,
        http: Client,
        app_handle: AppHandle,
        media_port: u16,
        data_dir: PathBuf,
        previews_dir: PathBuf,
        timeshift_dir: PathBuf,
    ) -> Self {
        let has_ffmpeg = detect_binary("ffmpeg");
        let has_ffprobe = detect_binary("ffprobe");
        let (gstreamer_ready, gstreamer_missing) = detect_gstreamer_support();

        let mut system = System::new_all();
        system.refresh_cpu_usage();
        system.refresh_memory();
        let networks = Networks::new_with_refreshed_list();
        let disks = Disks::new_with_refreshed_list();
        let prev_net_bytes = total_network_bytes(&networks);

        db.add_log("info", "StreamX Studio Rust engine initialized");
        if let Some(ref missing) = gstreamer_missing {
            db.add_log(
                "warning",
                &format!("{missing}. Embedded WebView video playback paused until installed; external player available."),
            );
        }

        let engine = Self {
            inner: Arc::new(StudioInner {
                db,
                http,
                app_handle,
                media_port,
                data_dir,
                previews_dir,
                timeshift_dir,
                has_ffmpeg,
                has_ffprobe,
                gstreamer_ready,
                gstreamer_missing,
                active_recordings: Mutex::new(HashMap::new()),
                stream_recording_map: Mutex::new(HashMap::new()),
                active_previews: Mutex::new(HashMap::new()),
                active_timeshifts: Mutex::new(HashMap::new()),
                monitor_status: Mutex::new(HashMap::new()),
                telemetry: Mutex::new(TelemetryState {
                    system,
                    networks,
                    disks,
                    prev_net_bytes,
                    prev_net_time: Instant::now(),
                }),
            }),
        };

        engine.spawn_background_tasks();
        engine
    }

    pub fn media_base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.inner.media_port)
    }

    fn emit_event<T: serde::Serialize>(&self, event: &str, payload: &T) {
        let _ = self.inner.app_handle.emit(event, payload);
    }

    fn recording_snapshot(rec: &ActiveRecording) -> RecordingSession {
        RecordingSession {
            recording_id: rec.recording_id,
            stream_id: rec.stream_id,
            state: rec.state.clone(),
            duration: rec.started_at.elapsed().as_secs_f64(),
            file_size: file_size_safe(&rec.path),
            path: rec.path.clone(),
            error: rec.error.clone(),
            retry_count: rec.retry_count,
            name: rec.name.clone(),
            url: rec.url.clone(),
            resolution: rec.resolution.clone(),
            bitrate: rec.bitrate,
        }
    }

    fn timeshift_snapshot(ts: &ActiveTimeShift) -> PlaybackSession {
        let elapsed = ts.started_at.elapsed().as_secs_f64();
        let max_secs = (ts.buffer_minutes * 60) as f64;
        PlaybackSession {
            session_id: ts.session_id.clone(),
            stream_id: ts.stream_id,
            state: ts.state.clone(),
            error: ts.error.clone(),
            url: ts.url.clone(),
            started_at: ts.started_at_secs,
            buffer_minutes: ts.buffer_minutes,
            buffer_seconds: elapsed.min(max_secs),
            storage_bytes: dir_size_safe(&ts.dir),
        }
    }

    fn stream_view(&self, stream: StreamRecord) -> StreamView {
        let session = {
            let map = self.inner.stream_recording_map.lock().unwrap();
            let recs = self.inner.active_recordings.lock().unwrap();
            map.get(&stream.id)
                .and_then(|rec_id| recs.get(rec_id))
                .map(Self::recording_snapshot)
        };

        let availability = {
            let status = self.inner.monitor_status.lock().unwrap();
            status.get(&stream.id).cloned().unwrap_or_default()
        };

        let preview = {
            let previews = self.inner.active_previews.lock().unwrap();
            previews.get(&stream.id).map(|p| PreviewInfo {
                state: p.state.clone(),
                url: p.url.clone(),
                error: p.error.clone(),
                started_at: p.started_at_secs,
            })
        };

        let timeshift = {
            let ts_map = self.inner.active_timeshifts.lock().unwrap();
            ts_map.get(&stream.id).map(Self::timeshift_snapshot)
        };

        StreamView {
            id: stream.id,
            name: stream.name,
            url: stream.url,
            group_name: stream.group_name,
            quality: stream.quality,
            container: stream.container,
            auto_record: stream.auto_record,
            monitor: stream.monitor,
            created_at: stream.created_at,
            session,
            availability,
            preview,
            timeshift,
        }
    }

    pub fn health(&self) -> HealthInfo {
        HealthInfo {
            ok: true,
            streamlink: ResolverStatus {
                installed: true,
                version: Some("Native Rust Stripchat + HLS Engine".to_string()),
            },
            ffmpeg: self.inner.has_ffmpeg,
            ffprobe: self.inner.has_ffprobe,
            gstreamer_ready: self.inner.gstreamer_ready,
            gstreamer_missing: self.inner.gstreamer_missing.clone(),
        }
    }

    pub fn diagnostics(&self) -> Result<DiagnosticsInfo, String> {
        let settings = self.inner.db.get_settings()?;
        Ok(DiagnosticsInfo {
            runtime: format!("Tauri v2 · Rust Native ({})", std::env::consts::OS),
            streamlink: ResolverStatus {
                installed: true,
                version: Some("Native Rust Stripchat + HLS Engine".to_string()),
            },
            ffmpeg: if self.inner.has_ffmpeg {
                Some("ffmpeg".to_string())
            } else {
                Some("Native Rust HLS Capture".to_string())
            },
            ffprobe: if self.inner.has_ffprobe {
                Some("ffprobe".to_string())
            } else {
                None
            },
            gstreamer_ready: self.inner.gstreamer_ready,
            gstreamer_missing: self.inner.gstreamer_missing.clone(),
            database: self.inner.db.path_string(),
            recording_dir: settings.recording_dir,
        })
    }

    pub fn open_in_external_player(&self, target: &str, title: Option<&str>) -> Result<String, String> {
        let trimmed = target.trim();
        if trimmed.is_empty() {
            return Err("No media URL or file path provided.".to_string());
        }
        let window_title = title.unwrap_or("StreamX Studio");

        let candidates: Vec<(&str, Vec<String>)> = vec![
            (
                "mpv",
                vec![
                    format!("--force-media-title={window_title}"),
                    trimmed.to_string(),
                ],
            ),
            (
                "vlc",
                vec![
                    format!("--meta-title={window_title}"),
                    trimmed.to_string(),
                ],
            ),
            (
                "ffplay",
                vec![
                    "-window_title".to_string(),
                    window_title.to_string(),
                    "-autoexit".to_string(),
                    trimmed.to_string(),
                ],
            ),
        ];

        for (bin, args) in candidates {
            let spawn_res = std::process::Command::new(bin)
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            if spawn_res.is_ok() {
                self.inner
                    .db
                    .add_log("info", &format!("Opened external player ({bin}) for {window_title}"));
                return Ok(bin.to_string());
            }
        }

        Err("No external video player found. Install mpv, vlc, or ffplay (part of ffmpeg).".to_string())
    }

    pub fn get_system_info(&self) -> SystemInfo {
        let settings = self
            .inner
            .db
            .get_settings()
            .unwrap_or_else(|_| Settings::default_with_dir(self.inner.data_dir.clone()));

        let mut tel = self.inner.telemetry.lock().unwrap();
        tel.system.refresh_cpu_usage();
        tel.system.refresh_memory();
        tel.networks.refresh();
        tel.disks.refresh();

        let cpu = ((tel.system.global_cpu_usage() as f64) * 10.0).round() / 10.0;
        let total_mem = tel.system.total_memory();
        let used_mem = tel.system.used_memory();
        let ram = if total_mem > 0 {
            ((used_mem as f64 / total_mem as f64) * 1000.0).round() / 10.0
        } else {
            0.0
        };

        let curr_net = total_network_bytes(&tel.networks);
        let elapsed = tel.prev_net_time.elapsed().as_secs_f64().max(0.1);
        let net_diff = curr_net.saturating_sub(tel.prev_net_bytes);
        let network_bps = (net_diff as f64 / elapsed).round() as u64;
        tel.prev_net_bytes = curr_net;
        tel.prev_net_time = Instant::now();

        let target_path = if Path::new(&settings.recording_dir).exists() {
            PathBuf::from(&settings.recording_dir)
        } else {
            self.inner.data_dir.clone()
        };
        let canonical = target_path.canonicalize().unwrap_or(target_path);

        let mut best_mount_len = 0usize;
        let mut free = 0u64;
        let mut total = 0u64;
        for disk in tel.disks.iter() {
            let mp = disk.mount_point();
            if canonical.starts_with(mp) {
                let len = mp.as_os_str().len();
                if len >= best_mount_len {
                    best_mount_len = len;
                    free = disk.available_space();
                    total = disk.total_space();
                }
            }
        }
        if total == 0 {
            if let Some(disk) = tel.disks.iter().next() {
                free = disk.available_space();
                total = disk.total_space();
            }
        }

        let low_bytes = (settings.low_disk_gb_f64() * 1024.0 * 1024.0 * 1024.0) as u64;
        let low = free > 0 && free < low_bytes;

        SystemInfo {
            cpu,
            ram,
            network_bps,
            disk: DiskInfo { free, total, low },
        }
    }

    pub fn list_streams(&self) -> Result<Vec<StreamView>, String> {
        let streams = self.inner.db.list_streams()?;
        Ok(streams.into_iter().map(|s| self.stream_view(s)).collect())
    }

    pub fn create_stream(&self, input: StreamInput) -> Result<StreamView, String> {
        let rec = self.inner.db.create_stream(input)?;
        self.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": rec.id }));
        Ok(self.stream_view(rec))
    }

    pub fn update_stream(&self, id: i64, input: StreamInput) -> Result<StreamView, String> {
        let rec = self.inner.db.update_stream(id, input)?;
        self.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": id }));
        Ok(self.stream_view(rec))
    }

    pub fn delete_stream(&self, id: i64) -> Result<OkResponse, String> {
        {
            let map = self.inner.stream_recording_map.lock().unwrap();
            if map.contains_key(&id) {
                return Err("Stop the active recording before removing this stream.".to_string());
            }
        }
        self.stop_preview(id);
        self.stop_timeshift(id);
        self.inner.db.delete_stream(id)?;
        self.inner.monitor_status.lock().unwrap().remove(&id);
        self.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": id }));
        Ok(OkResponse { ok: true, state: None })
    }

    pub async fn probe_url(&self, url: &str) -> Result<ProbeResult, String> {
        let trimmed = url.trim();
        if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
            return Err("Stream URLs must use HTTP or HTTPS.".to_string());
        }

        if is_stripchat_url(trimmed) {
            let resolved = resolve_stripchat_stream(&self.inner.http, trimmed).await?;
            let best = select_variant(&resolved, "best");
            return Ok(ProbeResult {
                ok: true,
                qualities: resolved.qualities,
                resolution: best.as_ref().and_then(|v| v.resolution.clone()),
                bitrate: best.as_ref().and_then(|v| v.bandwidth),
            });
        }

        if self.inner.has_ffprobe {
            let output = tokio::time::timeout(
                Duration::from_secs(7),
                command_no_window("ffprobe")
                    .args([
                        "-v",
                        "error",
                        "-print_format",
                        "json",
                        "-show_streams",
                        "-show_format",
                        "-rw_timeout",
                        "5000000",
                        trimmed,
                    ])
                    .output(),
            )
            .await;

            if let Ok(Ok(out)) = output {
                if out.status.success() {
                    let parsed: serde_json::Value =
                        serde_json::from_slice(&out.stdout).unwrap_or_default();
                    let mut qualities = vec!["best".to_string()];
                    let mut seen: HashSet<String> = HashSet::from(["best".to_string()]);
                    let mut resolution: Option<String> = None;

                    if let Some(streams) = parsed.get("streams").and_then(|s| s.as_array()) {
                        if let Some(video) = streams
                            .iter()
                            .find(|s| s.get("codec_type").and_then(|v| v.as_str()) == Some("video"))
                        {
                            if let Some(h) = video.get("height").and_then(|v| v.as_u64()) {
                                let label = format!("{h}p");
                                if seen.insert(label.clone()) {
                                    qualities.push(label);
                                }
                                if let Some(w) = video.get("width").and_then(|v| v.as_u64()) {
                                    resolution = Some(format!("{w}x{h}"));
                                }
                            }
                        }
                    }
                    if seen.insert("worst".to_string()) {
                        qualities.push("worst".to_string());
                    }
                    let bitrate = parsed
                        .get("format")
                        .and_then(|f| f.get("bit_rate"))
                        .and_then(|b| b.as_str())
                        .and_then(|s| s.parse::<u64>().ok());

                    return Ok(ProbeResult {
                        ok: true,
                        qualities,
                        resolution,
                        bitrate,
                    });
                }
            }
        }

        let res = self
            .inner
            .http
            .head(trimmed)
            .timeout(Duration::from_secs(6))
            .send()
            .await
            .map_err(|e| format!("Unable to reach stream URL: {e}"))?;
        let status = res.status().as_u16();
        if !(200..300).contains(&status) && status != 405 {
            return Err(format!("Source responded with HTTP {status}."));
        }
        let ct = res
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        let lower_url = trimmed.to_lowercase();
        let is_media = ct.contains("mpegurl")
            || ct.contains("video/")
            || ct.contains("audio/")
            || ct.contains("octet-stream")
            || [".m3u8", ".mp4", ".ts", ".flv", ".mkv"]
                .iter()
                .any(|ext| lower_url.contains(ext));
        if is_media {
            return Ok(ProbeResult {
                ok: true,
                qualities: vec![
                    "best".to_string(),
                    "1080p".to_string(),
                    "720p".to_string(),
                    "worst".to_string(),
                ],
                resolution: None,
                bitrate: None,
            });
        }

        Err("Direct media stream not detected at this URL. Provide a supported channel URL or direct HLS (.m3u8) stream.".to_string())
    }

    pub async fn probe_stream(&self, id: i64) -> Result<ProbeResult, String> {
        let stream = self
            .inner
            .db
            .get_stream(id)?
            .ok_or_else(|| "Stream not found.".to_string())?;
        match self.probe_url(&stream.url).await {
            Ok(result) => {
                let info = AvailabilityInfo {
                    state: "live".to_string(),
                    qualities: result.qualities.clone(),
                    error: None,
                };
                self.inner
                    .monitor_status
                    .lock()
                    .unwrap()
                    .insert(id, info.clone());
                self.emit_event(
                    "streamx://stream-status",
                    &serde_json::json!({
                        "stream_id": id,
                        "state": info.state,
                        "qualities": info.qualities,
                        "error": info.error
                    }),
                );
                Ok(result)
            }
            Err(message) => {
                let info = AvailabilityInfo {
                    state: "offline".to_string(),
                    qualities: Vec::new(),
                    error: Some(message.clone()),
                };
                self.inner
                    .monitor_status
                    .lock()
                    .unwrap()
                    .insert(id, info.clone());
                self.emit_event(
                    "streamx://stream-status",
                    &serde_json::json!({
                        "stream_id": id,
                        "state": info.state,
                        "qualities": info.qualities,
                        "error": info.error
                    }),
                );
                Err(message)
            }
        }
    }

    async fn resolve_playable_input(
        &self,
        stream: &StreamRecord,
    ) -> Result<(String, Option<String>, Option<u64>), String> {
        if is_stripchat_url(&stream.url) {
            let resolved = resolve_stripchat_stream(&self.inner.http, &stream.url).await?;
            let variant = select_variant(&resolved, &stream.quality)
                .ok_or_else(|| "No playable quality variant found.".to_string())?;
            let proxy_url =
                build_hls_proxy_url(self.inner.media_port, &variant.url, &variant.mode);
            return Ok((proxy_url, variant.resolution, variant.bandwidth));
        }
        Ok((stream.url.clone(), None, None))
    }

    pub async fn start_recording(&self, stream_id: i64) -> Result<RecordingSession, String> {
        let stream = self
            .inner
            .db
            .get_stream(stream_id)?
            .ok_or_else(|| "Stream not found.".to_string())?;

        let use_native_hls = !self.inner.has_ffmpeg;

        let settings = self.inner.db.get_settings()?;
        {
            let map = self.inner.stream_recording_map.lock().unwrap();
            if map.contains_key(&stream.id) {
                return Err("This stream already has an active recording.".to_string());
            }
            let limit = settings.max_recordings_usize();
            if map.len() >= limit {
                return Err(format!(
                    "Recording limit reached ({limit}). Change it in Settings to allow more sessions."
                ));
            }
        }

        let (initial_input, resolution, bitrate) = self.resolve_playable_input(&stream).await?;

        let rec_dir = PathBuf::from(&settings.recording_dir);
        fs::create_dir_all(&rec_dir)
            .map_err(|e| format!("Could not create recording folder: {e}"))?;

        let stamp = Utc::now().to_rfc3339();
        let safe_stamp = Utc::now().format("%Y-%m-%dT%H-%M-%S").to_string();
        let base_name = format!("{}_{}", sanitize_filename(&stream.name), safe_stamp);
        let segment_minutes = settings.segment_minutes_u64();

        let effective_container = if use_native_hls {
            if is_stripchat_url(&stream.url)
                || probe_hls_is_fmp4(&self.inner.http, &initial_input).await
            {
                "mp4".to_string()
            } else {
                "ts".to_string()
            }
        } else {
            stream.container.clone()
        };

        let output_path = if !use_native_hls && segment_minutes > 0 {
            rec_dir.join(format!("{base_name}_%03d.{effective_container}"))
        } else {
            rec_dir.join(format!("{base_name}.{effective_container}"))
        };
        let output_str = output_path.to_string_lossy().to_string();

        let rec_row = self.inner.db.insert_recording(
            stream.id,
            &stream.name,
            &output_str,
            &effective_container,
            &stamp,
        )?;

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let active = ActiveRecording {
            recording_id: rec_row.id,
            stream_id: stream.id,
            name: stream.name.clone(),
            url: stream.url.clone(),
            state: "starting".to_string(),
            started_at: Instant::now(),
            path: output_str.clone(),
            error: None,
            retry_count: 0,
            resolution,
            bitrate,
            stopping: false,
            stop_tx: Some(stop_tx),
        };
        let initial_snap = Self::recording_snapshot(&active);

        {
            self.inner
                .active_recordings
                .lock()
                .unwrap()
                .insert(rec_row.id, active);
            self.inner
                .stream_recording_map
                .lock()
                .unwrap()
                .insert(stream.id, rec_row.id);
        }

        self.inner
            .db
            .add_log("info", &format!("Recording started: {}", stream.name));
        self.emit_event("streamx://recording", &initial_snap);

        let engine = self.clone();
        let stream_clone = stream.clone();
        let rec_id = rec_row.id;
        let retry_secs = settings.retry_seconds_u64();
        let rec_dir_clone = rec_dir.clone();
        let base_name_clone = base_name.clone();
        let initial_started_at = stamp.clone();
        const MAX_RECORDING_RETRIES: u32 = 5;

        if use_native_hls {
            tokio::spawn(async move {
                let mut active_input = initial_input;
                let mut consecutive_retries: u32 = 0;
                let mut last_error: Option<String> = None;
                let mut requested_stop = false;

                loop {
                    let bytes_before = file_size_safe(&output_str);
                    let attempt_started = Instant::now();
                    let mut transitioned = false;

                    let res = run_native_hls_recording(
                        engine.inner.http.clone(),
                        active_input.clone(),
                        output_path.clone(),
                        &mut stop_rx,
                        |bytes| {
                            if !transitioned && bytes > bytes_before {
                                transitioned = true;
                                let mut snap_to_emit = None;
                                {
                                    let mut recs = engine.inner.active_recordings.lock().unwrap();
                                    if let Some(r) = recs.get_mut(&rec_id) {
                                        r.state = "recording".to_string();
                                        r.error = None;
                                        engine.inner.db.update_recording_status(
                                            rec_id,
                                            "recording",
                                            None,
                                            None,
                                        );
                                        snap_to_emit = Some(Self::recording_snapshot(r));
                                    }
                                }
                                if let Some(s) = snap_to_emit {
                                    engine.emit_event("streamx://recording", &s);
                                }
                            }
                        },
                    )
                    .await;

                    let is_stopping = requested_stop || {
                        let recs = engine.inner.active_recordings.lock().unwrap();
                        recs.get(&rec_id).map(|r| r.stopping).unwrap_or(true)
                    };
                    if is_stopping {
                        break;
                    }

                    // If we captured new media for a sustained period, reset consecutive retries
                    let bytes_after = file_size_safe(&output_str);
                    if bytes_after > bytes_before.saturating_add(65_536)
                        && attempt_started.elapsed() >= Duration::from_secs(15)
                    {
                        consecutive_retries = 0;
                    }

                    if let Err(err) = res {
                        last_error = Some(err);
                    } else {
                        last_error = Some("Stream feed paused or ended; verifying broadcast…".to_string());
                    }

                    // Try up to 5 times to verify whether the stream is still live before finalizing
                    let mut reconnected = false;
                    while consecutive_retries < MAX_RECORDING_RETRIES {
                        consecutive_retries += 1;
                        let status_msg = format!(
                            "Stream interrupted; verifying broadcast (attempt {consecutive_retries}/{MAX_RECORDING_RETRIES})…"
                        );
                        {
                            let mut recs = engine.inner.active_recordings.lock().unwrap();
                            if let Some(r) = recs.get_mut(&rec_id) {
                                if r.stopping {
                                    requested_stop = true;
                                    break;
                                }
                                r.retry_count = consecutive_retries;
                                r.state = "reconnecting".to_string();
                                r.error = Some(status_msg.clone());
                                let snap = Self::recording_snapshot(r);
                                drop(recs);
                                engine.inner.db.update_recording_status(
                                    rec_id,
                                    "reconnecting",
                                    None,
                                    Some(&status_msg),
                                );
                                engine.emit_event("streamx://recording", &snap);
                            } else {
                                requested_stop = true;
                                break;
                            }
                        }
                        engine.inner.db.add_log(
                            "warning",
                            &format!(
                                "{}: checking if still live (attempt {consecutive_retries}/{MAX_RECORDING_RETRIES})",
                                stream_clone.name
                            ),
                        );

                        tokio::select! {
                            _ = &mut stop_rx => {
                                requested_stop = true;
                                break;
                            }
                            _ = tokio::time::sleep(Duration::from_secs(retry_secs)) => {}
                        }

                        let verify_res = if is_stripchat_url(&stream_clone.url) {
                            engine.resolve_playable_input(&stream_clone).await
                        } else {
                            match engine.probe_url(&stream_clone.url).await {
                                Ok(_) => engine.resolve_playable_input(&stream_clone).await,
                                Err(e) => Err(e),
                            }
                        };

                        let stopped_during_probe = {
                            let recs = engine.inner.active_recordings.lock().unwrap();
                            recs.get(&rec_id).map(|r| r.stopping).unwrap_or(true)
                        };
                        if stopped_during_probe {
                            requested_stop = true;
                            break;
                        }

                        match verify_res {
                            Ok((fresh_url, _, _)) => {
                                active_input = fresh_url;
                                reconnected = true;
                                engine.inner.db.add_log(
                                    "info",
                                    &format!(
                                        "{}: broadcast confirmed live on attempt {consecutive_retries}/{MAX_RECORDING_RETRIES}, resuming recording",
                                        stream_clone.name
                                    ),
                                );
                                break;
                            }
                            Err(err) => {
                                last_error = Some(err);
                            }
                        }
                    }

                    if requested_stop || !reconnected {
                        break;
                    }
                }

                let final_size = file_size_safe(&output_str);
                let ended_at = Utc::now().to_rfc3339();
                let final_snap = {
                    let mut recs = engine.inner.active_recordings.lock().unwrap();
                    let mut map = engine.inner.stream_recording_map.lock().unwrap();
                    if map.get(&stream_clone.id) == Some(&rec_id) {
                        map.remove(&stream_clone.id);
                    }
                    if let Some(mut r) = recs.remove(&rec_id) {
                        if final_size > 0 {
                            r.state = "completed".to_string();
                            r.error = None;
                        } else {
                            r.state = "error".to_string();
                            r.error = last_error.or_else(|| {
                                Some("No media segments received from stream.".to_string())
                            });
                        }
                        engine.inner.db.update_recording_status(
                            rec_id,
                            &r.state,
                            Some(&ended_at),
                            r.error.as_deref(),
                        );
                        Some(Self::recording_snapshot(&r))
                    } else {
                        None
                    }
                };
                if let Some(snap) = final_snap {
                    if snap.state == "completed" {
                        engine
                            .inner
                            .db
                            .add_log("info", &format!("Recording completed: {}", stream_clone.name));
                    } else {
                        engine.inner.db.add_log(
                            "error",
                            &format!(
                                "Recording ended ({}): {}",
                                stream_clone.name,
                                snap.error.as_deref().unwrap_or("unknown error")
                            ),
                        );
                    }
                    engine.emit_event("streamx://recording-finished", &snap);
                }
            });
            return Ok(initial_snap);
        }

        tokio::spawn(async move {
            let mut input_url = initial_input;
            let mut current_output_str = output_str.clone();
            let mut current_part_started = initial_started_at;
            let mut part_index: u32 = 1;
            let mut consecutive_retries: u32 = 0;
            let mut saved_previous_parts = false;
            let mut last_error: Option<String> = None;

            loop {
                let attempt_started = Instant::now();
                let mut args: Vec<String> = vec![
                    "-y".into(),
                    "-hide_banner".into(),
                    "-loglevel".into(),
                    "warning".into(),
                    "-protocol_whitelist".into(),
                    "file,http,https,tcp,tls,crypto".into(),
                    "-allowed_extensions".into(),
                    "ALL".into(),
                    "-reconnect".into(),
                    "1".into(),
                    "-reconnect_streamed".into(),
                    "1".into(),
                    "-reconnect_delay_max".into(),
                    "5".into(),
                    "-i".into(),
                    input_url.clone(),
                    "-c".into(),
                    "copy".into(),
                ];

                if segment_minutes > 0 {
                    args.extend([
                        "-f".into(),
                        "segment".into(),
                        "-segment_time".into(),
                        (segment_minutes * 60).to_string(),
                        "-reset_timestamps".into(),
                        "1".into(),
                    ]);
                } else if stream_clone.container == "mp4" {
                    args.extend(["-movflags".into(), "+faststart".into()]);
                }
                args.push(current_output_str.clone());

                let spawn_res = command_no_window("ffmpeg")
                    .args(&args)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn();

                let mut child = match spawn_res {
                    Ok(c) => c,
                    Err(e) => {
                        last_error = Some(format!("Failed to launch FFmpeg: {e}"));
                        break;
                    }
                };

                let mut child_stdin = child.stdin.take();
                let mut child_stderr = child.stderr.take();
                let stderr_task = tokio::spawn(async move {
                    let mut buf = String::new();
                    if let Some(mut err) = child_stderr.take() {
                        let _ = err.read_to_string(&mut buf).await;
                    }
                    buf
                });

                let mut tick = tokio::time::interval(Duration::from_secs(1));
                let mut requested_stop = false;

                let _exit_status = loop {
                    tokio::select! {
                        _ = &mut stop_rx, if !requested_stop => {
                            requested_stop = true;
                            if let Some(mut stdin) = child_stdin.take() {
                                let _ = stdin.write_all(b"q\n").await;
                                let _ = stdin.flush().await;
                            }
                            match tokio::time::timeout(Duration::from_secs(4), child.wait()).await {
                                Ok(res) => break res,
                                Err(_) => {
                                    let _ = child.kill().await;
                                    break child.wait().await;
                                }
                            }
                        }
                        status = child.wait() => {
                            break status;
                        }
                        _ = tick.tick() => {
                            let written_now = file_size_safe(&current_output_str);
                            if written_now > 0 {
                                let mut snap_to_emit = None;
                                {
                                    let mut recs = engine.inner.active_recordings.lock().unwrap();
                                    if let Some(r) = recs.get_mut(&rec_id) {
                                        if r.state == "starting" || r.state == "reconnecting" {
                                            r.state = "recording".to_string();
                                            r.error = None;
                                            engine.inner.db.update_recording_status(rec_id, "recording", None, None);
                                            snap_to_emit = Some(Self::recording_snapshot(r));
                                        }
                                    }
                                }
                                if let Some(s) = snap_to_emit {
                                    engine.emit_event("streamx://recording", &s);
                                }
                            }
                        }
                    }
                };

                let stderr_text = stderr_task.await.unwrap_or_default();
                let is_stopping = requested_stop || {
                    let recs = engine.inner.active_recordings.lock().unwrap();
                    recs.get(&rec_id).map(|r| r.stopping).unwrap_or(true)
                };

                if is_stopping {
                    break;
                }

                // Reset retry counter if this part recorded real media for at least 15 seconds
                let part_size = file_size_safe(&current_output_str);
                if part_size > 65_536 && attempt_started.elapsed() >= Duration::from_secs(15) {
                    consecutive_retries = 0;
                }

                last_error = stderr_text
                    .lines()
                    .rev()
                    .find(|l| !l.trim().is_empty())
                    .map(|s| s.trim().to_string())
                    .or_else(|| Some("Stream ended or interrupted; verifying broadcast…".to_string()));

                // Verify up to 5 times whether the source is still broadcasting before finalizing
                let mut reconnected = false;
                while consecutive_retries < MAX_RECORDING_RETRIES {
                    consecutive_retries += 1;
                    let status_msg = format!(
                        "Stream interrupted; checking broadcast (attempt {consecutive_retries}/{MAX_RECORDING_RETRIES})…"
                    );
                    {
                        let mut recs = engine.inner.active_recordings.lock().unwrap();
                        if let Some(r) = recs.get_mut(&rec_id) {
                            if r.stopping {
                                requested_stop = true;
                                break;
                            }
                            r.retry_count = consecutive_retries;
                            r.state = "reconnecting".to_string();
                            r.error = Some(status_msg.clone());
                            let snap = Self::recording_snapshot(r);
                            drop(recs);
                            engine.inner.db.update_recording_status(
                                rec_id,
                                "reconnecting",
                                None,
                                Some(&status_msg),
                            );
                            engine.emit_event("streamx://recording", &snap);
                        } else {
                            requested_stop = true;
                            break;
                        }
                    }

                    engine.inner.db.add_log(
                        "warning",
                        &format!(
                            "{}: verifying broadcast before finalizing (attempt {consecutive_retries}/{MAX_RECORDING_RETRIES})",
                            stream_clone.name
                        ),
                    );

                    // Wait retry_secs or cancel immediately if user clicks Stop
                    tokio::select! {
                        _ = &mut stop_rx => {
                            requested_stop = true;
                            break;
                        }
                        _ = tokio::time::sleep(Duration::from_secs(retry_secs)) => {}
                    }

                    let verify_res = if is_stripchat_url(&stream_clone.url) {
                        engine.resolve_playable_input(&stream_clone).await
                    } else {
                        match engine.probe_url(&stream_clone.url).await {
                            Ok(_) => engine.resolve_playable_input(&stream_clone).await,
                            Err(e) => Err(e),
                        }
                    };

                    let stopped_during_probe = {
                        let recs = engine.inner.active_recordings.lock().unwrap();
                        recs.get(&rec_id).map(|r| r.stopping).unwrap_or(true)
                    };
                    if stopped_during_probe {
                        requested_stop = true;
                        break;
                    }

                    match verify_res {
                        Ok((fresh_url, _, _)) => {
                            input_url = fresh_url;
                            reconnected = true;
                            engine.inner.db.add_log(
                                "info",
                                &format!(
                                    "{}: still live on attempt {consecutive_retries}/{MAX_RECORDING_RETRIES}, resuming recording",
                                    stream_clone.name
                                ),
                            );
                            break;
                        }
                        Err(err) => {
                            last_error = Some(err);
                        }
                    }
                }

                if requested_stop || !reconnected {
                    break;
                }

                // Preserve previous recorded file cleanly instead of overwriting with -y
                if segment_minutes == 0 && file_size_safe(&current_output_str) > 0 {
                    let part_ended = Utc::now().to_rfc3339();
                    engine.inner.db.insert_completed_recording(
                        stream_clone.id,
                        &stream_clone.name,
                        &current_output_str,
                        &stream_clone.container,
                        &current_part_started,
                        &part_ended,
                    );
                    saved_previous_parts = true;

                    part_index += 1;
                    let next_path = rec_dir_clone.join(format!(
                        "{base_name_clone}_part{part_index}.{}",
                        stream_clone.container
                    ));
                    current_output_str = next_path.to_string_lossy().to_string();
                    current_part_started = Utc::now().to_rfc3339();
                    engine
                        .inner
                        .db
                        .update_recording_path(rec_id, &current_output_str);
                    if let Some(r) = engine.inner.active_recordings.lock().unwrap().get_mut(&rec_id) {
                        r.path = current_output_str.clone();
                    }
                }
            }

            let final_size = file_size_safe(&current_output_str);
            let ended_at = Utc::now().to_rfc3339();
            let final_snap = {
                let mut recs = engine.inner.active_recordings.lock().unwrap();
                let mut map = engine.inner.stream_recording_map.lock().unwrap();
                if map.get(&stream_clone.id) == Some(&rec_id) {
                    map.remove(&stream_clone.id);
                }
                if let Some(mut r) = recs.remove(&rec_id) {
                    if final_size > 0 {
                        r.state = "completed".to_string();
                        r.error = None;
                        engine.inner.db.update_recording_status(
                            rec_id,
                            &r.state,
                            Some(&ended_at),
                            None,
                        );
                    } else if saved_previous_parts {
                        // Previous parts were already saved as completed recordings; remove empty trailing part
                        let _ = fs::remove_file(&current_output_str);
                        let _ = engine.inner.db.delete_recording_row(rec_id);
                        r.state = "completed".to_string();
                        r.error = None;
                    } else {
                        r.state = "error".to_string();
                        r.error = last_error.or_else(|| {
                            Some("FFmpeg could not capture this source URL.".to_string())
                        });
                        engine.inner.db.update_recording_status(
                            rec_id,
                            &r.state,
                            Some(&ended_at),
                            r.error.as_deref(),
                        );
                    }
                    Some(Self::recording_snapshot(&r))
                } else {
                    None
                }
            };

            if let Some(snap) = final_snap {
                if snap.state == "completed" {
                    engine
                        .inner
                        .db
                        .add_log("info", &format!("Recording completed: {}", stream_clone.name));
                } else {
                    engine.inner.db.add_log(
                        "error",
                        &format!(
                            "Recording ended ({}): {}",
                            stream_clone.name,
                            snap.error.as_deref().unwrap_or("unknown error")
                        ),
                    );
                }
                engine.emit_event("streamx://recording-finished", &snap);
            }
        });

        Ok(initial_snap)
    }

    pub fn stop_recording(&self, stream_id: i64) -> Result<OkResponse, String> {
        let snap = {
            let map = self.inner.stream_recording_map.lock().unwrap();
            let rec_id = *map
                .get(&stream_id)
                .ok_or_else(|| "No recording is active for this stream.".to_string())?;
            let mut recs = self.inner.active_recordings.lock().unwrap();
            let rec = recs
                .get_mut(&rec_id)
                .ok_or_else(|| "Recording session not found.".to_string())?;
            rec.stopping = true;
            rec.state = "finalizing".to_string();
            if let Some(tx) = rec.stop_tx.take() {
                let _ = tx.send(());
            }
            self.inner
                .db
                .update_recording_status(rec_id, "finalizing", None, None);
            Self::recording_snapshot(rec)
        };
        self.emit_event("streamx://recording", &snap);
        Ok(OkResponse {
            ok: true,
            state: Some("finalizing".to_string()),
        })
    }

    pub fn stop_preview(&self, stream_id: i64) {
        let existing = self.inner.active_previews.lock().unwrap().remove(&stream_id);
        if let Some(mut item) = existing {
            if let Some(tx) = item.stop_tx.take() {
                let _ = tx.send(());
            }
            let _ = fs::remove_dir_all(&item.dir);
        }
    }

    pub async fn start_preview(&self, stream_id: i64) -> Result<PreviewInfo, String> {
        let stream = self
            .inner
            .db
            .get_stream(stream_id)?
            .ok_or_else(|| "Stream not found.".to_string())?;

        self.stop_preview(stream.id);
        let dir = self.inner.previews_dir.join(stream.id.to_string());

        // Fast-path: serve decrypted Stripchat HLS directly via local Axum proxy (instant startup, zero CPU)
        if is_stripchat_url(&stream.url) {
            let started = now_unix_secs();
            match resolve_stripchat_stream(&self.inner.http, &stream.url).await {
                Ok(resolved) => {
                    let variant = select_variant(&resolved, &stream.quality)
                        .ok_or_else(|| "No playable variant found.".to_string())?;
                    let proxy_url = build_hls_proxy_url(
                        self.inner.media_port,
                        &variant.url,
                        &variant.mode,
                    );
                    let info = PreviewInfo {
                        state: "playing".to_string(),
                        url: proxy_url.clone(),
                        error: None,
                        started_at: started,
                    };
                    self.inner.active_previews.lock().unwrap().insert(
                        stream.id,
                        ActivePreview {
                            state: "playing".to_string(),
                            url: proxy_url,
                            error: None,
                            started_at_secs: started,
                            dir,
                            stop_tx: None,
                        },
                    );
                    self.inner.monitor_status.lock().unwrap().insert(
                        stream.id,
                        AvailabilityInfo {
                            state: "live".to_string(),
                            qualities: resolved.qualities,
                            error: None,
                        },
                    );
                    self.inner.db.add_log(
                        "info",
                        &format!("Preview started (direct HLS proxy): {}", stream.name),
                    );
                    self.emit_event(
                        "streamx://stream-status",
                        &serde_json::json!({ "stream_id": stream.id }),
                    );
                    return Ok(info);
                }
                Err(err) => {
                    let info = PreviewInfo {
                        state: "error".to_string(),
                        url: String::new(),
                        error: Some(err.clone()),
                        started_at: started,
                    };
                    self.inner.active_previews.lock().unwrap().insert(
                        stream.id,
                        ActivePreview {
                            state: "error".to_string(),
                            url: String::new(),
                            error: Some(err),
                            started_at_secs: started,
                            dir,
                            stop_tx: None,
                        },
                    );
                    self.emit_event(
                        "streamx://stream-status",
                        &serde_json::json!({ "stream_id": stream.id }),
                    );
                    return Ok(info);
                }
            }
        }

        fs::create_dir_all(&dir).map_err(|e| format!("Could not prepare preview buffer: {e}"))?;
        let playlist = dir.join("index.m3u8");
        let url = format!(
            "http://127.0.0.1:{}/media/previews/{}/index.m3u8",
            self.inner.media_port, stream.id
        );
        let started = now_unix_secs();

        if !self.inner.has_ffmpeg {
            let proxy_url = build_hls_proxy_url(self.inner.media_port, &stream.url, "passthrough");
            let info = PreviewInfo {
                state: "playing".to_string(),
                url: proxy_url.clone(),
                error: None,
                started_at: started,
            };
            self.inner.active_previews.lock().unwrap().insert(
                stream.id,
                ActivePreview {
                    state: "playing".to_string(),
                    url: proxy_url,
                    error: None,
                    started_at_secs: started,
                    dir,
                    stop_tx: None,
                },
            );
            self.inner.db.add_log(
                "info",
                &format!("Preview started (direct HLS proxy): {}", stream.name),
            );
            self.emit_event(
                "streamx://stream-status",
                &serde_json::json!({ "stream_id": stream.id }),
            );
            return Ok(info);
        }

        let settings = self.inner.db.get_settings()?;
        let transcode = settings.preview_transcode_enabled();
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();

        self.inner.active_previews.lock().unwrap().insert(
            stream.id,
            ActivePreview {
                state: "starting".to_string(),
                url: url.clone(),
                error: None,
                started_at_secs: started,
                dir: dir.clone(),
                stop_tx: Some(stop_tx),
            },
        );

        let engine = self.clone();
        let source_url = stream.url.clone();
        let playlist_clone = playlist.clone();
        let sid = stream.id;

        tokio::spawn(async move {
            let mut args: Vec<String> = vec![
                "-y".into(),
                "-hide_banner".into(),
                "-loglevel".into(),
                "warning".into(),
                "-protocol_whitelist".into(),
                "file,http,https,tcp,tls,crypto".into(),
                "-allowed_extensions".into(),
                "ALL".into(),
                "-i".into(),
                source_url,
            ];
            if transcode {
                args.extend([
                    "-c:v".into(),
                    "libx264".into(),
                    "-preset".into(),
                    "ultrafast".into(),
                    "-tune".into(),
                    "zerolatency".into(),
                    "-c:a".into(),
                    "aac".into(),
                    "-b:a".into(),
                    "128k".into(),
                ]);
            } else {
                args.extend(["-c".into(), "copy".into()]);
            }
            args.extend([
                "-f".into(),
                "hls".into(),
                "-hls_time".into(),
                "2".into(),
                "-hls_list_size".into(),
                "6".into(),
                "-hls_flags".into(),
                "delete_segments+append_list".into(),
                playlist_clone.to_string_lossy().to_string(),
            ]);

            let Ok(mut child) = command_no_window("ffmpeg")
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
            else {
                if let Some(p) = engine.inner.active_previews.lock().unwrap().get_mut(&sid) {
                    p.state = "error".to_string();
                    p.error = Some("Failed to launch FFmpeg for live preview.".to_string());
                }
                engine.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": sid }));
                return;
            };

            let mut stderr = child.stderr.take();
            let stderr_task = tokio::spawn(async move {
                let mut s = String::new();
                if let Some(mut e) = stderr.take() {
                    let _ = e.read_to_string(&mut s).await;
                }
                s
            });

            let mut poll = tokio::time::interval(Duration::from_millis(500));
            loop {
                tokio::select! {
                    _ = &mut stop_rx => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        return;
                    }
                    _ = child.wait() => {
                        let err_txt = stderr_task.await.unwrap_or_default();
                        let msg = err_txt
                            .lines()
                            .rev()
                            .find(|l| !l.trim().is_empty())
                            .map(|l| l.trim().to_string())
                            .unwrap_or_else(|| "Preview feed ended or could not open source.".to_string());
                        if let Some(p) = engine.inner.active_previews.lock().unwrap().get_mut(&sid) {
                            p.state = "error".to_string();
                            p.error = Some(msg);
                        }
                        engine.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": sid }));
                        return;
                    }
                    _ = poll.tick() => {
                        if playlist_clone.exists() {
                            let mut changed = false;
                            if let Some(p) = engine.inner.active_previews.lock().unwrap().get_mut(&sid) {
                                if p.state == "starting" {
                                    p.state = "playing".to_string();
                                    changed = true;
                                }
                            }
                            if changed {
                                engine.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": sid }));
                            }
                        }
                    }
                }
            }
        });

        self.inner
            .db
            .add_log("info", &format!("Preview started: {}", stream.name));
        Ok(PreviewInfo {
            state: "starting".to_string(),
            url,
            error: None,
            started_at: started,
        })
    }

    pub fn stop_timeshift(&self, stream_id: i64) {
        let existing = self
            .inner
            .active_timeshifts
            .lock()
            .unwrap()
            .remove(&stream_id);
        if let Some(mut item) = existing {
            if let Some(tx) = item.stop_tx.take() {
                let _ = tx.send(());
            }
            let _ = fs::remove_dir_all(&item.dir);
        }
    }

    pub async fn start_timeshift(&self, stream_id: i64) -> Result<PlaybackSession, String> {
        let stream = self
            .inner
            .db
            .get_stream(stream_id)?
            .ok_or_else(|| "Stream not found.".to_string())?;

        self.stop_timeshift(stream.id);
        let settings = self.inner.db.get_settings()?;
        let sys = self.get_system_info();
        if sys.disk.free > 0 && sys.disk.free < settings.timeshift_min_free_bytes() {
            return Err(format!(
                "Insufficient free disk space for time-shift buffer (minimum {} GB required).",
                settings.timeshift_min_free_gb
            ));
        }

        let dir = self.inner.timeshift_dir.join(stream.id.to_string());
        fs::create_dir_all(&dir).map_err(|e| format!("Could not prepare time-shift buffer: {e}"))?;
        let playlist = dir.join("index.m3u8");
        let url = format!(
            "http://127.0.0.1:{}/media/timeshift/{}/index.m3u8",
            self.inner.media_port, stream.id
        );
        let buffer_minutes = settings.timeshift_buffer_minutes_u64();
        let max_storage_bytes = settings.timeshift_max_storage_bytes();
        let segment_seconds = 2u64;
        let list_size = ((buffer_minutes * 60) / segment_seconds).max(30);
        let started_secs = now_unix_secs();
        let session_id = format!("ts-{}-{}", stream.id, started_secs as u64);

        let use_native_hls = !self.inner.has_ffmpeg;
        let (input_url, _, _) = self.resolve_playable_input(&stream).await?;
        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();

        let active = ActiveTimeShift {
            session_id: session_id.clone(),
            stream_id: stream.id,
            state: "starting".to_string(),
            error: None,
            url: url.clone(),
            started_at: Instant::now(),
            started_at_secs: started_secs,
            buffer_minutes,
            dir: dir.clone(),
            stop_tx: Some(stop_tx),
        };
        let initial_snap = Self::timeshift_snapshot(&active);
        self.inner
            .active_timeshifts
            .lock()
            .unwrap()
            .insert(stream.id, active);

        let engine = self.clone();
        let sid = stream.id;
        let playlist_clone = playlist.clone();
        let dir_clone = dir.clone();

        if use_native_hls {
            tokio::spawn(async move {
                let res = run_native_hls_timeshift(
                    engine.inner.http.clone(),
                    input_url,
                    dir_clone,
                    (buffer_minutes * 60) as f64,
                    max_storage_bytes,
                    stop_rx,
                    || {
                        let mut changed = false;
                        if let Some(ts) = engine.inner.active_timeshifts.lock().unwrap().get_mut(&sid)
                        {
                            if ts.state == "starting" {
                                ts.state = "playing".to_string();
                                changed = true;
                            }
                        }
                        if changed {
                            engine.emit_event(
                                "streamx://stream-status",
                                &serde_json::json!({ "stream_id": sid }),
                            );
                        }
                    },
                )
                .await;

                if let Err(err) = res {
                    if let Some(ts) = engine.inner.active_timeshifts.lock().unwrap().get_mut(&sid) {
                        ts.state = "error".to_string();
                        ts.error = Some(err);
                    }
                    engine.emit_event(
                        "streamx://stream-status",
                        &serde_json::json!({ "stream_id": sid }),
                    );
                }
            });

            self.inner
                .db
                .add_log("info", &format!("Time-shift session started (native HLS): {}", stream.name));
            return Ok(initial_snap);
        }

        tokio::spawn(async move {
            let args: Vec<String> = vec![
                "-y".into(),
                "-hide_banner".into(),
                "-loglevel".into(),
                "warning".into(),
                "-protocol_whitelist".into(),
                "file,http,https,tcp,tls,crypto".into(),
                "-allowed_extensions".into(),
                "ALL".into(),
                "-i".into(),
                input_url,
                "-c".into(),
                "copy".into(),
                "-f".into(),
                "hls".into(),
                "-hls_time".into(),
                segment_seconds.to_string(),
                "-hls_list_size".into(),
                list_size.to_string(),
                "-hls_flags".into(),
                "delete_segments+append_list".into(),
                playlist_clone.to_string_lossy().to_string(),
            ];

            let Ok(mut child) = command_no_window("ffmpeg")
                .args(&args)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
            else {
                if let Some(ts) = engine.inner.active_timeshifts.lock().unwrap().get_mut(&sid) {
                    ts.state = "error".to_string();
                    ts.error = Some("Failed to launch FFmpeg for time-shift.".to_string());
                }
                engine.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": sid }));
                return;
            };

            let mut stderr = child.stderr.take();
            let stderr_task = tokio::spawn(async move {
                let mut s = String::new();
                if let Some(mut e) = stderr.take() {
                    let _ = e.read_to_string(&mut s).await;
                }
                s
            });

            let mut poll = tokio::time::interval(Duration::from_millis(750));
            loop {
                tokio::select! {
                    _ = &mut stop_rx => {
                        let _ = child.kill().await;
                        let _ = child.wait().await;
                        return;
                    }
                    _ = child.wait() => {
                        let err_txt = stderr_task.await.unwrap_or_default();
                        let msg = err_txt
                            .lines()
                            .rev()
                            .find(|l| !l.trim().is_empty())
                            .map(|l| l.trim().to_string())
                            .unwrap_or_else(|| "Time-shift capture ended or could not open source.".to_string());
                        if let Some(ts) = engine.inner.active_timeshifts.lock().unwrap().get_mut(&sid) {
                            ts.state = "error".to_string();
                            ts.error = Some(msg);
                        }
                        engine.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": sid }));
                        return;
                    }
                    _ = poll.tick() => {
                        if playlist_clone.exists() {
                            let mut changed = false;
                            if let Some(ts) = engine.inner.active_timeshifts.lock().unwrap().get_mut(&sid) {
                                if ts.state == "starting" {
                                    ts.state = "playing".to_string();
                                    changed = true;
                                }
                            }
                            if changed {
                                engine.emit_event("streamx://stream-status", &serde_json::json!({ "stream_id": sid }));
                            }
                        }
                        // Enforce bounded storage cap by pruning oldest .ts segments if needed
                        if dir_size_safe(&dir_clone) > max_storage_bytes {
                            if let Ok(entries) = fs::read_dir(&dir_clone) {
                                let mut segs: Vec<(SystemTime, PathBuf)> = entries
                                    .flatten()
                                    .filter_map(|e| {
                                        let p = e.path();
                                        if p.extension().and_then(|s| s.to_str()) == Some("ts") {
                                            let mtime = e.metadata().ok()?.modified().ok()?;
                                            Some((mtime, p))
                                        } else {
                                            None
                                        }
                                    })
                                    .collect();
                                segs.sort_by_key(|(t, _)| *t);
                                for (_, old_path) in segs.into_iter().take(10) {
                                    let _ = fs::remove_file(old_path);
                                }
                            }
                        }
                    }
                }
            }
        });

        self.inner
            .db
            .add_log("info", &format!("Time-shift session started: {}", stream.name));
        Ok(initial_snap)
    }

    pub fn list_recordings(&self) -> Result<Vec<RecordingView>, String> {
        let rows = self.inner.db.list_recordings()?;
        let active = self.inner.active_recordings.lock().unwrap();
        Ok(rows
            .into_iter()
            .map(|r| {
                let exists = !r.path.is_empty() && Path::new(&r.path).exists();
                let file_size = if exists { file_size_safe(&r.path) } else { 0 };
                let progress = active.get(&r.id).map(Self::recording_snapshot);
                RecordingView {
                    id: r.id,
                    stream_id: r.stream_id,
                    stream_name: r.stream_name,
                    path: r.path,
                    format: r.format,
                    started_at: r.started_at,
                    ended_at: r.ended_at,
                    status: r.status,
                    error: r.error,
                    exists,
                    file_size,
                    progress,
                }
            })
            .collect())
    }

    pub fn delete_recording(&self, id: i64) -> Result<OkResponse, String> {
        let item = self
            .inner
            .db
            .get_recording(id)?
            .ok_or_else(|| "Recording not found.".to_string())?;
        if matches!(
            item.status.as_str(),
            "starting" | "recording" | "connecting" | "reconnecting" | "finalizing"
        ) {
            return Err("Stop the recording before deleting it.".to_string());
        }
        if !item.path.is_empty() && Path::new(&item.path).exists() {
            fs::remove_file(&item.path)
                .map_err(|e| format!("Could not delete recording file: {e}"))?;
        }
        self.inner.db.delete_recording_row(id)?;
        Ok(OkResponse { ok: true, state: None })
    }

    pub fn get_settings(&self) -> Result<Settings, String> {
        self.inner.db.get_settings()
    }

    pub fn save_settings(
        &self,
        patch: HashMap<String, serde_json::Value>,
    ) -> Result<Settings, String> {
        self.inner.db.save_settings(patch)
    }

    pub fn list_logs(&self) -> Result<Vec<crate::models::LogEntry>, String> {
        self.inner.db.list_logs()
    }

    pub fn shutdown_all(&self) {
        {
            let mut recs = self.inner.active_recordings.lock().unwrap();
            for rec in recs.values_mut() {
                rec.stopping = true;
                if let Some(tx) = rec.stop_tx.take() {
                    let _ = tx.send(());
                }
            }
        }
        let preview_ids: Vec<i64> = self
            .inner
            .active_previews
            .lock()
            .unwrap()
            .keys()
            .copied()
            .collect();
        for id in preview_ids {
            self.stop_preview(id);
        }

        let ts_ids: Vec<i64> = self
            .inner
            .active_timeshifts
            .lock()
            .unwrap()
            .keys()
            .copied()
            .collect();
        for id in ts_ids {
            self.stop_timeshift(id);
        }
    }

    fn spawn_background_tasks(&self) {
        // 1. Live telemetry & active recording progress emitter (every 2 seconds)
        let tel_engine = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            loop {
                interval.tick().await;
                let sys = tel_engine.get_system_info();
                tel_engine.emit_event("streamx://system", &sys);

                let snaps: Vec<RecordingSession> = {
                    let recs = tel_engine.inner.active_recordings.lock().unwrap();
                    recs.values().map(Self::recording_snapshot).collect()
                };
                for snap in snaps {
                    tel_engine.emit_event("streamx://recording", &snap);
                }
            }
        });

        // 2. Periodic availability monitor + auto-record loop
        let mon_engine = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut last_run = Instant::now() - Duration::from_secs(600);
            let mut interval = tokio::time::interval(Duration::from_secs(5));
            loop {
                interval.tick().await;
                let settings = match mon_engine.inner.db.get_settings() {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                let poll_secs = settings.monitor_seconds_u64();
                if last_run.elapsed() < Duration::from_secs(poll_secs) {
                    continue;
                }
                last_run = Instant::now();

                let streams = match mon_engine.inner.db.list_streams() {
                    Ok(list) => list,
                    Err(_) => continue,
                };

                for stream in streams {
                    if !stream.monitor {
                        continue;
                    }
                    let already_recording = {
                        let map = mon_engine.inner.stream_recording_map.lock().unwrap();
                        map.contains_key(&stream.id)
                    };
                    if already_recording {
                        continue;
                    }

                    match mon_engine.probe_url(&stream.url).await {
                        Ok(res) => {
                            let next = AvailabilityInfo {
                                state: "live".to_string(),
                                qualities: res.qualities,
                                error: None,
                            };
                            mon_engine
                                .inner
                                .monitor_status
                                .lock()
                                .unwrap()
                                .insert(stream.id, next.clone());
                            mon_engine.emit_event(
                                "streamx://stream-status",
                                &serde_json::json!({
                                    "stream_id": stream.id,
                                    "state": next.state,
                                    "qualities": next.qualities,
                                    "error": next.error
                                }),
                            );
                            if stream.auto_record {
                                let _ = mon_engine.start_recording(stream.id).await;
                            }
                        }
                        Err(err) => {
                            let short: String = err.chars().take(500).collect();
                            let next = AvailabilityInfo {
                                state: "offline".to_string(),
                                qualities: Vec::new(),
                                error: Some(short),
                            };
                            mon_engine
                                .inner
                                .monitor_status
                                .lock()
                                .unwrap()
                                .insert(stream.id, next.clone());
                            mon_engine.emit_event(
                                "streamx://stream-status",
                                &serde_json::json!({
                                    "stream_id": stream.id,
                                    "state": next.state,
                                    "qualities": next.qualities,
                                    "error": next.error
                                }),
                            );
                        }
                    }
                }
            }
        });
    }
}
