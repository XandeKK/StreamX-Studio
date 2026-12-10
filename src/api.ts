import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  DiagnosticsInfo,
  HealthInfo,
  LogEntry,
  PlaybackSession,
  PreviewInfo,
  ProbeResult,
  RecordingItem,
  RecordingSession,
  Settings,
  StreamItem,
  StreamPayload,
  SystemInfo,
} from './types'

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

let cachedMediaBase = ''

export async function initMediaBase(): Promise<string> {
  if (!isTauriRuntime()) {
    cachedMediaBase = ''
    return ''
  }
  if (!cachedMediaBase) {
    try {
      cachedMediaBase = await invoke<string>('get_media_base_url')
    } catch {
      cachedMediaBase = ''
    }
  }
  return cachedMediaBase
}

export function mediaUrl(rawUrl: string): string {
  if (!rawUrl) return ''
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl
  if (isTauriRuntime() && cachedMediaBase) {
    return `${cachedMediaBase}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`
  }
  return rawUrl
}

export function recordingFileUrl(id: number): string {
  if (isTauriRuntime() && cachedMediaBase) {
    return `${cachedMediaBase}/api/recordings/${id}/file`
  }
  return `/api/recordings/${id}/file`
}

async function httpRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  })
  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  if (!res.ok) {
    const detail =
      parsed && typeof parsed === 'object' && 'detail' in parsed
        ? String((parsed as { detail: unknown }).detail)
        : text || `Request failed (HTTP ${res.status})`
    throw new Error(detail)
  }
  return parsed as T
}

function normalizeError(err: unknown): Error {
  if (err instanceof Error) return err
  return new Error(typeof err === 'string' ? err : 'Unexpected error')
}

async function tauriCall<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (err) {
    throw normalizeError(err)
  }
}

export async function getHealth(): Promise<HealthInfo> {
  if (isTauriRuntime()) return tauriCall<HealthInfo>('get_health')
  return httpRequest<HealthInfo>('/health')
}

export async function getDiagnostics(): Promise<DiagnosticsInfo> {
  if (isTauriRuntime()) return tauriCall<DiagnosticsInfo>('get_diagnostics')
  return httpRequest<DiagnosticsInfo>('/api/diagnostics')
}

export async function getSystemInfo(): Promise<SystemInfo> {
  if (isTauriRuntime()) return tauriCall<SystemInfo>('get_system_info')
  return httpRequest<SystemInfo>('/api/system')
}

export async function listStreams(): Promise<StreamItem[]> {
  if (isTauriRuntime()) return tauriCall<StreamItem[]>('list_streams')
  return httpRequest<StreamItem[]>('/api/streams')
}

export async function createStream(payload: StreamPayload): Promise<StreamItem> {
  if (isTauriRuntime()) return tauriCall<StreamItem>('create_stream', { payload })
  return httpRequest<StreamItem>('/api/streams', {
    method: 'POST',
    body: JSON.stringify(payload),
  })
}

export async function updateStream(id: number, payload: StreamPayload): Promise<StreamItem> {
  if (isTauriRuntime()) return tauriCall<StreamItem>('update_stream', { id, payload })
  return httpRequest<StreamItem>(`/api/streams/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

export async function deleteStream(id: number): Promise<{ ok: boolean }> {
  if (isTauriRuntime()) return tauriCall<{ ok: boolean }>('delete_stream', { id })
  return httpRequest<{ ok: boolean }>(`/api/streams/${id}`, { method: 'DELETE' })
}

export async function probeUrl(url: string): Promise<ProbeResult> {
  if (isTauriRuntime()) return tauriCall<ProbeResult>('probe_url', { url })
  return httpRequest<ProbeResult>('/api/probe', {
    method: 'POST',
    body: JSON.stringify({ url }),
  })
}

export async function probeStream(id: number): Promise<ProbeResult> {
  if (isTauriRuntime()) return tauriCall<ProbeResult>('probe_stream', { id })
  return httpRequest<ProbeResult>(`/api/streams/${id}/probe`, { method: 'POST' })
}

export async function startRecording(id: number): Promise<RecordingSession> {
  if (isTauriRuntime()) return tauriCall<RecordingSession>('start_recording', { id })
  return httpRequest<RecordingSession>(`/api/streams/${id}/record`, { method: 'POST' })
}

export async function stopRecording(id: number): Promise<{ ok: boolean; state?: string }> {
  if (isTauriRuntime()) return tauriCall<{ ok: boolean; state?: string }>('stop_recording', { id })
  return httpRequest<{ ok: boolean; state?: string }>(`/api/streams/${id}/stop`, { method: 'POST' })
}

export async function startPreview(id: number): Promise<PreviewInfo> {
  if (isTauriRuntime()) return tauriCall<PreviewInfo>('start_preview', { id })
  return httpRequest<PreviewInfo>(`/api/streams/${id}/preview`, { method: 'POST' })
}

export async function stopPreview(id: number): Promise<{ ok: boolean }> {
  if (isTauriRuntime()) return tauriCall<{ ok: boolean }>('stop_preview', { id })
  return httpRequest<{ ok: boolean }>(`/api/streams/${id}/preview`, { method: 'DELETE' })
}

export async function startTimeShift(id: number): Promise<PlaybackSession> {
  if (isTauriRuntime()) return tauriCall<PlaybackSession>('start_timeshift', { id })
  return httpRequest<PlaybackSession>(`/api/streams/${id}/timeshift`, { method: 'POST' })
}

export async function stopTimeShift(id: number): Promise<{ ok: boolean }> {
  if (isTauriRuntime()) return tauriCall<{ ok: boolean }>('stop_timeshift', { id })
  return httpRequest<{ ok: boolean }>(`/api/streams/${id}/timeshift`, { method: 'DELETE' })
}

export async function listRecordings(): Promise<RecordingItem[]> {
  if (isTauriRuntime()) return tauriCall<RecordingItem[]>('list_recordings')
  return httpRequest<RecordingItem[]>('/api/recordings')
}

export async function deleteRecording(id: number): Promise<{ ok: boolean }> {
  if (isTauriRuntime()) return tauriCall<{ ok: boolean }>('delete_recording', { id })
  return httpRequest<{ ok: boolean }>(`/api/recordings/${id}`, { method: 'DELETE' })
}

export async function getSettings(): Promise<Settings> {
  if (isTauriRuntime()) return tauriCall<Settings>('get_settings')
  return httpRequest<Settings>('/api/settings')
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  if (isTauriRuntime()) return tauriCall<Settings>('save_settings', { patch })
  return httpRequest<Settings>('/api/settings', {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export async function listLogs(): Promise<LogEntry[]> {
  if (isTauriRuntime()) return tauriCall<LogEntry[]>('list_logs')
  return httpRequest<LogEntry[]>('/api/logs')
}

export async function openPath(targetPath: string): Promise<boolean> {
  if (isTauriRuntime()) {
    await tauriCall('open_path', { path: targetPath })
    return true
  }
  return false
}

export async function openExternalBrowser(url: string): Promise<boolean> {
  if (isTauriRuntime()) {
    await tauriCall('open_external_browser', { url })
    return true
  }
  return false
}

export async function openInExternalPlayer(url: string, title?: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error('External desktop player is available in the Tauri desktop app.')
  }
  return tauriCall<string>('open_in_external_player', { url, title: title || null })
}

export type StudioEventHandlers = {
  onSnapshot?: (data: {
    streams?: StreamItem[]
    system?: SystemInfo
    recordings?: RecordingItem[]
  }) => void
  onSystem?: (system: SystemInfo) => void
  onRecording?: (session: RecordingSession) => void
  onRecordingFinished?: (session: RecordingSession) => void
  onStreamStatus?: (payload: { stream_id?: number }) => void
}

export function subscribeEvents(handlers: StudioEventHandlers): () => void {
  if (isTauriRuntime()) {
    const unlisteners: UnlistenFn[] = []
    let active = true

    void Promise.all([
      listen<SystemInfo>('streamx://system', (e) => handlers.onSystem?.(e.payload)),
      listen<RecordingSession>('streamx://recording', (e) => handlers.onRecording?.(e.payload)),
      listen<RecordingSession>('streamx://recording-finished', (e) =>
        handlers.onRecordingFinished?.(e.payload)
      ),
      listen<{ stream_id?: number }>('streamx://stream-status', (e) =>
        handlers.onStreamStatus?.(e.payload)
      ),
    ]).then((fns) => {
      if (!active) {
        fns.forEach((fn) => fn())
      } else {
        unlisteners.push(...fns)
      }
    })

    return () => {
      active = false
      unlisteners.forEach((fn) => fn())
    }
  }

  let closed = false
  let ws: WebSocket | null = null
  let reconnectTimer: number | null = null

  const connect = () => {
    if (closed) return
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${protocol}//${window.location.host}/ws`
    ws = new WebSocket(wsUrl)
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { event?: string; data?: any }
        if (msg.event === 'snapshot' && msg.data) handlers.onSnapshot?.(msg.data)
        else if (msg.event === 'system' && msg.data) handlers.onSystem?.(msg.data)
        else if (msg.event === 'recording' && msg.data) handlers.onRecording?.(msg.data)
        else if (msg.event === 'recording-finished' && msg.data)
          handlers.onRecordingFinished?.(msg.data)
        else if (msg.event === 'stream-status' && msg.data) handlers.onStreamStatus?.(msg.data)
      } catch {
        // Ignore malformed event packets
      }
    }
    ws.onclose = () => {
      if (!closed) {
        reconnectTimer = window.setTimeout(connect, 2500)
      }
    }
    ws.onerror = () => {
      ws?.close()
    }
  }

  connect()

  return () => {
    closed = true
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer)
    ws?.close()
  }
}
