import { useEffect, useRef, useState } from 'react'
import Hls from 'hls.js'
import {
  AlertTriangle,
  ExternalLink,
  Maximize2,
  Pause,
  Play,
  Radio,
  RotateCcw,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react'
import { isTauriRuntime, mediaUrl, openInExternalPlayer } from './api'
import type { PlaybackSession } from './types'

type Props = {
  session: PlaybackSession
  title?: string
  gstreamerReady?: boolean
  gstreamerMissing?: string | null
  onRestart?: () => void
  onNotice?: (kind: 'info' | 'success' | 'error', msg: string) => void
}

function formatOffset(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  if (mb < 1024) return `${mb.toFixed(1)} MB`
  return `${(mb / 1024).toFixed(2)} GB`
}

const RATES = [0.5, 1, 1.5, 2]
const BACK_JUMPS = [
  { label: '-10m', delta: -600 },
  { label: '-5m', delta: -300 },
  { label: '-1m', delta: -60 },
  { label: '-30s', delta: -30 },
  { label: '-10s', delta: -10 },
]
const FWD_JUMPS = [
  { label: '+10s', delta: 10 },
  { label: '+30s', delta: 30 },
  { label: '+1m', delta: 60 },
]

export function TimeShiftPlayer({
  session,
  title,
  gstreamerReady = true,
  gstreamerMissing,
  onRestart,
  onNotice,
}: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [playing, setPlaying] = useState(true)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(0.9)
  const [rate, setRate] = useState(1)
  const [seekStart, setSeekStart] = useState(0)
  const [seekEnd, setSeekEnd] = useState(0)
  const [currentTime, setCurrentTime] = useState(0)
  const [loading, setLoading] = useState(true)
  const [playerError, setPlayerError] = useState<string | null>(null)
  const [forceEmbedded, setForceEmbedded] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const resumeTimeRef = useRef<number | null>(null)

  const resolvedSrc = mediaUrl(session.url)
  const isReady = session.state === 'playing' && Boolean(resolvedSrc)
  const blockedByGstreamer = !gstreamerReady && !forceEmbedded

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.muted = muted
    video.volume = muted ? 0 : volume
  }, [muted, volume, reloadNonce])

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.playbackRate = rate
  }, [rate, reloadNonce])

  useEffect(() => {
    const video = videoRef.current
    if (!video || !isReady || blockedByGstreamer) {
      setLoading(session.state === 'starting' && !blockedByGstreamer)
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
      resumeTimeRef.current = video.currentTime > 0 ? video.currentTime : null
      remountTimer = window.setTimeout(() => {
        if (!disposed) setReloadNonce((n) => n + 1)
      }, 450)
    }

    const syncRange = () => {
      if (disposed || !video) return
      if (video.seekable && video.seekable.length > 0) {
        const start = video.seekable.start(0)
        const end = video.seekable.end(video.seekable.length - 1)
        setSeekStart(start)
        setSeekEnd(end)
      }
      setCurrentTime(video.currentTime || 0)
      setPlaying(!video.paused)
    }

    const handlePlaying = () => {
      if (!disposed) {
        setLoading(false)
        setPlayerError(null)
        setPlaying(true)
        networkRetries = 0
        stalledTicks = 0
      }
    }

    const handlePause = () => {
      if (!disposed) setPlaying(false)
    }

    video.addEventListener('playing', handlePlaying)
    video.addEventListener('pause', handlePause)
    video.addEventListener('timeupdate', syncRange)
    video.addEventListener('progress', syncRange)

    if (Hls.isSupported()) {
      hls = new Hls({
        lowLatencyMode: false,
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        backBufferLength: 60,
        maxBufferSize: 60 * 1000 * 1000,
        enableWorker: true,
      })
      hls.loadSource(resolvedSrc)
      hls.attachMedia(video)
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!disposed) {
          if (resumeTimeRef.current !== null) {
            video.currentTime = resumeTimeRef.current
            resumeTimeRef.current = null
          }
          video.play().catch(() => undefined)
        }
      })
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (!data.fatal || disposed) return
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 3) {
          networkRetries += 1
          hls?.startLoad()
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          scheduleCleanRemount()
        } else {
          setLoading(false)
          setPlayerError('Time-shift buffer playback interrupted.')
        }
      })
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = resolvedSrc
      video.play().catch(() => undefined)
    } else {
      setLoading(false)
      setPlayerError('HLS playback is not supported in this browser.')
    }

    const timer = window.setInterval(() => {
      syncRange()
      if (disposed || !video || video.paused) return
      const now = video.currentTime || 0
      if (now > 0 && Math.abs(now - lastTime) < 0.05) {
        stalledTicks += 1
        if (stalledTicks >= 10) {
          stalledTicks = 0
          scheduleCleanRemount()
        }
      } else {
        lastTime = now
        stalledTicks = 0
      }
    }, 1000)

    return () => {
      disposed = true
      if (remountTimer !== null) window.clearTimeout(remountTimer)
      window.clearInterval(timer)
      video.removeEventListener('playing', handlePlaying)
      video.removeEventListener('pause', handlePause)
      video.removeEventListener('timeupdate', syncRange)
      video.removeEventListener('progress', syncRange)
      hls?.destroy()
      video.removeAttribute('src')
      video.load()
    }
  }, [isReady, resolvedSrc, session.buffer_minutes, session.state, blockedByGstreamer, reloadNonce])

  const seekBy = (delta: number) => {
    const video = videoRef.current
    if (!video) return
    const target = Math.min(Math.max(video.currentTime + delta, seekStart), seekEnd)
    video.currentTime = target
    setCurrentTime(target)
  }

  const jumpToLive = () => {
    const video = videoRef.current
    if (!video) return
    const target = Math.max(seekStart, seekEnd - 1.5)
    video.currentTime = target
    setCurrentTime(target)
    if (video.paused) video.play().catch(() => undefined)
  }

  const togglePlay = () => {
    const video = videoRef.current
    if (!video) return
    if (video.paused) video.play().catch(() => undefined)
    else video.pause()
  }

  const toggleFullscreen = () => {
    const el = containerRef.current
    if (!el) return
    if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined)
    else el.requestFullscreen().catch(() => undefined)
  }

  const handleOpenExternal = async () => {
    if (!resolvedSrc) return
    try {
      const player = await openInExternalPlayer(resolvedSrc, title || 'StreamX Time-Shift')
      onNotice?.('success', `Opened time-shift buffer in ${player}`)
    } catch (err) {
      onNotice?.(
        'error',
        err instanceof Error ? err.message : 'Could not launch external player.'
      )
    }
  }

  const behindLive = Math.max(0, seekEnd - currentTime)
  const atLiveEdge = behindLive <= 6
  const windowDuration = Math.max(0, seekEnd - seekStart)
  const displayError = session.error || playerError

  return (
    <div ref={containerRef} className="overflow-hidden rounded-md border border-[#222c3a] bg-[#080b10]">
      <div className="relative aspect-video w-full bg-black">
        {!blockedByGstreamer && (
          <video
            key={reloadNonce}
            ref={videoRef}
            playsInline
            autoPlay
            muted={muted}
            onClick={togglePlay}
            className="h-full w-full cursor-pointer object-contain"
          />
        )}

        {blockedByGstreamer && !displayError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#080c12] px-6 text-center">
            <AlertTriangle className="h-5 w-5 text-[#f59e0b]" />
            <div className="space-y-1">
              <div className="font-display text-xs font-semibold text-white">
                Time-shift buffer is recording — embedded WebView player paused
              </div>
              <p className="mx-auto max-w-md text-[11px] leading-relaxed text-[#9aa8bc]">
                {gstreamerMissing || 'GStreamer element autoaudiosink not found.'} Install{' '}
                <span className="font-mono text-[#e6edf5]">gst-plugins-good</span> to play directly
                inside WebKitGTK, or open the live ring buffer in an external player.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              {isTauriRuntime() && isReady && (
                <button
                  type="button"
                  onClick={() => void handleOpenExternal()}
                  className="inline-flex items-center gap-1.5 rounded bg-[#00d4b8] px-3 py-1.5 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open Buffer in External Player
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

        {loading && !displayError && !blockedByGstreamer && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#06080c]/80">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#222c3a] border-t-[#00d4b8]" />
            <span className="text-xs text-[#9aa8bc]">
              {session.state === 'starting'
                ? 'Initializing temporary time-shift ring buffer…'
                : 'Loading time-shift window…'}
            </span>
          </div>
        )}

        {displayError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#06080c]/92 px-6 text-center">
            <WifiOff className="h-5 w-5 text-[#f43f5e]" />
            <p className="max-w-sm text-xs text-[#cbd5e1]">{displayError}</p>
            {onRestart && (
              <button
                type="button"
                onClick={onRestart}
                className="inline-flex items-center gap-1.5 rounded border border-[#2d3a4d] bg-[#161d27] px-3 py-1.5 text-xs font-medium text-[#e6edf5] hover:border-[#00d4b8] hover:text-[#00d4b8]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Restart Time-Shift
              </button>
            )}
          </div>
        )}
      </div>

      {/* Transport & Scrubber Deck */}
      <div className="border-t border-[#222c3a] bg-[#0d1219] px-4 py-3 space-y-2.5">
        <div className="flex items-center gap-3">
          <span className="font-mono text-[11px] tabular-nums text-[#8b9bb0]">
            {formatOffset(Math.max(0, currentTime - seekStart))}
          </span>
          <input
            type="range"
            min={seekStart}
            max={Math.max(seekStart + 1, seekEnd)}
            step={0.5}
            value={Math.min(Math.max(currentTime, seekStart), Math.max(seekStart + 1, seekEnd))}
            onChange={(e) => {
              const video = videoRef.current
              const val = Number(e.target.value)
              if (video) video.currentTime = val
              setCurrentTime(val)
            }}
            className="studio-slider flex-1"
            aria-label="Time-shift timeline"
          />
          <span className="font-mono text-[11px] tabular-nums text-[#8b9bb0]">
            {formatOffset(windowDuration)}
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {BACK_JUMPS.map((j) => (
              <button
                key={j.label}
                type="button"
                onClick={() => seekBy(j.delta)}
                className="rounded border border-[#222c3a] bg-[#131a24] px-2 py-1 font-mono text-[11px] text-[#cbd5e1] hover:border-[#3b4c63] hover:text-white"
              >
                {j.label}
              </button>
            ))}

            <button
              type="button"
              onClick={togglePlay}
              className="mx-1 flex h-8 w-8 items-center justify-center rounded bg-[#00d4b8] text-[#051412] hover:bg-[#19e6cb]"
              title={playing ? 'Pause' : 'Play'}
            >
              {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </button>

            {FWD_JUMPS.map((j) => (
              <button
                key={j.label}
                type="button"
                onClick={() => seekBy(j.delta)}
                className="rounded border border-[#222c3a] bg-[#131a24] px-2 py-1 font-mono text-[11px] text-[#cbd5e1] hover:border-[#3b4c63] hover:text-white"
              >
                {j.label}
              </button>
            ))}

            <button
              type="button"
              onClick={jumpToLive}
              className={`ml-1 inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                atLiveEdge
                  ? 'border-[#f43f5e]/40 bg-[#f43f5e]/15 text-[#fb7185]'
                  : 'border-[#f59e0b]/40 bg-[#f59e0b]/10 text-[#fbbf24] hover:bg-[#f59e0b]/20'
              }`}
            >
              <Radio className="h-3 w-3" />
              {atLiveEdge ? 'Live Edge' : `-${formatOffset(behindLive)} · Jump to Live`}
            </button>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center rounded border border-[#222c3a] bg-[#131a24] p-0.5">
              {RATES.map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setRate(r)}
                  className={`rounded px-1.5 py-0.5 font-mono text-[11px] transition-colors ${
                    rate === r
                      ? 'bg-[#222c3a] text-[#00d4b8] font-medium'
                      : 'text-[#8b9bb0] hover:text-white'
                  }`}
                >
                  {r}×
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              className="flex h-7 w-7 items-center justify-center rounded border border-[#222c3a] bg-[#131a24] text-[#cbd5e1] hover:text-white"
              title={muted ? 'Unmute' : 'Mute'}
            >
              {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
            </button>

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
              className="studio-slider w-16"
              aria-label="Time-shift volume"
            />

            {isTauriRuntime() && isReady && (
              <button
                type="button"
                onClick={() => void handleOpenExternal()}
                className="flex h-7 w-7 items-center justify-center rounded border border-[#222c3a] bg-[#131a24] text-[#cbd5e1] hover:text-[#00d4b8]"
                title="Open in External Player (mpv / VLC / ffplay)"
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </button>
            )}

            <button
              type="button"
              onClick={toggleFullscreen}
              className="flex h-7 w-7 items-center justify-center rounded border border-[#222c3a] bg-[#131a24] text-[#cbd5e1] hover:text-white"
              title="Fullscreen"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#1b2330] pt-2 text-[11px] text-[#7c8da3]">
          <span>
            Temporary ring buffer · Window {session.buffer_minutes}m · Buffered{' '}
            <span className="font-mono tabular-nums text-[#cbd5e1]">
              {formatOffset(session.buffer_seconds)}
            </span>{' '}
            · Cache{' '}
            <span className="font-mono tabular-nums text-[#cbd5e1]">
              {formatBytes(session.storage_bytes)}
            </span>
          </span>
          <span>Isolated from permanent recordings · Auto-cleared on close</span>
        </div>
      </div>
    </div>
  )
}
