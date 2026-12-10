import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Circle,
  Clock,
  ExternalLink,
  FolderOpen,
  History,
  Loader2,
  Pencil,
  Radio,
  SearchCheck,
  Square,
  Trash2,
  Tv,
  X,
} from 'lucide-react'
import {
  isTauriRuntime,
  openExternalBrowser,
  openInExternalPlayer,
  openPath,
  probeUrl,
  recordingFileUrl,
} from '../api'
import { TimeShiftPlayer } from '../TimeShiftPlayer'
import { VideoPreview } from '../VideoPreview'
import { StudioSelect } from './StudioSelect'
import type { ProbeResult, RecordingItem, StreamItem, StreamPayload } from '../types'
import {
  formatBitrate,
  formatBytes,
  formatDateTime,
  formatDuration,
  isRecordingActiveState,
  loadResumeMap,
  saveResumePosition,
} from './format'

/* -------------------- Confirm Modal -------------------- */

type ConfirmModalProps = {
  title: string
  message: string
  confirmLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmModal({
  title,
  message,
  confirmLabel = 'Confirm',
  danger = true,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4">
      <div className="pb-safe w-full max-w-md rounded-t-2xl border-t border-[#2a3647] bg-[#10151d] shadow-2xl sm:rounded-md sm:border">
        <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-[#334155] sm:hidden" />
        <div className="flex items-center justify-between border-b border-[#222c3a] px-5 py-3.5">
          <div className="flex items-center gap-2">
            {danger && <AlertTriangle className="h-4 w-4 text-[#f43f5e]" />}
            <h3 className="font-display text-sm font-semibold text-white">{title}</h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#7c8da3] hover:bg-[#1a2230] hover:text-white sm:h-7 sm:w-7 sm:rounded"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="px-5 py-4 text-sm leading-relaxed text-[#a8b6c9]">{message}</div>
        <div className="grid grid-cols-2 gap-2 border-t border-[#222c3a] px-5 py-3.5 sm:flex sm:items-center sm:justify-end">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="min-h-[44px] rounded-lg border border-[#2a3647] bg-[#161d27] px-3.5 py-2 text-xs font-medium text-[#cbd5e1] active:scale-95 hover:bg-[#1d2633] sm:min-h-0 sm:rounded sm:py-1.5"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors active:scale-95 sm:min-h-0 sm:rounded sm:py-1.5 ${
              danger
                ? 'bg-[#f43f5e] text-white hover:bg-[#e11d48]'
                : 'bg-[#00d4b8] text-[#051412] hover:bg-[#19e6cb]'
            } disabled:opacity-60`}
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/* -------------------- Stream Editor Modal -------------------- */

type StreamEditorModalProps = {
  initial?: StreamItem | null
  prefillUrl?: string
  existingGroups: string[]
  onSave: (payload: StreamPayload, id?: number) => Promise<void>
  onClose: () => void
}

export function StreamEditorModal({
  initial,
  prefillUrl,
  existingGroups,
  onSave,
  onClose,
}: StreamEditorModalProps) {
  const [name, setName] = useState(initial?.name || '')
  const [url, setUrl] = useState(initial?.url || prefillUrl || '')
  const [groupName, setGroupName] = useState(initial?.group_name || 'General')
  const [quality, setQuality] = useState(initial?.quality || 'best')
  const [container, setContainer] = useState<'mkv' | 'mp4' | 'ts'>(initial?.container || 'mkv')
  const [monitor, setMonitor] = useState(initial ? initial.monitor : true)
  const [autoRecord, setAutoRecord] = useState(initial ? initial.auto_record : false)

  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<ProbeResult | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)

  const availableQualities = Array.from(
    new Set([
      'best',
      ...(probeResult?.qualities || initial?.availability?.qualities || []),
      '1080p',
      '720p',
      '480p',
      'worst',
    ])
  )

  const handleProbe = async () => {
    const target = url.trim()
    if (!target) {
      setProbeError('Enter a stream URL first.')
      return
    }
    setProbing(true)
    setProbeError(null)
    setProbeResult(null)
    try {
      const res = await probeUrl(target)
      setProbeResult(res)
      if (!name.trim()) {
        try {
          const parsed = new URL(target)
          const seg = parsed.pathname.split('/').filter(Boolean).pop()
          if (seg) setName(seg.replace(/\.m3u8$/i, ''))
        } catch {
          // ignore
        }
      }
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : 'Compatibility check failed.')
    } finally {
      setProbing(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitError(null)
    setSaving(true)
    try {
      await onSave(
        {
          name: name.trim(),
          url: url.trim(),
          group_name: groupName.trim() || 'General',
          quality,
          container,
          monitor,
          auto_record: autoRecord,
        },
        initial?.id
      )
      onClose()
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to save stream.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4">
      <div className="pb-safe flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl border-t border-[#2a3647] bg-[#10151d] shadow-2xl sm:rounded-md sm:border">
        <div className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-[#334155] sm:hidden" />
        <div className="flex shrink-0 items-center justify-between border-b border-[#222c3a] px-5 py-3.5">
          <div>
            <h3 className="font-display text-base font-semibold text-white">
              {initial ? 'Edit Stream Source' : 'Add Stream Source'}
            </h3>
            <p className="text-xs text-[#7c8da3]">
              Supports Stripchat rooms, direct HLS (.m3u8), and HTTP media feeds
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#7c8da3] hover:bg-[#1a2230] hover:text-white sm:h-8 sm:w-8 sm:rounded"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">Stream URL</label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="url"
                required
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://stripchat.com/channel or https://.../playlist.m3u8"
                className="min-h-[44px] flex-1 rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white placeholder-[#546378] focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
              />
              <button
                type="button"
                disabled={probing}
                onClick={handleProbe}
                className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-3.5 py-2 text-xs font-medium text-[#e6edf5] active:scale-95 hover:border-[#00d4b8] hover:text-[#00d4b8] disabled:opacity-60 sm:min-h-0 sm:rounded sm:px-3"
              >
                {probing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <SearchCheck className="h-3.5 w-3.5" />
                )}
                Check Compatibility
              </button>
            </div>
            {probeResult && (
              <div className="mt-2 flex items-center gap-2 rounded border border-[#00d4b8]/30 bg-[#00d4b8]/10 px-3 py-2 text-xs text-[#67f3de]">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  Compatible stream detected · {probeResult.qualities.join(', ')}
                  {probeResult.resolution ? ` · ${probeResult.resolution}` : ''}
                  {probeResult.bitrate ? ` · ${formatBitrate(probeResult.bitrate)}` : ''}
                </span>
              </div>
            )}
            {probeError && (
              <div className="mt-2 rounded border border-[#f59e0b]/30 bg-[#f59e0b]/10 px-3 py-2 text-xs text-[#fcd34d]">
                {probeError}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">Display Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Studio Feed A"
                className="w-full rounded border border-[#263242] bg-[#0b0f15] px-3 py-2 text-sm text-white placeholder-[#546378] focus:border-[#00d4b8] focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">Group</label>
              <input
                type="text"
                list="stream-group-suggestions"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder="General"
                className="w-full rounded border border-[#263242] bg-[#0b0f15] px-3 py-2 text-sm text-white placeholder-[#546378] focus:border-[#00d4b8] focus:outline-none"
              />
              <datalist id="stream-group-suggestions">
                {Array.from(new Set(['General', ...existingGroups])).map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                Preferred Quality
              </label>
              <StudioSelect
                size="md"
                value={quality}
                options={availableQualities}
                onChange={setQuality}
                ariaLabel="Preferred quality"
              />
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                Recording Container
              </label>
              <StudioSelect
                size="md"
                value={container}
                options={[
                  { value: 'mkv', label: 'MKV (Crash-safe Matroska)' },
                  { value: 'mp4', label: 'MP4 (Faststart broad playback)' },
                  { value: 'ts', label: 'TS (Raw MPEG transport stream)' },
                ]}
                onChange={(val) => setContainer(val as 'mkv' | 'mp4' | 'ts')}
                ariaLabel="Recording container"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 border-t border-[#1d2633] pt-3 sm:grid-cols-2">
            <label className="flex cursor-pointer items-start gap-2.5 rounded border border-[#222c3a] bg-[#0c1017] p-3 hover:border-[#334155]">
              <input
                type="checkbox"
                checked={monitor}
                onChange={(e) => setMonitor(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-[#334155] accent-[#00d4b8]"
              />
              <div>
                <div className="text-xs font-medium text-white">Monitor availability</div>
                <div className="text-[11px] text-[#7c8da3]">
                  Periodically probe live/offline status in background
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded border border-[#222c3a] bg-[#0c1017] p-3 hover:border-[#334155]">
              <input
                type="checkbox"
                checked={autoRecord}
                onChange={(e) => setAutoRecord(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-[#334155] accent-[#00d4b8]"
              />
              <div>
                <div className="text-xs font-medium text-white">Auto-record when live</div>
                <div className="text-[11px] text-[#7c8da3]">
                  Start FFmpeg capture automatically upon detection
                </div>
              </div>
            </label>
          </div>

          {submitError && (
            <div className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-3 py-2 text-xs text-[#fda4af]">
              {submitError}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2 border-t border-[#222c3a] pt-3.5 sm:flex sm:items-center sm:justify-end">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-lg border border-[#2a3647] bg-[#161d27] px-4 py-2 text-xs font-medium text-[#cbd5e1] active:scale-95 hover:bg-[#1e2736] sm:min-h-0 sm:rounded"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg bg-[#00d4b8] px-4 py-2 text-xs font-semibold text-[#051412] active:scale-95 hover:bg-[#19e6cb] disabled:opacity-60 sm:min-h-0 sm:rounded"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {initial ? 'Save Changes' : 'Add Source'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/* -------------------- Stream Detail / Studio Monitor Modal -------------------- */

type StreamDetailModalProps = {
  stream: StreamItem
  initialMode?: 'preview' | 'timeshift'
  busyAction: string | null
  gstreamerReady?: boolean
  gstreamerMissing?: string | null
  onClose: () => void
  onStartRecord: (stream: StreamItem) => void
  onStopRecord: (stream: StreamItem) => void
  onStartPreview: (stream: StreamItem) => void
  onStopPreview: (stream: StreamItem) => void
  onStartTimeShift: (stream: StreamItem) => void
  onStopTimeShift: (stream: StreamItem) => void
  onProbe: (stream: StreamItem) => void
  onEdit: (stream: StreamItem) => void
  onRequestDelete: (stream: StreamItem) => void
  onNotice?: (kind: 'info' | 'success' | 'error', msg: string) => void
}

export function StreamDetailModal({
  stream,
  initialMode = 'preview',
  busyAction,
  gstreamerReady = true,
  gstreamerMissing,
  onClose,
  onStartRecord,
  onStopRecord,
  onStartPreview,
  onStopPreview,
  onStartTimeShift,
  onStopTimeShift,
  onProbe,
  onEdit,
  onRequestDelete,
  onNotice,
}: StreamDetailModalProps) {
  const [mode, setMode] = useState<'preview' | 'timeshift'>(initialMode)
  const isRecording = isRecordingActiveState(stream.session?.state)
  const isPreviewRunning = Boolean(stream.preview && stream.preview.state !== 'error')
  const isTimeShiftRunning = Boolean(stream.timeshift)

  const handleClose = () => {
    if (stream.timeshift) {
      onStopTimeShift(stream)
    }
    onClose()
  }

  const switchToPreview = () => {
    setMode('preview')
    if (stream.timeshift) onStopTimeShift(stream)
    if (!stream.preview) onStartPreview(stream)
  }

  const switchToTimeShift = () => {
    setMode('timeshift')
    if (!stream.timeshift) onStartTimeShift(stream)
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 p-0 sm:items-center sm:p-4">
      <div className="pb-safe flex max-h-[94dvh] w-full max-w-5xl flex-col overflow-hidden rounded-t-2xl border-t border-[#2a3647] bg-[#10151d] shadow-2xl sm:max-h-[92vh] sm:rounded-md sm:border">
        <div className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-[#334155] sm:hidden" />
        {/* Header */}
        <div className="flex flex-col gap-2.5 border-b border-[#222c3a] px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5 sm:py-3.5">
          <div className="flex items-start justify-between gap-2 min-w-0">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <h3 className="truncate font-display text-base font-bold text-white">
                  {stream.name}
                </h3>
                <span className="text-xs text-[#7c8da3]">
                  {stream.group_name} · {stream.quality} · {stream.container.toUpperCase()}
                </span>
              </div>
              <p className="mt-0.5 truncate font-mono text-[11px] text-[#64748b]">{stream.url}</p>
            </div>
            <button
              type="button"
              onClick={handleClose}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[#7c8da3] hover:bg-[#1a2230] hover:text-white sm:hidden"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <div className="grid flex-1 grid-cols-2 rounded-lg border border-[#222c3a] bg-[#0b0f15] p-0.5 sm:flex sm:flex-initial sm:rounded">
              <button
                type="button"
                onClick={switchToPreview}
                className={`inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors sm:min-h-0 sm:rounded ${
                  mode === 'preview'
                    ? 'bg-[#1c2635] text-[#00d4b8]'
                    : 'text-[#8b9bb0] hover:text-white'
                }`}
              >
                <Tv className="h-3.5 w-3.5" />
                Live Preview
              </button>
              <button
                type="button"
                onClick={switchToTimeShift}
                className={`inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors sm:min-h-0 sm:rounded ${
                  mode === 'timeshift'
                    ? 'bg-[#1c2635] text-[#00d4b8]'
                    : 'text-[#8b9bb0] hover:text-white'
                }`}
              >
                <History className="h-3.5 w-3.5" />
                Time-Shift
              </button>
            </div>

            <button
              type="button"
              onClick={handleClose}
              className="hidden rounded p-1.5 text-[#7c8da3] hover:bg-[#1a2230] hover:text-white sm:inline-flex"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {mode === 'preview' ? (
            <div className="space-y-2.5">
              <VideoPreview
                src={stream.preview?.url || ''}
                active={stream.preview?.state === 'playing' || stream.preview?.state === 'starting'}
                title={stream.name}
                muted={false}
                gstreamerReady={gstreamerReady}
                gstreamerMissing={gstreamerMissing}
                statusText={
                  stream.preview?.state === 'starting'
                    ? 'Opening direct HLS feed…'
                    : 'Connecting preview…'
                }
                errorText={stream.preview?.error}
                onRetry={() => onStartPreview(stream)}
                onNotice={onNotice}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[#8b9bb0]">
                  Independent live monitor · Does not affect active recordings
                </span>
                <div className="flex items-center gap-2">
                  {isPreviewRunning ? (
                    <button
                      type="button"
                      onClick={() => onStopPreview(stream)}
                      className="rounded border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs font-medium text-[#cbd5e1] hover:border-[#f43f5e]/50 hover:text-[#fda4af]"
                    >
                      Stop Preview
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyAction === `preview-${stream.id}`}
                      onClick={() => onStartPreview(stream)}
                      className="inline-flex items-center gap-1.5 rounded bg-[#00d4b8] px-3 py-1.5 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
                    >
                      <Tv className="h-3.5 w-3.5" />
                      Start Live Preview
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {stream.timeshift ? (
                <TimeShiftPlayer
                  session={stream.timeshift}
                  title={`${stream.name} (Time-Shift)`}
                  gstreamerReady={gstreamerReady}
                  gstreamerMissing={gstreamerMissing}
                  onRestart={() => onStartTimeShift(stream)}
                  onNotice={onNotice}
                />
              ) : (
                <div className="flex aspect-video flex-col items-center justify-center gap-3 rounded-md border border-[#222c3a] bg-[#070a0f] text-center">
                  <History className="h-7 w-7 text-[#5c6c82]" />
                  <div>
                    <div className="text-sm font-medium text-white">Time-Shift Buffer Idle</div>
                    <p className="mt-1 max-w-md text-xs text-[#7c8da3]">
                      Capture a temporary bounded HLS ring buffer to pause, rewind, and scrub live
                      feeds independently from permanent recordings.
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busyAction === `timeshift-${stream.id}`}
                    onClick={() => onStartTimeShift(stream)}
                    className="inline-flex items-center gap-1.5 rounded bg-[#00d4b8] px-3.5 py-2 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
                  >
                    <History className="h-3.5 w-3.5" />
                    Start Time-Shift Buffer
                  </button>
                </div>
              )}

              {isTimeShiftRunning && (
                <div className="flex items-center justify-end">
                  <button
                    type="button"
                    onClick={() => onStopTimeShift(stream)}
                    className="rounded border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs font-medium text-[#cbd5e1] hover:border-[#f43f5e]/50 hover:text-[#fda4af]"
                  >
                    Close Time-Shift &amp; Clear Buffer
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Independent Recording Pipeline Strip */}
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-md border border-[#222c3a] bg-[#0c1017] px-4 py-3">
            <div className="flex flex-wrap items-center gap-5">
              <div>
                <div className="text-[11px] text-[#7c8da3]">Recording Pipeline</div>
                <div className="mt-0.5 flex items-center gap-2 text-sm font-semibold text-white">
                  {isRecording ? (
                    stream.session?.state === 'reconnecting' ? (
                      <>
                        <span className="h-2 w-2 animate-pulse rounded-full bg-[#f59e0b]" />
                        <span className="text-[#fbbf24]">
                          Reconnecting ({stream.session.retry_count || 1}/5)
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="h-2 w-2 animate-pulse rounded-full bg-[#f43f5e]" />
                        <span className="capitalize">{stream.session?.state}</span>
                      </>
                    )
                  ) : (
                    <>
                      <span className="h-2 w-2 rounded-full bg-[#475569]" />
                      <span className="text-[#9aa8bc]">Idle</span>
                    </>
                  )}
                </div>
              </div>

              {stream.session && (
                <>
                  <div className="h-7 w-px bg-[#222c3a]" />
                  <div>
                    <div className="text-[11px] text-[#7c8da3]">Duration</div>
                    <div className="font-mono text-sm tabular-nums text-white">
                      {formatDuration(stream.session.duration)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-[#7c8da3]">Written</div>
                    <div className="font-mono text-sm tabular-nums text-white">
                      {formatBytes(stream.session.file_size)}
                    </div>
                  </div>
                  {stream.session.resolution && (
                    <div>
                      <div className="text-[11px] text-[#7c8da3]">Video</div>
                      <div className="font-mono text-sm tabular-nums text-white">
                        {stream.session.resolution}
                      </div>
                    </div>
                  )}
                  {stream.session.bitrate && (
                    <div>
                      <div className="text-[11px] text-[#7c8da3]">Bitrate</div>
                      <div className="font-mono text-sm tabular-nums text-white">
                        {formatBitrate(stream.session.bitrate)}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="flex w-full items-center gap-2 sm:w-auto">
              {isRecording ? (
                <button
                  type="button"
                  disabled={busyAction === `stop-${stream.id}`}
                  onClick={() => onStopRecord(stream)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#f43f5e] px-3.5 py-2 text-xs font-semibold text-white active:scale-95 hover:bg-[#e11d48] disabled:opacity-60 sm:min-h-0 sm:w-auto sm:rounded"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  Stop Recording
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busyAction === `rec-${stream.id}`}
                  onClick={() => onStartRecord(stream)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#f43f5e] px-3.5 py-2 text-xs font-semibold text-white active:scale-95 hover:bg-[#e11d48] disabled:opacity-60 sm:min-h-0 sm:w-auto sm:rounded"
                >
                  <Circle className="h-3.5 w-3.5 fill-current" />
                  Start Recording
                </button>
              )}
            </div>
          </div>

          {/* Source Actions & Availability */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#222c3a] pt-3 text-xs">
            <div className="flex flex-wrap items-center gap-3 text-[#8b9bb0]">
              <span className="inline-flex items-center gap-1.5">
                <Radio
                  className={`h-3.5 w-3.5 ${
                    stream.availability.state === 'live'
                      ? 'text-[#00d4b8]'
                      : stream.availability.state === 'offline'
                        ? 'text-[#64748b]'
                        : 'text-[#f59e0b]'
                  }`}
                />
                Source status:{' '}
                <strong className="font-medium capitalize text-[#e6edf5]">
                  {stream.availability.state}
                </strong>
              </span>
              {stream.availability.qualities.length > 0 && (
                <span>Qualities: {stream.availability.qualities.join(', ')}</span>
              )}
              {stream.availability.error && (
                <span className="text-[#fbbf24]">{stream.availability.error}</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={busyAction === `probe-${stream.id}`}
                onClick={() => onProbe(stream)}
                className="inline-flex items-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1.5 text-xs text-[#cbd5e1] hover:border-[#00d4b8] hover:text-white"
              >
                <SearchCheck className="h-3.5 w-3.5" />
                Probe
              </button>
              <button
                type="button"
                onClick={() => onEdit(stream)}
                className="inline-flex items-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1.5 text-xs text-[#cbd5e1] hover:text-white"
              >
                <Pencil className="h-3.5 w-3.5" />
                Edit
              </button>
              {isTauriRuntime() ? (
                <button
                  type="button"
                  onClick={() => void openExternalBrowser(stream.url)}
                  className="inline-flex items-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1.5 text-xs text-[#cbd5e1] hover:text-white"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open URL
                </button>
              ) : (
                <a
                  href={stream.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1.5 text-xs text-[#cbd5e1] hover:text-white"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open URL
                </a>
              )}
              <button
                type="button"
                disabled={isRecording}
                onClick={() => onRequestDelete(stream)}
                className="inline-flex items-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1.5 text-xs text-[#fda4af] hover:border-[#f43f5e]/50 hover:bg-[#f43f5e]/10 disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Remove
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

/* -------------------- Recording Player Modal -------------------- */

type RecordingPlayerModalProps = {
  recording: RecordingItem
  gstreamerReady?: boolean
  gstreamerMissing?: string | null
  onClose: () => void
  onResumeUpdated: () => void
  onNotice?: (kind: 'info' | 'success' | 'error', msg: string) => void
}

export function RecordingPlayerModal({
  recording,
  gstreamerReady = true,
  gstreamerMissing,
  onClose,
  onResumeUpdated,
  onNotice,
}: RecordingPlayerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [speed, setSpeed] = useState(1)
  const [resumedFrom, setResumedFrom] = useState<number | null>(null)
  const [forceEmbedded, setForceEmbedded] = useState(false)
  const src = recordingFileUrl(recording.id)
  const blockedByGstreamer = !gstreamerReady && !forceEmbedded

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.playbackRate = speed
  }, [speed])

  const handleLoadedMetadata = () => {
    const video = videoRef.current
    if (!video) return
    const saved = loadResumeMap()[recording.id]
    if (saved && saved.time > 3 && (!video.duration || saved.time < video.duration - 4)) {
      video.currentTime = saved.time
      setResumedFrom(saved.time)
    }
  }

  const handleTimeUpdate = () => {
    const video = videoRef.current
    if (!video) return
    saveResumePosition(recording.id, video.currentTime || 0, video.duration || 0)
  }

  const handleClose = () => {
    const video = videoRef.current
    if (video) {
      saveResumePosition(recording.id, video.currentTime || 0, video.duration || 0)
      onResumeUpdated()
    }
    onClose()
  }

  const handleExternalPlay = async () => {
    try {
      const player = await openInExternalPlayer(recording.path || src, recording.stream_name)
      onNotice?.('success', `Opened recording in ${player}`)
    } catch (err) {
      onNotice?.(
        'error',
        err instanceof Error ? err.message : 'Could not launch external player.'
      )
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/80 p-0 sm:items-center sm:p-4">
      <div className="pb-safe w-full max-w-4xl overflow-hidden rounded-t-2xl border-t border-[#2a3647] bg-[#10151d] shadow-2xl sm:rounded-md sm:border">
        <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-[#334155] sm:hidden" />
        <div className="flex items-center justify-between gap-3 border-b border-[#222c3a] px-4 py-3 sm:px-5 sm:py-3.5">
          <div className="min-w-0">
            <h3 className="truncate font-display text-base font-semibold text-white">
              {recording.stream_name}
            </h3>
            <p className="text-xs text-[#7c8da3]">
              {recording.format.toUpperCase()} · {formatBytes(recording.file_size)} ·{' '}
              {formatDateTime(recording.started_at)}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {isTauriRuntime() && recording.exists && (
              <button
                type="button"
                onClick={() => void openPath(recording.path)}
                className="inline-flex items-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1.5 text-xs text-[#cbd5e1] hover:text-white"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                Open in System Player
              </button>
            )}
            <button
              type="button"
              onClick={handleClose}
              className="rounded p-1.5 text-[#7c8da3] hover:bg-[#1a2230] hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="bg-black">
          {blockedByGstreamer ? (
            <div className="flex aspect-video flex-col items-center justify-center gap-3 bg-[#080c12] px-6 text-center">
              <AlertTriangle className="h-6 w-6 text-[#f59e0b]" />
              <div className="space-y-1">
                <div className="font-display text-sm font-semibold text-white">
                  Embedded WebView playback paused — missing GStreamer audio plugin
                </div>
                <p className="mx-auto max-w-md text-xs leading-relaxed text-[#9aa8bc]">
                  {gstreamerMissing || 'GStreamer element autoaudiosink not found.'} Install{' '}
                  <span className="font-mono text-[#e6edf5]">gst-plugins-good</span> to play inside
                  the app window, or open the recording directly in your desktop player.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {isTauriRuntime() && (
                  <button
                    type="button"
                    onClick={() => void handleExternalPlay()}
                    className="inline-flex items-center gap-1.5 rounded bg-[#00d4b8] px-3.5 py-2 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    Play in External Player
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setForceEmbedded(true)}
                  className="rounded border border-[#2a3647] bg-[#161d27] px-3.5 py-2 text-xs text-[#cbd5e1] hover:text-white"
                >
                  Try Embedded Anyway
                </button>
              </div>
            </div>
          ) : (
            <video
              ref={videoRef}
              src={src}
              controls
              autoPlay
              playsInline
              onLoadedMetadata={handleLoadedMetadata}
              onTimeUpdate={handleTimeUpdate}
              className="aspect-video w-full bg-black"
            />
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#222c3a] bg-[#0d1219] px-5 py-2.5 text-xs text-[#8b9bb0]">
          <div className="flex items-center gap-2">
            {resumedFrom !== null && (
              <span className="inline-flex items-center gap-1 text-[#00d4b8]">
                <Clock className="h-3.5 w-3.5" />
                Resumed from {formatDuration(resumedFrom)}
              </span>
            )}
            <span className="truncate font-mono text-[11px] text-[#64748b]">{recording.path}</span>
          </div>
          <div className="flex items-center gap-1">
            {[0.5, 1, 1.25, 1.5, 2].map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setSpeed(r)}
                className={`rounded px-2 py-0.5 font-mono text-[11px] ${
                  speed === r
                    ? 'bg-[#222c3a] text-[#00d4b8] font-medium'
                    : 'text-[#8b9bb0] hover:text-white'
                }`}
              >
                {r}×
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
