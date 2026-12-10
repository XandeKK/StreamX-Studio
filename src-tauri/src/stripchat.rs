use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use once_cell::sync::Lazy;
use rand::Rng;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue, REFERER, USER_AGENT};
use reqwest::Client;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::Duration;
use url::Url;

const DEFAULT_PKEY: &str = "Zokee2OhPh9kugh4";
const FALLBACK_PKEY_V2: &str = "Fq6m2TO2ZeBkRPm9";

static KEY_MAP: Lazy<HashMap<&'static str, &'static str>> = Lazy::new(|| {
    HashMap::from([
        ("Zokee2OhPh9kugh4", "Quean4cai9boJa5a"),
        ("Zeechoej4aleeshi", "ubahjae7goPoodi6"),
        ("Ook7quaiNgiyuhai", "EQueeGh2kaewa3ch"),
        ("Fq6m2TO2ZeBkRPm9", "xb6di1NF9EFXHUwb"),
        ("GrRncsoByZmsiT6L", "NigHYyOD9l4rvAEb"),
        ("1Dzcc6OjP73LKbtI", "Y64UVwX5RrIWnOLp"),
        ("N2oLovTIXb0o28Uj", "ABE7Sj8jh3oPM2ae"),
        ("NTK9aqcLmNFMWrpQ", "tOcYOap4Ty1l9Jzb"),
        ("7uUnbD0jMCB9GH32", "lzCQ6QBTnLpB0zMF"),
        ("Ohi7eTRBpkAuML0l", "kExe29N2sLFrHGqu"),
        ("OLzu7QlySkG2fVRn", "CsovScFH9VirSJ4Z"),
    ])
});

static ROOM_REGEX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^https?://(?:[\w-]+\.)?(?:stripchat\.com|stripol\.com|xlivesex\.com|stripchats\.io)/([^/?#]+)")
        .unwrap()
});

static DIRECT_CDN_REGEX: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^https?://[^?]*\.doppiocdn\.(?:com|org|live|net|media)/.*\.m3u8").unwrap()
});

static PSCH_V1_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"#EXT-X-MOUFLON:PSCH:(?:v1|v2):([^\s,]+)").unwrap());
static PSCH_V2_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"#EXT-X-MOUFLON:PSCH:v2:([^\s,]+)").unwrap());
static URL_PKEY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"([?&]pkey=)([^&]+)").unwrap());
static MOUFLON_TOKEN_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"_([A-Za-z0-9+/=]{10,})").unwrap());
static MAP_URI_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"URI="([^"]+)""#).unwrap());
static RES_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)RESOLUTION=(\d+x(\d+))").unwrap());
static BW_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)BANDWIDTH=(\d+)").unwrap());
static NAME_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r#"(?i)NAME="([^"]+)""#).unwrap());

const BASE_URLS: &[&str] = &[
    "https://zh.xlivesex.com",
    "https://zh.stripchats.io",
    "https://zh.stripol.com",
    "https://zh.stripchat.com",
    "https://stripchat.com",
];

const CDN_HOSTS: &[&str] = &[
    "https://edge-hls.doppiocdn.com",
    "https://edge-hls.doppiocdn.org",
    "https://edge-hls.doppiocdn.net",
    "https://edge-hls.doppiocdn.live",
];

#[derive(Debug, Clone)]
pub struct StripchatVariant {
    pub name: String,
    pub url: String,
    pub mode: String, // "v1" or "v2"
    pub resolution: Option<String>,
    pub bandwidth: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct StripchatResolveResult {
    pub qualities: Vec<String>,
    pub variants: HashMap<String, StripchatVariant>,
}

pub fn is_stripchat_url(url: &str) -> bool {
    let trimmed = url.trim();
    ROOM_REGEX.is_match(trimmed) || DIRECT_CDN_REGEX.is_match(trimmed)
}

fn pad_base64(input: &str) -> String {
    let trimmed = input.trim();
    let rem = trimmed.len() % 4;
    if rem == 0 {
        trimmed.to_string()
    } else {
        format!("{trimmed}{}", "=".repeat(4 - rem))
    }
}

fn xor_sha256(data: &[u8], key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(key.as_bytes());
    let key_hash = hasher.finalize();
    let out: Vec<u8> = data
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ key_hash[i % 32])
        .collect();
    String::from_utf8_lossy(&out).to_string()
}

pub fn decode_mouflon_v1(enc: &str, key: &str) -> String {
    match STANDARD.decode(pad_base64(enc)) {
        Ok(data) => xor_sha256(&data, key),
        Err(_) => enc.to_string(),
    }
}

pub fn decode_mouflon_v2(encrypted: &str, key_v2: &str) -> String {
    let reversed: String = encrypted.chars().rev().collect();
    match STANDARD.decode(pad_base64(&reversed)) {
        Ok(data) => xor_sha256(&data, key_v2),
        Err(_) => encrypted.to_string(),
    }
}

fn get_pkey_v1(text: &str) -> &'static str {
    if let Some(cap) = PSCH_V1_RE.captures(text) {
        if let Some(m) = cap.get(1) {
            if let Some((&k, _)) = KEY_MAP.get_key_value(m.as_str()) {
                return k;
            }
        }
    }
    DEFAULT_PKEY
}

fn get_pkey_v2(text: &str, stream_url: &str) -> &'static str {
    if let Some(cap) = PSCH_V2_RE.captures(text) {
        if let Some(m) = cap.get(1) {
            if let Some((&k, _)) = KEY_MAP.get_key_value(m.as_str()) {
                return k;
            }
        }
    }
    if let Some(cap) = URL_PKEY_RE.captures(stream_url) {
        if let Some(m) = cap.get(2) {
            if let Some((&k, _)) = KEY_MAP.get_key_value(m.as_str()) {
                return k;
            }
        }
    }
    FALLBACK_PKEY_V2
}

fn sanitize_url_pkey(url: &str) -> String {
    if let Some(cap) = URL_PKEY_RE.captures(url) {
        if let Some(pkey_val) = cap.get(2) {
            if !KEY_MAP.contains_key(pkey_val.as_str()) {
                return url.replace(
                    &format!("pkey={}", pkey_val.as_str()),
                    &format!("pkey={FALLBACK_PKEY_V2}"),
                );
            }
        }
    }
    url.to_string()
}

fn resolve_relative_uri(base_url: &str, target: &str) -> String {
    let t = target.trim();
    if t.starts_with("http://") || t.starts_with("https://") {
        return t.to_string();
    }
    if let Ok(base) = Url::parse(base_url) {
        if let Ok(joined) = base.join(t) {
            return joined.to_string();
        }
    }
    t.to_string()
}

fn is_ll_hls_part_tag(line: &str) -> bool {
    line.starts_with("#EXT-X-PART:")
        || line.starts_with("#EXT-X-PART-INF:")
        || line.starts_with("#EXT-X-PRELOAD-HINT:")
        || line.starts_with("#EXT-X-SERVER-CONTROL:")
        || line.starts_with("#EXT-X-RENDITION-REPORT:")
}

pub fn decrypt_mouflon_playlist(playlist_text: &str, playlist_url: &str, mode: Option<&str>) -> String {
    let effective_mode = match mode {
        Some("v1") => "v1",
        Some("v2") => "v2",
        _ => {
            if playlist_text.contains("#EXT-X-MOUFLON:URI:") {
                "v2"
            } else {
                "v1"
            }
        }
    };

    let lines: Vec<&str> = playlist_text.lines().collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len());

    if effective_mode == "v2" {
        let pkey = get_pkey_v2(playlist_text, playlist_url);
        let key_v2 = KEY_MAP.get(pkey).copied().unwrap_or(KEY_MAP[FALLBACK_PKEY_V2]);

        let mut i = 0;
        while i < lines.len() {
            let line = lines[i];
            if is_ll_hls_part_tag(line) {
                i += 1;
                continue;
            }
            if let Some(rest) = line.strip_prefix("#EXT-X-MOUFLON:URI:") {
                let mouflon_uri = rest.trim();
                if let Some(cap) = MOUFLON_TOKEN_RE.captures(mouflon_uri) {
                    if let Some(tok) = cap.get(1) {
                        let decrypted = decode_mouflon_v2(tok.as_str(), key_v2);
                        let real_uri = mouflon_uri.replacen(tok.as_str(), &decrypted, 1);
                        out.push(resolve_relative_uri(playlist_url, &real_uri));
                        i += 2;
                        continue;
                    }
                }
            }
            if line.starts_with("#EXT-X-MAP:") {
                let rewritten = MAP_URI_RE.replace(line, |caps: &regex::Captures| {
                    let uri = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    format!(r#"URI="{}""#, resolve_relative_uri(playlist_url, uri))
                });
                out.push(rewritten.to_string());
            } else if !line.trim().is_empty() && !line.starts_with('#') {
                out.push(resolve_relative_uri(playlist_url, line.trim()));
            } else {
                out.push(line.to_string());
            }
            i += 1;
        }
    } else {
        let pkey = get_pkey_v1(playlist_text);
        let key_v1 = KEY_MAP.get(pkey).copied().unwrap_or(KEY_MAP[DEFAULT_PKEY]);

        let mut i = 0;
        while i < lines.len() {
            let line = lines[i];
            if is_ll_hls_part_tag(line) {
                i += 1;
                continue;
            }
            if let Some(rest) = line.strip_prefix("#EXT-X-MOUFLON:FILE:") {
                let real = decode_mouflon_v1(rest.trim(), key_v1);
                out.push("#DECRYPTED".to_string());
                if i + 1 < lines.len() {
                    out.push(resolve_relative_uri(playlist_url, &real));
                }
                i += 2;
                continue;
            }
            if line.starts_with("#EXT-X-MAP:") {
                let rewritten = MAP_URI_RE.replace(line, |caps: &regex::Captures| {
                    let uri = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    format!(r#"URI="{}""#, resolve_relative_uri(playlist_url, uri))
                });
                out.push(rewritten.to_string());
            } else if !line.trim().is_empty() && !line.starts_with('#') {
                out.push(resolve_relative_uri(playlist_url, line.trim()));
            } else {
                out.push(line.to_string());
            }
            i += 1;
        }
    }

    out.join("\n")
}

fn browser_headers(referer: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    if let Ok(v) = HeaderValue::from_str(referer) {
        headers.insert(REFERER, v);
    }
    headers.insert(
        USER_AGENT,
        HeaderValue::from_static(
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        ),
    );
    headers.insert(
        "x-device-info",
        HeaderValue::from_static(r#"{"t":"webMobile","v":"1.0","ui":24631221}"#),
    );
    headers
}

async fn fetch_text(
    client: &Client,
    url: &str,
    headers: &HeaderMap,
    timeout_secs: u64,
) -> Result<(u16, String), String> {
    let res = client
        .get(url)
        .headers(headers.clone())
        .timeout(Duration::from_secs(timeout_secs))
        .send()
        .await
        .map_err(|e| format!("Network request failed: {e}"))?;
    let status = res.status().as_u16();
    let text = res.text().await.unwrap_or_default();
    Ok((status, text))
}

fn random_uniq(len: usize) -> String {
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut rng = rand::thread_rng();
    (0..len)
        .map(|_| {
            let idx = rng.gen_range(0..CHARS.len());
            CHARS[idx] as char
        })
        .collect()
}

struct ParsedVariant {
    name: String,
    url: String,
    resolution: Option<String>,
    bandwidth: Option<u64>,
}

fn parse_master_variants(master_url: &str, master_text: &str) -> Vec<ParsedVariant> {
    let lines: Vec<&str> = master_text.lines().map(|l| l.trim()).collect();
    let mut results: Vec<ParsedVariant> = Vec::new();

    for i in 0..lines.len() {
        let line = lines[i];
        if !line.starts_with("#EXT-X-STREAM-INF:") {
            continue;
        }
        let next_uri = lines[i + 1..]
            .iter()
            .copied()
            .find(|l| !l.is_empty() && !l.starts_with('#'));
        let Some(uri) = next_uri else {
            continue;
        };

        let resolution = RES_RE
            .captures(line)
            .and_then(|c| c.get(1).map(|m| m.as_str().to_string()));
        let height = RES_RE
            .captures(line)
            .and_then(|c| c.get(2).map(|m| format!("{}p", m.as_str())));
        let bandwidth = BW_RE
            .captures(line)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<u64>().ok());
        let name_attr = NAME_RE
            .captures(line)
            .and_then(|c| c.get(1).map(|m| m.as_str().to_string()));

        let base_name = name_attr
            .or(height)
            .or_else(|| bandwidth.map(|bw| format!("{}k", bw / 1000)))
            .unwrap_or_else(|| format!("stream_{}", results.len() + 1));

        let variant_url = sanitize_url_pkey(&resolve_relative_uri(master_url, uri));
        results.push(ParsedVariant {
            name: base_name,
            url: variant_url,
            resolution,
            bandwidth,
        });
    }

    results.sort_by(|a, b| b.bandwidth.unwrap_or(0).cmp(&a.bandwidth.unwrap_or(0)));
    results
}

async fn build_variants_from_master(
    client: &Client,
    master_url: &str,
    master_text: &str,
    headers: &HeaderMap,
) -> Result<StripchatResolveResult, String> {
    let parsed = parse_master_variants(master_url, master_text);
    if parsed.is_empty() {
        return Err("No playable HLS variants found in master playlist.".to_string());
    }

    let detected_mode = match fetch_text(client, &parsed[0].url, headers, 8).await {
        Ok((_, sample)) if sample.contains("#EXT-X-MOUFLON:URI:") => "v2".to_string(),
        Ok(_) => "v1".to_string(),
        Err(_) => "v2".to_string(),
    };

    let mut variants: HashMap<String, StripchatVariant> = HashMap::new();
    let mut quality_names: Vec<String> = Vec::new();

    for item in parsed {
        let mut key = item.name;
        if variants.contains_key(&key) {
            key = format!("{}_{}k", key, item.bandwidth.unwrap_or(0) / 1000);
        }
        variants.insert(
            key.clone(),
            StripchatVariant {
                name: key.clone(),
                url: item.url,
                mode: detected_mode.clone(),
                resolution: item.resolution,
                bandwidth: item.bandwidth,
            },
        );
        quality_names.push(key);
    }

    if let Some(first_key) = quality_names.first() {
        if let Some(v) = variants.get(first_key).cloned() {
            variants.insert("best".to_string(), v);
        }
    }
    if let Some(last_key) = quality_names.last() {
        if let Some(v) = variants.get(last_key).cloned() {
            variants.insert("worst".to_string(), v);
        }
    }

    let mut qualities = vec!["best".to_string()];
    for q in quality_names {
        if !qualities.contains(&q) {
            qualities.push(q);
        }
    }
    if !qualities.contains(&"worst".to_string()) {
        qualities.push("worst".to_string());
    }

    Ok(StripchatResolveResult {
        qualities,
        variants,
    })
}

pub async fn resolve_stripchat_stream(
    client: &Client,
    url: &str,
) -> Result<StripchatResolveResult, String> {
    let trimmed = url.trim();
    let headers = browser_headers(trimmed);

    // 1. Direct doppiocdn .m3u8 mode
    if DIRECT_CDN_REGEX.is_match(trimmed) {
        let target_url = sanitize_url_pkey(trimmed);
        let (status, text) = fetch_text(client, &target_url, &headers, 10).await?;
        if !(200..300).contains(&status) {
            return Err(format!("CDN playlist responded with HTTP {status}."));
        }
        if text.contains("#EXT-X-STREAM-INF") {
            return build_variants_from_master(client, &target_url, &text, &headers).await;
        }
        let mode = if text.contains("#EXT-X-MOUFLON:URI:") {
            "v2"
        } else {
            "v1"
        };
        let single = StripchatVariant {
            name: "best".to_string(),
            url: target_url,
            mode: mode.to_string(),
            resolution: None,
            bandwidth: None,
        };
        let mut variants = HashMap::new();
        variants.insert("best".to_string(), single.clone());
        variants.insert("live".to_string(), single);
        return Ok(StripchatResolveResult {
            qualities: vec!["best".to_string(), "live".to_string()],
            variants,
        });
    }

    // 2. Room page mode
    let cap = ROOM_REGEX
        .captures(trimmed)
        .ok_or_else(|| "Invalid Stripchat room URL.".to_string())?;
    let username = cap.get(1).map(|m| m.as_str()).unwrap_or_default().to_string();

    // Prioritize user's regional origin if present, then mirror nodes
    let mut nodes: Vec<String> = Vec::new();
    if let Ok(parsed_url) = Url::parse(trimmed) {
        if let Some(host) = parsed_url.host_str() {
            let origin = format!("https://{host}");
            nodes.push(origin);
        }
    }
    for &b in BASE_URLS {
        if !nodes.iter().any(|n| n == b) {
            nodes.push(b.to_string());
        }
    }

    let mut last_error =
        "All Stripchat API mirror nodes failed or were blocked by Cloudflare.".to_string();

    for base_url in nodes {
        let uniq = random_uniq(16);
        let user_id_url = format!("{base_url}/api/front/users/user-ids/{username}?{uniq}");
        let (id_status, id_text) = match fetch_text(client, &user_id_url, &headers, 10).await {
            Ok(v) => v,
            Err(e) => {
                last_error = e;
                continue;
            }
        };
        if id_status != 200 {
            last_error = format!("Node {base_url} returned HTTP {id_status} while looking up user.");
            continue;
        }

        let id_json: serde_json::Value = serde_json::from_str(&id_text).unwrap_or_default();
        let Some(model_id) = id_json.get("id").and_then(|v| {
            v.as_i64()
                .map(|n| n.to_string())
                .or_else(|| v.as_str().map(|s| s.to_string()))
        }) else {
            last_error = format!("Channel \"{username}\" was not found.");
            continue;
        };

        let cam_api = format!(
            "{base_url}/api/front/v2/models/{model_id}/cam?timezoneOffset=0&triggerRequest=loadCam&uniq={uniq}"
        );
        let (cam_status, cam_text) = match fetch_text(client, &cam_api, &headers, 10).await {
            Ok(v) => v,
            Err(e) => {
                last_error = e;
                continue;
            }
        };
        if cam_status != 200 {
            last_error = format!("Node {base_url} cam API returned HTTP {cam_status}.");
            continue;
        }

        let data: serde_json::Value = serde_json::from_str(&cam_text).unwrap_or_default();
        let cam = data.get("cam");
        let user_data = data.get("user");
        let uid = user_data
            .and_then(|u| u.get("user").and_then(|inner| inner.get("id")).or_else(|| u.get("id")))
            .and_then(|v| {
                v.as_i64()
                    .map(|n| n.to_string())
                    .or_else(|| v.as_str().map(|s| s.to_string()))
            })
            .unwrap_or_default();

        let is_in_show = cam
            .and_then(|c| c.get("show"))
            .map(|s| !s.is_null() && s.as_bool() != Some(false))
            .unwrap_or(false);
        let is_cam_available = cam
            .and_then(|c| c.get("isCamAvailable"))
            .and_then(|b| b.as_bool())
            .unwrap_or(false);

        if uid.is_empty() || is_in_show || !is_cam_available {
            return Err(format!(
                "Channel \"{username}\" is currently offline or in a private show."
            ));
        }

        let mut auto_url = String::new();
        let mut auto_text = String::new();
        for cdn in CDN_HOSTS {
            let candidate = format!("{cdn}/hls/{uid}/master/{uid}_auto.m3u8");
            if let Ok((st, txt)) = fetch_text(client, &candidate, &headers, 8).await {
                if (200..300).contains(&st) && !txt.contains("#EXT-X-MOUFLON-ADVERT") {
                    auto_url = candidate;
                    auto_text = txt;
                    break;
                }
            }
        }
        if auto_url.is_empty() {
            return Err(format!(
                "Channel \"{username}\" has no active HLS stream right now (offline or WebRTC-only)."
            ));
        }

        let mut pkey = PSCH_V2_RE
            .captures(&auto_text)
            .and_then(|c| c.get(1))
            .map(|m| m.as_str())
            .unwrap_or(DEFAULT_PKEY);
        if !KEY_MAP.contains_key(pkey) {
            pkey = FALLBACK_PKEY_V2;
        }

        let master_url = format!("{auto_url}?psch=v2&pkey={pkey}&_HLS_msn=1&_HLS_part=0");
        let (m_status, m_text) = match fetch_text(client, &master_url, &headers, 10).await {
            Ok(v) => v,
            Err(e) => {
                last_error = e;
                continue;
            }
        };
        if !(200..300).contains(&m_status) {
            last_error = format!("Variant HLS playlist returned HTTP {m_status}.");
            continue;
        }

        return build_variants_from_master(client, &master_url, &m_text, &headers).await;
    }

    Err(last_error)
}

pub fn select_variant(resolved: &StripchatResolveResult, requested: &str) -> Option<StripchatVariant> {
    let q = requested.trim();
    if let Some(v) = resolved.variants.get(q) {
        return Some(v.clone());
    }
    let normalized = q.to_lowercase().trim_end_matches('p').to_string();
    if !normalized.is_empty() {
        for (k, v) in &resolved.variants {
            if k.to_lowercase().contains(&normalized) {
                return Some(v.clone());
            }
        }
    }
    resolved
        .variants
        .get("best")
        .cloned()
        .or_else(|| resolved.variants.values().next().cloned())
}
