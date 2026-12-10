use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamRecord {
    pub id: i64,
    pub name: String,
    pub url: String,
    pub group_name: String,
    pub quality: String,
    pub container: String,
    pub auto_record: bool,
    pub monitor: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StreamInput {
    pub name: String,
    pub url: String,
    #[serde(default = "default_group")]
    pub group_name: String,
    #[serde(default = "default_quality")]
    pub quality: String,
    #[serde(default = "default_container")]
    pub container: String,
    #[serde(default)]
    pub auto_record: bool,
    #[serde(default = "default_true")]
    pub monitor: bool,
}

fn default_group() -> String {
    "General".to_string()
}

fn default_quality() -> String {
    "best".to_string()
}

fn default_container() -> String {
    "mkv".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AvailabilityInfo {
    pub state: String,
    pub qualities: Vec<String>,
    pub error: Option<String>,
}

impl Default for AvailabilityInfo {
    fn default() -> Self {
        Self {
            state: "unknown".to_string(),
            qualities: Vec::new(),
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewInfo {
    pub state: String,
    pub url: String,
    pub error: Option<String>,
    pub started_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlaybackSession {
    pub session_id: String,
    pub stream_id: i64,
    pub state: String,
    pub error: Option<String>,
    pub url: String,
    pub started_at: f64,
    pub buffer_minutes: u64,
    pub buffer_seconds: f64,
    pub storage_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingSession {
    pub recording_id: i64,
    pub stream_id: i64,
    pub state: String,
    pub duration: f64,
    pub file_size: u64,
    pub path: String,
    pub error: Option<String>,
    pub retry_count: u32,
    pub name: String,
    pub url: String,
    pub resolution: Option<String>,
    pub bitrate: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamView {
    pub id: i64,
    pub name: String,
    pub url: String,
    pub group_name: String,
    pub quality: String,
    pub container: String,
    pub auto_record: bool,
    pub monitor: bool,
    pub created_at: String,
    pub session: Option<RecordingSession>,
    pub availability: AvailabilityInfo,
    pub preview: Option<PreviewInfo>,
    pub timeshift: Option<PlaybackSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingRecord {
    pub id: i64,
    pub stream_id: Option<i64>,
    pub stream_name: String,
    pub path: String,
    pub format: String,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingView {
    pub id: i64,
    pub stream_id: Option<i64>,
    pub stream_name: String,
    pub path: String,
    pub format: String,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub status: String,
    pub error: Option<String>,
    pub exists: bool,
    pub file_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<RecordingSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub recording_dir: String,
    pub max_recordings: String,
    pub retry_seconds: String,
    pub monitor_seconds: String,
    pub low_disk_gb: String,
    pub segment_minutes: String,
    pub timeshift_buffer_minutes: String,
    pub timeshift_max_storage_gb: String,
    pub timeshift_min_free_gb: String,
    pub preview_transcode: String,
}

impl Settings {
    pub fn default_with_dir(recording_dir: PathBuf) -> Self {
        Self {
            recording_dir: recording_dir.to_string_lossy().to_string(),
            max_recordings: "4".to_string(),
            retry_seconds: "10".to_string(),
            monitor_seconds: "30".to_string(),
            low_disk_gb: "5".to_string(),
            segment_minutes: "0".to_string(),
            timeshift_buffer_minutes: "60".to_string(),
            timeshift_max_storage_gb: "4".to_string(),
            timeshift_min_free_gb: "5".to_string(),
            preview_transcode: "true".to_string(),
        }
    }

    pub fn max_recordings_usize(&self) -> usize {
        self.max_recordings.parse::<usize>().unwrap_or(4).max(1)
    }

    pub fn retry_seconds_u64(&self) -> u64 {
        self.retry_seconds.parse::<u64>().unwrap_or(10).clamp(3, 300)
    }

    pub fn monitor_seconds_u64(&self) -> u64 {
        self.monitor_seconds.parse::<u64>().unwrap_or(30).clamp(10, 600)
    }

    pub fn low_disk_gb_f64(&self) -> f64 {
        self.low_disk_gb.parse::<f64>().unwrap_or(5.0).max(1.0)
    }

    pub fn segment_minutes_u64(&self) -> u64 {
        self.segment_minutes.parse::<u64>().unwrap_or(0)
    }

    pub fn timeshift_buffer_minutes_u64(&self) -> u64 {
        self.timeshift_buffer_minutes
            .parse::<u64>()
            .unwrap_or(60)
            .clamp(5, 360)
    }

    pub fn timeshift_max_storage_bytes(&self) -> u64 {
        let gb = self
            .timeshift_max_storage_gb
            .parse::<f64>()
            .unwrap_or(4.0)
            .max(0.5);
        (gb * 1024.0 * 1024.0 * 1024.0) as u64
    }

    pub fn timeshift_min_free_bytes(&self) -> u64 {
        let gb = self
            .timeshift_min_free_gb
            .parse::<f64>()
            .unwrap_or(5.0)
            .max(1.0);
        (gb * 1024.0 * 1024.0 * 1024.0) as u64
    }

    pub fn preview_transcode_enabled(&self) -> bool {
        self.preview_transcode.trim().to_lowercase() != "false"
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiskInfo {
    pub free: u64,
    pub total: u64,
    pub low: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemInfo {
    pub cpu: f64,
    pub ram: f64,
    pub network_bps: u64,
    pub disk: DiskInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolverStatus {
    pub installed: bool,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthInfo {
    pub ok: bool,
    pub streamlink: ResolverStatus,
    pub ffmpeg: bool,
    pub ffprobe: bool,
    pub gstreamer_ready: bool,
    pub gstreamer_missing: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiagnosticsInfo {
    pub runtime: String,
    pub streamlink: ResolverStatus,
    pub ffmpeg: Option<String>,
    pub ffprobe: Option<String>,
    pub gstreamer_ready: bool,
    pub gstreamer_missing: Option<String>,
    pub database: String,
    pub recording_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeResult {
    pub ok: bool,
    pub qualities: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bitrate: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntry {
    pub id: i64,
    pub at: String,
    pub level: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OkResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}
