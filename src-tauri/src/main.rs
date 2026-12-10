#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // On Linux WebKitGTK, GStreamer's avdec_aac (gst-libav) can hit
    // "Sticky event misordering, got 'caps' before 'stream-start'" during long MSE/HLS sessions.
    // Prefer faad (gst-plugins-bad) when installed while keeping avdec_aac as a safe fallback.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("GST_PLUGIN_FEATURE_RANK").is_none() {
            std::env::set_var("GST_PLUGIN_FEATURE_RANK", "faad:MAX,avdec_aac:MARGINAL");
        }
    }

    streamx_studio_lib::run()
}
