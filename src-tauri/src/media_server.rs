use crate::db::Database;
use crate::hls_capture::rewrite_passthrough_playlist;
use crate::stripchat::decrypt_mouflon_playlist;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use reqwest::Client;
use serde::Deserialize;
use std::path::PathBuf;
use std::time::Duration;
use tokio::net::TcpListener;
use tower::ServiceExt;
use tower_http::cors::CorsLayer;
use tower_http::services::{ServeDir, ServeFile};

#[derive(Clone)]
struct MediaState {
    db: Database,
    http: Client,
}

#[derive(Deserialize)]
struct HlsProxyQuery {
    url: String,
    mode: Option<String>,
}

async fn no_cache_m3u8(req: Request, next: Next) -> Response {
    let is_m3u8 = req.uri().path().ends_with(".m3u8");
    let mut res = next.run(req).await;
    if is_m3u8 {
        res.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store, no-cache, must-revalidate"),
        );
    }
    res
}

async fn hls_proxy(
    State(state): State<MediaState>,
    Query(params): Query<HlsProxyQuery>,
) -> Response {
    let target = params.url.trim();
    if !target.starts_with("http://") && !target.starts_with("https://") {
        return (StatusCode::BAD_REQUEST, "Invalid playlist URL").into_response();
    }

    let upstream = state
        .http
        .get(target)
        .header(
            header::USER_AGENT,
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        )
        .timeout(Duration::from_secs(10))
        .send()
        .await;

    match upstream {
        Ok(res) => {
            let status = res.status();
            if !status.is_success() {
                return (
                    StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
                    format!("Upstream HTTP {}", status.as_u16()),
                )
                    .into_response();
            }
            let raw_text = res.text().await.unwrap_or_default();
            let output_playlist = match params.mode.as_deref() {
                Some("passthrough") => rewrite_passthrough_playlist(&raw_text, target),
                other => decrypt_mouflon_playlist(&raw_text, target, other),
            };
            let mut response = (StatusCode::OK, output_playlist).into_response();
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/vnd.apple.mpegurl; charset=utf-8"),
            );
            response.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store, no-cache, must-revalidate"),
            );
            response
        }
        Err(err) => (
            StatusCode::BAD_GATEWAY,
            format!("HLS proxy fetch failed: {err}"),
        )
            .into_response(),
    }
}

async fn serve_recording_file(
    State(state): State<MediaState>,
    Path(id): Path<i64>,
    req: Request,
) -> Response {
    let rec = match state.db.get_recording(id) {
        Ok(Some(r)) => r,
        _ => return (StatusCode::NOT_FOUND, "Recording not found.").into_response(),
    };
    let path = PathBuf::from(&rec.path);
    if !path.exists() {
        return (StatusCode::NOT_FOUND, "Recording file is not available.").into_response();
    }

    match ServeFile::new(&path).oneshot(req).await {
        Ok(mut res) => {
            let mime = match rec.format.as_str() {
                "mp4" => "video/mp4",
                "mkv" => "video/x-matroska",
                _ => "video/mp2t",
            };
            res.headers_mut()
                .insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
            res.into_response()
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "Failed to stream file.").into_response(),
    }
}

pub async fn start_media_server(
    db: Database,
    http: Client,
    media_dir: PathBuf,
) -> Result<u16, String> {
    let state = MediaState { db, http };
    let media_router = Router::new()
        .nest_service("/media", ServeDir::new(media_dir))
        .layer(middleware::from_fn(no_cache_m3u8));

    let app = Router::new()
        .route("/api/hls-proxy", get(hls_proxy))
        .route("/api/recordings/:id/file", get(serve_recording_file))
        .merge(media_router)
        .layer(CorsLayer::permissive())
        .with_state(state);

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind local media server: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to inspect media server address: {e}"))?
        .port();

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    Ok(port)
}
