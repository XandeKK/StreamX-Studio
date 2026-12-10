# StreamX Studio (Rust + Tauri v2)

Native multi-stream monitoring, independent recording, live preview, and bounded time-shift playback studio built with **Rust**, **Tauri v2**, **React**, and **Tailwind CSS**.

## Architecture

- **Desktop Backend (`src-tauri/`)**:
  - `src/stripchat.rs`: Native Rust Stripchat & Mouflon v1/v2 HLS resolver and playlist decryptor (`KEY_MAP`, regional node fallback, multi-CDN edge discovery, advert filtering).
  - `src/media_server.rs`: Embedded local Axum HTTP server (`127.0.0.1:0`) serving `/api/hls-proxy`, live preview & time-shift HLS segments, and HTTP Range-capable recording playback.
  - `src/engine.rs`: Independent FFmpeg recording pipelines (`-c copy`, optional segmentation, automatic reconnect), instant zero-CPU direct HLS live previews, bounded temporary time-shift ring buffers, `sysinfo` hardware telemetry, and background stream monitoring + auto-record.
  - `src/db.rs`: Local SQLite persistence (`rusqlite` bundled, WAL mode) for streams, recordings, settings, and activity logs.
  - `src/lib.rs`: Tauri v2 commands, real-time events (`streamx://system`, `streamx://recording`, `streamx://recording-finished`, `streamx://stream-status`), native OS file/URL opener, and graceful shutdown cleanup.
- **Frontend (`src/`)**:
  - Redesigned broadcast control desk UI with dual-runtime transport (`src/api.ts`) supporting native Tauri IPC in desktop builds and Express + WebSocket (`server.ts`) in browser preview mode.

## Prerequisites

- **Rust toolchain** (`rustup`, `cargo`, `rustc`)
- **Node.js 20+**
- **FFmpeg** & **FFprobe** available in your system `PATH`
- Platform Tauri v2 system prerequisites (WebView2 on Windows, Xcode CLI tools on macOS, `webkit2gtk` on Linux)

## Commands

```bash
# Install JavaScript dependencies
npm install

# Run the native Rust + Tauri v2 desktop app in development mode
npm run tauri:dev

# Build production desktop installers (.exe/.msi, .dmg/.app, .deb/.AppImage)
npm run tauri:build

# Run browser/web studio preview on http://localhost:3000
npm run dev
```
