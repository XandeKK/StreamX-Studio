use crate::models::{LogEntry, RecordingRecord, Settings, StreamInput, StreamRecord};
use chrono::Utc;
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Database {
    conn: Arc<Mutex<Connection>>,
    db_path: PathBuf,
    default_recording_dir: PathBuf,
}

impl Database {
    pub fn open(db_path: PathBuf, default_recording_dir: PathBuf) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create data directory: {e}"))?;
        }
        fs::create_dir_all(&default_recording_dir)
            .map_err(|e| format!("Failed to create recordings directory: {e}"))?;

        let conn = Connection::open(&db_path)
            .map_err(|e| format!("Failed to open SQLite database: {e}"))?;

        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            PRAGMA foreign_keys = ON;

            CREATE TABLE IF NOT EXISTS streams (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                url TEXT NOT NULL UNIQUE,
                group_name TEXT NOT NULL DEFAULT 'General',
                quality TEXT NOT NULL DEFAULT 'best',
                container TEXT NOT NULL DEFAULT 'mkv',
                auto_record INTEGER NOT NULL DEFAULT 0,
                monitor INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS recordings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                stream_id INTEGER,
                stream_name TEXT NOT NULL,
                path TEXT NOT NULL,
                format TEXT NOT NULL,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                status TEXT NOT NULL,
                error TEXT
            );

            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                at TEXT NOT NULL,
                level TEXT NOT NULL,
                message TEXT NOT NULL
            );
            ",
        )
        .map_err(|e| format!("Failed to initialize database schema: {e}"))?;

        let db = Self {
            conn: Arc::new(Mutex::new(conn)),
            db_path,
            default_recording_dir,
        };
        db.seed_default_settings()?;
        db.recover_interrupted_recordings()?;
        Ok(db)
    }

    pub fn path_string(&self) -> String {
        self.db_path.to_string_lossy().to_string()
    }

    fn seed_default_settings(&self) -> Result<(), String> {
        let defaults = Settings::default_with_dir(self.default_recording_dir.clone());
        let pairs = [
            ("recording_dir", defaults.recording_dir),
            ("max_recordings", defaults.max_recordings),
            ("retry_seconds", defaults.retry_seconds),
            ("monitor_seconds", defaults.monitor_seconds),
            ("low_disk_gb", defaults.low_disk_gb),
            ("segment_minutes", defaults.segment_minutes),
            ("timeshift_buffer_minutes", defaults.timeshift_buffer_minutes),
            ("timeshift_max_storage_gb", defaults.timeshift_max_storage_gb),
            ("timeshift_min_free_gb", defaults.timeshift_min_free_gb),
            ("preview_transcode", defaults.preview_transcode),
        ];

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for (k, v) in pairs {
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
                params![k, v],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    fn recover_interrupted_recordings(&self) -> Result<(), String> {
        let recs = self.list_recordings()?;
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let now = Utc::now().to_rfc3339();
        for rec in recs {
            if matches!(
                rec.status.as_str(),
                "starting" | "connecting" | "recording" | "reconnecting" | "finalizing"
            ) {
                let exists = fs::metadata(&rec.path).map(|m| m.len() > 0).unwrap_or(false);
                let next_status = if exists { "interrupted" } else { "error" };
                let err_msg = if exists {
                    "Application closed unexpectedly; the partial media file was recovered."
                } else {
                    "Application closed before media data could be finalized."
                };
                let _ = conn.execute(
                    "UPDATE recordings SET status = ?1, ended_at = ?2, error = ?3 WHERE id = ?4",
                    params![next_status, now, err_msg, rec.id],
                );
            }
        }
        Ok(())
    }

    pub fn add_log(&self, level: &str, message: &str) {
        let truncated: String = message.chars().take(2000).collect();
        let at = Utc::now().format("%Y-%m-%dT%H:%M:%S%.3f").to_string();
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "INSERT INTO logs (at, level, message) VALUES (?1, ?2, ?3)",
                params![at, level, truncated],
            );
            let _ = conn.execute(
                "DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 500)",
                [],
            );
        }
    }

    pub fn list_logs(&self) -> Result<Vec<LogEntry>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT id, at, level, message FROM logs ORDER BY id DESC LIMIT 500")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(LogEntry {
                    id: row.get(0)?,
                    at: row.get(1)?,
                    level: row.get(2)?,
                    message: row.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn get_settings(&self) -> Result<Settings, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT key, value FROM settings")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows {
            let (k, v) = row.map_err(|e| e.to_string())?;
            map.insert(k, v);
        }
        let defaults = Settings::default_with_dir(self.default_recording_dir.clone());
        Ok(Settings {
            recording_dir: map.remove("recording_dir").unwrap_or(defaults.recording_dir),
            max_recordings: map.remove("max_recordings").unwrap_or(defaults.max_recordings),
            retry_seconds: map.remove("retry_seconds").unwrap_or(defaults.retry_seconds),
            monitor_seconds: map.remove("monitor_seconds").unwrap_or(defaults.monitor_seconds),
            low_disk_gb: map.remove("low_disk_gb").unwrap_or(defaults.low_disk_gb),
            segment_minutes: map.remove("segment_minutes").unwrap_or(defaults.segment_minutes),
            timeshift_buffer_minutes: map
                .remove("timeshift_buffer_minutes")
                .unwrap_or(defaults.timeshift_buffer_minutes),
            timeshift_max_storage_gb: map
                .remove("timeshift_max_storage_gb")
                .unwrap_or(defaults.timeshift_max_storage_gb),
            timeshift_min_free_gb: map
                .remove("timeshift_min_free_gb")
                .unwrap_or(defaults.timeshift_min_free_gb),
            preview_transcode: map
                .remove("preview_transcode")
                .unwrap_or(defaults.preview_transcode),
        })
    }

    pub fn save_settings(&self, patch: HashMap<String, serde_json::Value>) -> Result<Settings, String> {
        let allowed = [
            "recording_dir",
            "max_recordings",
            "retry_seconds",
            "monitor_seconds",
            "low_disk_gb",
            "segment_minutes",
            "timeshift_buffer_minutes",
            "timeshift_max_storage_gb",
            "timeshift_min_free_gb",
            "preview_transcode",
        ];

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        for key in allowed {
            if let Some(val) = patch.get(key) {
                if val.is_null() {
                    continue;
                }
                let raw = match val {
                    serde_json::Value::String(s) => s.clone(),
                    serde_json::Value::Bool(b) => b.to_string(),
                    serde_json::Value::Number(n) => n.to_string(),
                    _ => continue,
                };
                let final_val = if key == "recording_dir" {
                    let dir = Path::new(raw.trim());
                    fs::create_dir_all(dir)
                        .map_err(|e| format!("Recording directory cannot be created: {e}"))?;
                    dir.canonicalize()
                        .unwrap_or_else(|_| dir.to_path_buf())
                        .to_string_lossy()
                        .to_string()
                } else {
                    raw
                };
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, final_val],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        drop(conn);
        self.add_log("info", "Settings updated");
        self.get_settings()
    }

    pub fn list_streams(&self) -> Result<Vec<StreamRecord>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, url, group_name, quality, container, auto_record, monitor, created_at
                 FROM streams ORDER BY id DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(StreamRecord {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    url: row.get(2)?,
                    group_name: row.get(3)?,
                    quality: row.get(4)?,
                    container: row.get(5)?,
                    auto_record: row.get::<_, i64>(6)? != 0,
                    monitor: row.get::<_, i64>(7)? != 0,
                    created_at: row.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn get_stream(&self, id: i64) -> Result<Option<StreamRecord>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, url, group_name, quality, container, auto_record, monitor, created_at
                 FROM streams WHERE id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![id]).map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            Ok(Some(StreamRecord {
                id: row.get(0).map_err(|e| e.to_string())?,
                name: row.get(1).map_err(|e| e.to_string())?,
                url: row.get(2).map_err(|e| e.to_string())?,
                group_name: row.get(3).map_err(|e| e.to_string())?,
                quality: row.get(4).map_err(|e| e.to_string())?,
                container: row.get(5).map_err(|e| e.to_string())?,
                auto_record: row.get::<_, i64>(6).map_err(|e| e.to_string())? != 0,
                monitor: row.get::<_, i64>(7).map_err(|e| e.to_string())? != 0,
                created_at: row.get(8).map_err(|e| e.to_string())?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn create_stream(&self, input: StreamInput) -> Result<StreamRecord, String> {
        let name = input.name.trim().to_string();
        let url = input.url.trim().to_string();
        let group_name = if input.group_name.trim().is_empty() {
            "General".to_string()
        } else {
            input.group_name.trim().to_string()
        };
        let quality = if input.quality.trim().is_empty() {
            "best".to_string()
        } else {
            input.quality.trim().to_string()
        };
        let container = input.container.trim().to_lowercase();

        if name.is_empty() {
            return Err("Enter a stream name.".to_string());
        }
        if !matches!(container.as_str(), "mkv" | "mp4" | "ts") {
            return Err("Choose MKV, MP4, or TS format.".to_string());
        }
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("Stream URLs must use HTTP or HTTPS.".to_string());
        }

        let created_at = Utc::now().to_rfc3339();
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let exists: i64 = conn
            .query_row("SELECT COUNT(1) FROM streams WHERE url = ?1", params![&url], |r| r.get(0))
            .unwrap_or(0);
        if exists > 0 {
            return Err("That URL is already configured.".to_string());
        }

        conn.execute(
            "INSERT INTO streams (name, url, group_name, quality, container, auto_record, monitor, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                &name,
                &url,
                &group_name,
                &quality,
                &container,
                if input.auto_record { 1 } else { 0 },
                if input.monitor { 1 } else { 0 },
                &created_at
            ],
        )
        .map_err(|e| e.to_string())?;
        let id = conn.last_insert_rowid();
        drop(conn);

        self.add_log("info", &format!("Added stream {name}"));
        Ok(StreamRecord {
            id,
            name,
            url,
            group_name,
            quality,
            container,
            auto_record: input.auto_record,
            monitor: input.monitor,
            created_at,
        })
    }

    pub fn update_stream(&self, id: i64, input: StreamInput) -> Result<StreamRecord, String> {
        let existing = self
            .get_stream(id)?
            .ok_or_else(|| "Stream not found.".to_string())?;

        let name = if input.name.trim().is_empty() {
            existing.name.clone()
        } else {
            input.name.trim().to_string()
        };
        let url = if input.url.trim().is_empty() {
            existing.url.clone()
        } else {
            input.url.trim().to_string()
        };
        let group_name = if input.group_name.trim().is_empty() {
            "General".to_string()
        } else {
            input.group_name.trim().to_string()
        };
        let quality = if input.quality.trim().is_empty() {
            "best".to_string()
        } else {
            input.quality.trim().to_string()
        };
        let container = input.container.trim().to_lowercase();

        if !matches!(container.as_str(), "mkv" | "mp4" | "ts") {
            return Err("Choose MKV, MP4, or TS format.".to_string());
        }
        if !url.starts_with("http://") && !url.starts_with("https://") {
            return Err("Stream URLs must use HTTP or HTTPS.".to_string());
        }

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let dup: i64 = conn
            .query_row(
                "SELECT COUNT(1) FROM streams WHERE id != ?1 AND url = ?2",
                params![id, &url],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if dup > 0 {
            return Err("Another stream already uses that URL.".to_string());
        }

        conn.execute(
            "UPDATE streams
             SET name = ?1, url = ?2, group_name = ?3, quality = ?4, container = ?5, auto_record = ?6, monitor = ?7
             WHERE id = ?8",
            params![
                &name,
                &url,
                &group_name,
                &quality,
                &container,
                if input.auto_record { 1 } else { 0 },
                if input.monitor { 1 } else { 0 },
                id
            ],
        )
        .map_err(|e| e.to_string())?;

        Ok(StreamRecord {
            id,
            name,
            url,
            group_name,
            quality,
            container,
            auto_record: input.auto_record,
            monitor: input.monitor,
            created_at: existing.created_at,
        })
    }

    pub fn delete_stream(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM streams WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn insert_recording(
        &self,
        stream_id: i64,
        stream_name: &str,
        path: &str,
        format: &str,
        started_at: &str,
    ) -> Result<RecordingRecord, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO recordings (stream_id, stream_name, path, format, started_at, ended_at, status, error)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, 'starting', NULL)",
            params![stream_id, stream_name, path, format, started_at],
        )
        .map_err(|e| e.to_string())?;
        let id = conn.last_insert_rowid();
        Ok(RecordingRecord {
            id,
            stream_id: Some(stream_id),
            stream_name: stream_name.to_string(),
            path: path.to_string(),
            format: format.to_string(),
            started_at: started_at.to_string(),
            ended_at: None,
            status: "starting".to_string(),
            error: None,
        })
    }

    pub fn update_recording_status(
        &self,
        id: i64,
        status: &str,
        ended_at: Option<&str>,
        error: Option<&str>,
    ) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "UPDATE recordings SET status = ?1, ended_at = COALESCE(?2, ended_at), error = ?3 WHERE id = ?4",
                params![status, ended_at, error, id],
            );
        }
    }

    pub fn update_recording_path(&self, id: i64, path: &str) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "UPDATE recordings SET path = ?1 WHERE id = ?2",
                params![path, id],
            );
        }
    }

    pub fn insert_completed_recording(
        &self,
        stream_id: i64,
        stream_name: &str,
        path: &str,
        format: &str,
        started_at: &str,
        ended_at: &str,
    ) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute(
                "INSERT INTO recordings (stream_id, stream_name, path, format, started_at, ended_at, status, error)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'completed', NULL)",
                params![stream_id, stream_name, path, format, started_at, ended_at],
            );
        }
    }

    pub fn list_recordings(&self) -> Result<Vec<RecordingRecord>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, stream_id, stream_name, path, format, started_at, ended_at, status, error
                 FROM recordings ORDER BY started_at DESC, id DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok(RecordingRecord {
                    id: row.get(0)?,
                    stream_id: row.get(1)?,
                    stream_name: row.get(2)?,
                    path: row.get(3)?,
                    format: row.get(4)?,
                    started_at: row.get(5)?,
                    ended_at: row.get(6)?,
                    status: row.get(7)?,
                    error: row.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(|e| e.to_string())?);
        }
        Ok(out)
    }

    pub fn get_recording(&self, id: i64) -> Result<Option<RecordingRecord>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT id, stream_id, stream_name, path, format, started_at, ended_at, status, error
                 FROM recordings WHERE id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![id]).map_err(|e| e.to_string())?;
        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            Ok(Some(RecordingRecord {
                id: row.get(0).map_err(|e| e.to_string())?,
                stream_id: row.get(1).map_err(|e| e.to_string())?,
                stream_name: row.get(2).map_err(|e| e.to_string())?,
                path: row.get(3).map_err(|e| e.to_string())?,
                format: row.get(4).map_err(|e| e.to_string())?,
                started_at: row.get(5).map_err(|e| e.to_string())?,
                ended_at: row.get(6).map_err(|e| e.to_string())?,
                status: row.get(7).map_err(|e| e.to_string())?,
                error: row.get(8).map_err(|e| e.to_string())?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn delete_recording_row(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM recordings WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}
