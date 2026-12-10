use reqwest::header;
use reqwest::Client;
use std::collections::{HashSet, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use url::Url;

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

#[derive(Debug, Clone)]
struct ParsedMediaPlaylist {
    target_duration: f64,
    media_sequence: u64,
    init_map_url: Option<String>,
    segments: Vec<(f64, String)>,
    ended: bool,
}

fn resolve_uri(base_url: &str, raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        return trimmed.to_string();
    }
    Url::parse(base_url)
        .ok()
        .and_then(|b| b.join(trimmed).ok())
        .map(|u| u.to_string())
        .unwrap_or_else(|| trimmed.to_string())
}

fn extract_attr(line: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=");
    let idx = line.find(&needle)?;
    let rest = &line[idx + needle.len()..];
    if let Some(stripped) = rest.strip_prefix('"') {
        let end = stripped.find('"')?;
        Some(stripped[..end].to_string())
    } else {
        let end = rest.find(',').unwrap_or(rest.len());
        Some(rest[..end].trim().to_string())
    }
}

pub fn rewrite_passthrough_playlist(raw_text: &str, base_url: &str) -> String {
    let mut out = Vec::new();
    for line in raw_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.starts_with("#EXT-X-PART:")
            || trimmed.starts_with("#EXT-X-PRELOAD-HINT:")
            || trimmed.starts_with("#EXT-X-PART-INF:")
            || trimmed.starts_with("#EXT-X-RENDITION-REPORT:")
        {
            continue;
        }
        if trimmed.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = extract_attr(trimmed, "URI") {
                let abs = resolve_uri(base_url, &uri);
                out.push(format!("#EXT-X-MAP:URI=\"{abs}\""));
                continue;
            }
        }
        if trimmed.starts_with('#') {
            out.push(trimmed.to_string());
        } else {
            out.push(resolve_uri(base_url, trimmed));
        }
    }
    out.join("\n")
}

async fn fetch_text(http: &Client, url: &str) -> Result<String, String> {
    let res = http
        .get(url)
        .header(header::USER_AGENT, UA)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Playlist request failed: {e}"))?;
    let status = res.status();
    if !status.is_success() {
        return Err(format!("Playlist HTTP {}", status.as_u16()));
    }
    res.text()
        .await
        .map_err(|e| format!("Could not read playlist text: {e}"))
}

async fn fetch_bytes(http: &Client, url: &str) -> Result<Vec<u8>, String> {
    let res = http
        .get(url)
        .header(header::USER_AGENT, UA)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("Segment fetch failed: {e}"))?;
    let status = res.status();
    if !status.is_success() {
        return Err(format!("Segment HTTP {}", status.as_u16()));
    }
    res.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("Could not read segment bytes: {e}"))
}

fn pick_best_master_variant(text: &str, base_url: &str) -> Option<String> {
    let lines: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let mut best: Option<(u64, String)> = None;
    for i in 0..lines.len() {
        if lines[i].starts_with("#EXT-X-STREAM-INF:") {
            let bw = extract_attr(lines[i], "BANDWIDTH")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            if let Some(next) = lines.get(i + 1) {
                if !next.starts_with('#') {
                    let resolved = resolve_uri(base_url, next);
                    if best.as_ref().map(|(b, _)| bw >= *b).unwrap_or(true) {
                        best = Some((bw, resolved));
                    }
                }
            }
        }
    }
    best.map(|(_, u)| u)
}

fn parse_media_playlist(text: &str, base_url: &str) -> ParsedMediaPlaylist {
    let mut target_duration = 2.0f64;
    let mut media_sequence = 0u64;
    let mut init_map_url: Option<String> = None;
    let mut segments: Vec<(f64, String)> = Vec::new();
    let mut pending_dur: Option<f64> = None;
    let mut ended = false;

    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(val) = line.strip_prefix("#EXT-X-TARGETDURATION:") {
            if let Ok(d) = val.trim().parse::<f64>() {
                target_duration = d.max(1.0);
            }
        } else if let Some(val) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            if let Ok(seq) = val.trim().parse::<u64>() {
                media_sequence = seq;
            }
        } else if line.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = extract_attr(line, "URI") {
                init_map_url = Some(resolve_uri(base_url, &uri));
            }
        } else if let Some(val) = line.strip_prefix("#EXTINF:") {
            let num = val.split(',').next().unwrap_or("2.0").trim();
            pending_dur = Some(num.parse::<f64>().unwrap_or(2.0).max(0.2));
        } else if line == "#EXT-X-ENDLIST" {
            ended = true;
        } else if !line.starts_with('#') {
            let abs = resolve_uri(base_url, line);
            let dur = pending_dur.take().unwrap_or(target_duration);
            segments.push((dur, abs));
        }
    }

    ParsedMediaPlaylist {
        target_duration,
        media_sequence,
        init_map_url,
        segments,
        ended,
    }
}

pub async fn probe_hls_is_fmp4(http: &Client, playlist_url: &str) -> bool {
    let Ok(text) = fetch_text(http, playlist_url).await else {
        return false;
    };
    if text.contains("#EXT-X-MAP:") {
        return true;
    }
    if let Some(variant) = pick_best_master_variant(&text, playlist_url) {
        if let Ok(vtext) = fetch_text(http, &variant).await {
            return vtext.contains("#EXT-X-MAP:") || vtext.contains(".m4s") || vtext.contains(".mp4");
        }
    }
    text.contains(".m4s") || text.contains(".mp4")
}

/// Pure-Rust HLS recorder (works natively on Android & desktops without FFmpeg).
/// Appends init segment (`#EXT-X-MAP`) + media segments directly to disk.
pub async fn run_native_hls_recording<F>(
    http: Client,
    initial_playlist_url: String,
    output_path: PathBuf,
    mut stop_rx: &mut oneshot::Receiver<()>,
    mut on_bytes_written: F,
) -> Result<(), String>
where
    F: FnMut(u64),
{
    let mut active_url = initial_playlist_url;
    let first_text = fetch_text(&http, &active_url).await?;
    if !first_text.contains("#EXTM3U") {
        return Err("Source is not an HLS (.m3u8) playlist; install FFmpeg for non-HLS sources.".to_string());
    }
    if let Some(variant) = pick_best_master_variant(&first_text, &active_url) {
        active_url = variant;
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&output_path)
        .map_err(|e| format!("Could not open output file: {e}"))?;

    let mut wrote_init = false;
    let mut seen: HashSet<String> = HashSet::new();
    let mut seen_order: VecDeque<String> = VecDeque::new();
    let mut total_written: u64 = fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);
    let mut consecutive_errors = 0u32;

    loop {
        if stop_rx.try_recv().is_ok() {
            let _ = file.flush();
            return Ok(());
        }

        let text = match fetch_text(&http, &active_url).await {
            Ok(t) => {
                consecutive_errors = 0;
                t
            }
            Err(err) => {
                consecutive_errors += 1;
                if consecutive_errors >= 5 {
                    let _ = file.flush();
                    return Err(err);
                }
                tokio::select! {
                    _ = &mut stop_rx => {
                        let _ = file.flush();
                        return Ok(());
                    }
                    _ = tokio::time::sleep(Duration::from_millis(1200)) => continue,
                }
            }
        };

        let parsed = parse_media_playlist(&text, &active_url);

        if !wrote_init {
            if let Some(ref map_url) = parsed.init_map_url {
                if let Ok(init_bytes) = fetch_bytes(&http, map_url).await {
                    if !init_bytes.is_empty() {
                        file.write_all(&init_bytes)
                            .map_err(|e| format!("Write init segment failed: {e}"))?;
                        let _ = file.flush();
                        total_written = total_written.saturating_add(init_bytes.len() as u64);
                        wrote_init = true;
                        on_bytes_written(total_written);
                    }
                }
            } else {
                wrote_init = true;
            }
        }

        let mut downloaded_any = false;
        for (_, seg_url) in &parsed.segments {
            if stop_rx.try_recv().is_ok() {
                let _ = file.flush();
                return Ok(());
            }
            if seen.contains(seg_url) {
                continue;
            }

            match fetch_bytes(&http, seg_url).await {
                Ok(bytes) if !bytes.is_empty() => {
                    file.write_all(&bytes)
                        .map_err(|e| format!("Write segment failed: {e}"))?;
                    let _ = file.flush();
                    total_written = total_written.saturating_add(bytes.len() as u64);
                    downloaded_any = true;
                    on_bytes_written(total_written);

                    seen.insert(seg_url.clone());
                    seen_order.push_back(seg_url.clone());
                    while seen_order.len() > 240 {
                        if let Some(old) = seen_order.pop_front() {
                            seen.remove(&old);
                        }
                    }
                }
                _ => {}
            }
        }

        if parsed.ended {
            let _ = file.flush();
            return Ok(());
        }

        let wait_ms = if downloaded_any {
            ((parsed.target_duration * 0.45) * 1000.0).clamp(500.0, 2200.0) as u64
        } else {
            ((parsed.target_duration * 0.6) * 1000.0).clamp(700.0, 2500.0) as u64
        };

        tokio::select! {
            _ = &mut stop_rx => {
                let _ = file.flush();
                return Ok(());
            }
            _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
        }
    }
}

#[derive(Clone)]
struct LocalSegment {
    seq: u64,
    duration: f64,
    filename: String,
    bytes: u64,
}

fn write_local_playlist(
    dir: &Path,
    init_filename: Option<&str>,
    target_duration: f64,
    segments: &VecDeque<LocalSegment>,
) -> Result<(), String> {
    let Some(first) = segments.front() else {
        return Ok(());
    };
    let mut lines = Vec::with_capacity(segments.len() + 8);
    lines.push("#EXTM3U".to_string());
    lines.push(if init_filename.is_some() {
        "#EXT-X-VERSION:7".to_string()
    } else {
        "#EXT-X-VERSION:3".to_string()
    });
    lines.push(format!(
        "#EXT-X-TARGETDURATION:{}",
        target_duration.ceil().max(1.0) as u64
    ));
    lines.push(format!("#EXT-X-MEDIA-SEQUENCE:{}", first.seq));
    if let Some(init_name) = init_filename {
        lines.push(format!("#EXT-X-MAP:URI=\"{init_name}\""));
    }
    for seg in segments {
        lines.push(format!("#EXTINF:{:.3},", seg.duration));
        lines.push(seg.filename.clone());
    }
    let tmp_path = dir.join("index.m3u8.tmp");
    let final_path = dir.join("index.m3u8");
    fs::write(&tmp_path, lines.join("\n"))
        .map_err(|e| format!("Could not write time-shift playlist: {e}"))?;
    fs::rename(&tmp_path, &final_path)
        .map_err(|e| format!("Could not update time-shift playlist: {e}"))?;
    Ok(())
}

/// Pure-Rust bounded HLS time-shift ring buffer (no FFmpeg required).
pub async fn run_native_hls_timeshift<F>(
    http: Client,
    initial_playlist_url: String,
    dir: PathBuf,
    max_buffer_seconds: f64,
    max_storage_bytes: u64,
    mut stop_rx: oneshot::Receiver<()>,
    mut on_ready: F,
) -> Result<(), String>
where
    F: FnMut(),
{
    let mut active_url = initial_playlist_url;
    let first_text = fetch_text(&http, &active_url).await?;
    if !first_text.contains("#EXTM3U") {
        return Err("Time-shift without FFmpeg requires an HLS (.m3u8) stream.".to_string());
    }
    if let Some(variant) = pick_best_master_variant(&first_text, &active_url) {
        active_url = variant;
    }

    let mut init_filename: Option<String> = None;
    let mut seen: HashSet<String> = HashSet::new();
    let mut seen_order: VecDeque<String> = VecDeque::new();
    let mut ring: VecDeque<LocalSegment> = VecDeque::new();
    let mut next_seq: u64 = 0;
    let mut total_bytes: u64 = 0;
    let mut total_duration: f64 = 0.0;
    let mut notified_ready = false;
    let mut consecutive_errors = 0u32;
    let _started = Instant::now();

    loop {
        if stop_rx.try_recv().is_ok() {
            return Ok(());
        }

        let text = match fetch_text(&http, &active_url).await {
            Ok(t) => {
                consecutive_errors = 0;
                t
            }
            Err(err) => {
                consecutive_errors += 1;
                if consecutive_errors >= 6 {
                    return Err(err);
                }
                tokio::select! {
                    _ = &mut stop_rx => return Ok(()),
                    _ = tokio::time::sleep(Duration::from_millis(1200)) => continue,
                }
            }
        };

        let parsed = parse_media_playlist(&text, &active_url);
        let is_fmp4 = parsed.init_map_url.is_some();

        if init_filename.is_none() {
            if let Some(ref map_url) = parsed.init_map_url {
                if let Ok(bytes) = fetch_bytes(&http, map_url).await {
                    if !bytes.is_empty() {
                        let init_name = "init.mp4".to_string();
                        if fs::write(dir.join(&init_name), &bytes).is_ok() {
                            init_filename = Some(init_name);
                        }
                    }
                }
            }
        }

        let mut added_any = false;
        for (dur, seg_url) in &parsed.segments {
            if stop_rx.try_recv().is_ok() {
                return Ok(());
            }
            if seen.contains(seg_url) {
                continue;
            }
            if let Ok(bytes) = fetch_bytes(&http, seg_url).await {
                if bytes.is_empty() {
                    continue;
                }
                let ext = if is_fmp4 { "m4s" } else { "ts" };
                let filename = format!("seg_{next_seq:06}.{ext}");
                let seg_path = dir.join(&filename);
                if let Ok(mut f) = File::create(&seg_path) {
                    if f.write_all(&bytes).is_ok() {
                        let sz = bytes.len() as u64;
                        ring.push_back(LocalSegment {
                            seq: next_seq,
                            duration: *dur,
                            filename,
                            bytes: sz,
                        });
                        next_seq += 1;
                        total_bytes = total_bytes.saturating_add(sz);
                        total_duration += *dur;
                        added_any = true;

                        seen.insert(seg_url.clone());
                        seen_order.push_back(seg_url.clone());
                        while seen_order.len() > 300 {
                            if let Some(old) = seen_order.pop_front() {
                                seen.remove(&old);
                            }
                        }

                        // Enforce bounded duration & storage limits
                        while ring.len() > 6
                            && (total_duration > max_buffer_seconds
                                || total_bytes > max_storage_bytes)
                        {
                            if let Some(oldest) = ring.pop_front() {
                                total_bytes = total_bytes.saturating_sub(oldest.bytes);
                                total_duration = (total_duration - oldest.duration).max(0.0);
                                let _ = fs::remove_file(dir.join(&oldest.filename));
                            }
                        }
                    }
                }
            }
        }

        if added_any && !ring.is_empty() {
            let _ = write_local_playlist(
                &dir,
                init_filename.as_deref(),
                parsed.target_duration,
                &ring,
            );
            if !notified_ready && ring.len() >= 2 {
                notified_ready = true;
                on_ready();
            }
        }

        if parsed.ended {
            return Ok(());
        }

        let wait_ms = ((parsed.target_duration * 0.45) * 1000.0).clamp(500.0, 2000.0) as u64;
        tokio::select! {
            _ = &mut stop_rx => return Ok(()),
            _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
        }
    }
}
