import { useEffect, useRef, useState } from 'react'
import Hls from 'hls.js'
import {
  AlertTriangle,
  ExternalLink,
  Maximize2,
  RefreshCw,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react'
import { isTauriRuntime, mediaUrl, openInExternalPlayer } from './api'

type Props = {
  src: string
  active: boolean
  title?: string
  muted?: boolean
  statusText?: string
  errorText?: string | null
  compact?: boolean
  gstreamerReady?: boolean
  gstreamerMissing?: string | null
  onRetry?: () => void
  onNotice?: (kind: 'info' | 'success' | 'error', msg: string) => void
}

export function VideoPreview({
  src,
  active,
  title,
  muted: defaultMuted = true,
  statusText,
  errorText,
  compact = false,
  gstreamerReady = true,
  gstreamerMissing,
  onRetry,
  onNotice,
}: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [muted, setMuted] = useState(defaultMuted)
  const [volume, setVolume] = useState(0.85)
  const [loading, setLoading] = useState(false)
  const [playerError, setPlayerError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [forceEmbedded, setForceEmbedded] = useState(false)

  const resolvedSrc = mediaUrl(src)
  const blockedByGstreamer = !gstreamerReady && !forceEmbedded

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.muted = muted
    video.volume = muted ? 0 : volume
  }, [muted, volume, reloadNonce])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !active || !resolvedSrc || blockedByGstreamer) {
      setLoading(false)
      return
    }

    setLoading(true)
    setPlayerError(null)

    let hls: Hls | null = null
    let disposed = false
    let networkRetries = 0
    let lastTime = -1
    let stalledTicks = 0
    let remountTimer: number | null = null

    const scheduleCleanRemount = () => {
      if (disposed || remountTimer !== null) return
      remountTimer = window.setTimeout(() => {
        if (!disposed) {
          setReloadNonce((n) => n + 1)
        }
      }, 450)
    }

    const handlePlaying = () => {
      if (!disposed) {
        setLoading(false)
        setPlayerError(null)
        networkRetries = 0
        stalledTicks = 0
      }
    }

    video.addEventListener('playing', handlePlaying)
    video.addEventListener('loadeddata', handlePlaying)

    if (Hls.isSupported()) {
      hls = new Hls({
        lowLatencyMode: false,
        liveSyncDurationCount: 4,
        liveMaxLatencyDurationCount: 10,
        maxBufferLength: 12,
        maxMaxBufferLength: 24,
        backBufferLength: 10,
        maxBufferSize: 30 * 1000 * 1000,
        enableWorker: true,
      })
      hls.loadSource(resolvedSrc)
      hls.attachMedia(video)
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!disposed) {
          video.play().catch(() => undefined)
        }
      })
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (!data.fatal || disposed) return
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
          networkRetries += 1
          hls?.startLoad()
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          // On Linux WebKitGTK, repeated in-place recoverMediaError() spawns stale GStreamer
          // avdec_aac pipelines and triggers sticky-event deadlocks. Cleanly remount instead.
          scheduleCleanRemount()
        } else {
          setLoading(false)
          setPlayerError('Live preview stream interrupted.')
        }
      })
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = resolvedSrc
      video.play().catch(() => undefined)
    } else {
      setLoading(false)
      setPlayerError('HLS playback is not supported in this WebView.')
    }

    // Watchdog: if GStreamer audio/video pad freezes without advancing currentTime for ~9s,
    // cleanly recreate the <video> element and MSE pipeline so playback never stays stuck.
    const watchdog = window.setInterval(() => {
      if (disposed || !video || video.paused) return
      const now = video.currentTime || 0
      if (now > 0 && Math.abs(now - lastTime) < 0.05) {
        stalledTicks += 1
        if (stalledTicks >= 3) {
          stalledTicks = 0
          scheduleCleanRemount()
        }
      } else {
        lastTime = now
        stalledTicks = 0
      }
    }, 3000)

    return () => {
      disposed = true
      if (remountTimer !== null) window.clearTimeout(remountTimer)
      window.clearInterval(watchdog)
      video.removeEventListener('playing', handlePlaying)
      video.removeEventListener('loadeddata', handlePlaying)
      if (hls) {
        hls.destroy()
      }
      video.removeAttribute('src')
      video.load()
    }
  }, [active, resolvedSrc, reloadNonce, blockedByGstreamer])

  const toggleFullscreen = () => {
    const el = containerRef.current
    if (!el) return
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => undefined)
    } else {
      el.requestFullscreen().catch(() => undefined)
    }
  }

  const handleOpenExternal = async () => {
    if (!resolvedSrc) return
    try {
      const player = await openInExternalPlayer(resolvedSrc, title || 'StreamX Live Preview')
      onNotice?.('success', `Opened live feed in ${player}`)
    } catch (err) {
      onNotice?.(
        'error',
        err instanceof Error ? err.message : 'Could not launch external player.'
      )
    }
  }

  const displayError = errorText || playerError

  return (
    <div
      ref={containerRef}
      className="group relative aspect-video w-full overflow-hidden rounded-md border border-[#222c3a] bg-[#06080c]"
    >
      {!blockedByGstreamer && (
        <video
          key={reloadNonce}
          ref={videoRef}
          playsInline
          autoPlay
          muted={muted}
          className="h-full w-full object-contain bg-black"
        />
      )}

      {active && blockedByGstreamer && !displayError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#080c12] px-5 text-center">
          <AlertTriangle className="h-5 w-5 text-[#f59e0b]" />
          <div className="space-y-1">
            <div className="font-display text-xs font-semibold text-white">
              Embedded WebView video blocked — GStreamer audio plugin missing
            </div>
            <p className="mx-auto max-w-md text-[11px] leading-relaxed text-[#9aa8bc]">
              {gstreamerMissing || 'GStreamer element autoaudiosink not found.'} Playing video
              directly inside Linux WebKitGTK without it causes a freeze. Install{' '}
              <span className="font-mono text-[#e6edf5]">gst-plugins-good</span> (or{' '}
              <span className="font-mono text-[#e6edf5]">gstreamer1.0-plugins-good</span>) and
              restart, or launch an external player now.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {isTauriRuntime() && resolvedSrc && (
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                className="inline-flex items-center gap-1.5 rounded bg-[#00d4b8] px-3 py-1.5 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                Open in External Player
              </button>
            )}
            <button
              type="button"
              onClick={() => setForceEmbedded(true)}
              className="rounded border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs text-[#cbd5e1] hover:text-white"
            >
              Try Embedded Anyway
            </button>
          </div>
        </div>
      )}

      {active && loading && !displayError && !blockedByGstreamer && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#06080c]/75">
          <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#222c3a] border-t-[#00d4b8]" />
          <span className="text-xs text-[#9aa8bc]">{statusText || 'Connecting live feed…'}</span>
        </div>
      )}

      {displayError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#06080c]/90 px-4 text-center">
          <WifiOff className="h-5 w-5 text-[#f43f5e]" />
          <p className="max-w-xs text-xs text-[#cbd5e1] leading-relaxed">{displayError}</p>
          <button
            type="button"
            onClick={() => {
              setPlayerError(null)
              setReloadNonce((n) => n + 1)
              onRetry?.()
            }}
            className="inline-flex items-center gap-1.5 rounded border border-[#2d3a4d] bg-[#161d27] px-2.5 py-1 text-xs font-medium text-[#e6edf5] hover:border-[#00d4b8] hover:text-[#00d4b8] transition-colors"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Reconnect
          </button>
        </div>
      )}

      {!active && !displayError && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-[#070a0f] text-[#64748b]">
          <span className="text-xs font-medium text-[#8b9bb0]">Monitor Standby</span>
          <span className="text-[11px] text-[#5c6c82]">Start preview to monitor feed</span>
        </div>
      )}

      {active && !displayError && !blockedByGstreamer && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-3 pb-2.5 pt-8 opacity-0 transition-opacity duration-150 group-hover:opacity-100">
          <div className="pointer-events-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              title={muted ? 'Unmute' : 'Mute'}
              className="flex h-7 w-7 items-center justify-center rounded bg-black/55 text-[#e6edf5] hover:bg-black/80 hover:text-[#00d4b8]"
            >
              {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
            </button>
            {!compact && (
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  const v = Number(e.target.value)
                  setVolume(v)
                  if (v > 0 && muted) setMuted(false)
                }}
                className="studio-slider w-20"
                aria-label="Volume"
              />
            )}
          </div>

          <div className="pointer-events-auto flex items-center gap-1.5">
            {isTauriRuntime() && resolvedSrc && (
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                title="Open in External Player (mpv / VLC / ffplay)"
                className="flex h-7 w-7 items-center justify-center rounded bg-black/55 text-[#e6edf5] hover:bg-black/80 hover:text-[#00d4b8]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              title="Reload feed"
              className="flex h-7 w-7 items-center justify-center rounded bg-black/55 text-[#e6edf5] hover:bg-black/80 hover:text-[#00d4b8]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={toggleFullscreen}
              title="Fullscreen"
              className="flex h-7 w-7 items-center justify-center rounded bg-black/55 text-[#e6edf5] hover:bg-black/80 hover:text-[#00d4b8]"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
