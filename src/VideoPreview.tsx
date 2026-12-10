import { useEffect, useRef, useState } from 'react'
import Hls from 'hls.js'
import { Maximize2, RefreshCw, Volume2, VolumeX, WifiOff } from 'lucide-react'
import { mediaUrl } from './api'

type Props = {
  src: string
  active: boolean
  muted?: boolean
  statusText?: string
  errorText?: string | null
  compact?: boolean
  onRetry?: () => void
}

export function VideoPreview({
  src,
  active,
  muted: defaultMuted = true,
  statusText,
  errorText,
  compact = false,
  onRetry,
}: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [muted, setMuted] = useState(defaultMuted)
  const [volume, setVolume] = useState(0.85)
  const [loading, setLoading] = useState(false)
  const [playerError, setPlayerError] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)

  const resolvedSrc = mediaUrl(src)

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.muted = muted
    video.volume = muted ? 0 : volume
  }, [muted, volume])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !active || !resolvedSrc) {
      setLoading(false)
      return
    }

    setLoading(true)
    setPlayerError(null)

    let hls: Hls | null = null
    let disposed = false

    const handlePlaying = () => {
      if (!disposed) {
        setLoading(false)
        setPlayerError(null)
      }
    }

    video.addEventListener('playing', handlePlaying)
    video.addEventListener('loadeddata', handlePlaying)

    if (Hls.isSupported()) {
      hls = new Hls({
        lowLatencyMode: true,
        liveSyncDurationCount: 3,
        maxBufferLength: 16,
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
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          hls?.startLoad()
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          hls?.recoverMediaError()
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

    return () => {
      disposed = true
      video.removeEventListener('playing', handlePlaying)
      video.removeEventListener('loadeddata', handlePlaying)
      if (hls) {
        hls.destroy()
      }
      video.removeAttribute('src')
      video.load()
    }
  }, [active, resolvedSrc, reloadNonce])

  const toggleFullscreen = () => {
    const el = containerRef.current
    if (!el) return
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => undefined)
    } else {
      el.requestFullscreen().catch(() => undefined)
    }
  }

  const displayError = errorText || playerError

  return (
    <div
      ref={containerRef}
      className="group relative aspect-video w-full overflow-hidden rounded-md border border-[#222c3a] bg-[#06080c]"
    >
      <video
        ref={videoRef}
        playsInline
        autoPlay
        muted={muted}
        className="h-full w-full object-contain bg-black"
      />

      {active && loading && !displayError && (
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

      {active && !displayError && (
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
