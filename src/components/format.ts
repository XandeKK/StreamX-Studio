export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return [h, m, r].map((v) => String(v).padStart(2, '0')).join(':')
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let value = bytes
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx++
  }
  return `${value >= 100 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`
}

export function formatRate(bps: number): string {
  if (!bps || bps <= 0) return '0 KB/s'
  const kbps = bps / 1024
  if (kbps < 1024) return `${kbps.toFixed(0)} KB/s`
  return `${(kbps / 1024).toFixed(1)} MB/s`
}

export function formatBitrate(bps?: number | null): string {
  if (!bps || bps <= 0) return '—'
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`
  return `${Math.round(bps / 1000)} kbps`
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const normalized = iso.endsWith('Z') || iso.includes('+') ? iso : `${iso}Z`
  const d = new Date(normalized)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, {
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function isRecordingActiveState(state?: string | null): boolean {
  return Boolean(
    state && ['starting', 'connecting', 'recording', 'reconnecting', 'finalizing'].includes(state)
  )
}

const RESUME_KEY = 'streamx_playback_resume_v1'

export type ResumeEntry = {
  time: number
  duration: number
  updatedAt: number
}

export function loadResumeMap(): Record<number, ResumeEntry> {
  try {
    const raw = localStorage.getItem(RESUME_KEY)
    if (!raw) return {}
    return JSON.parse(raw) as Record<number, ResumeEntry>
  } catch {
    return {}
  }
}

export function saveResumePosition(recordingId: number, time: number, duration: number): void {
  try {
    const map = loadResumeMap()
    if (duration > 0 && time / duration > 0.96) {
      delete map[recordingId]
    } else if (time > 3) {
      map[recordingId] = { time, duration, updatedAt: Date.now() }
    }
    localStorage.setItem(RESUME_KEY, JSON.stringify(map))
  } catch {
    // Ignore storage quota errors
  }
}

export function clearResumePosition(recordingId: number): void {
  try {
    const map = loadResumeMap()
    delete map[recordingId]
    localStorage.setItem(RESUME_KEY, JSON.stringify(map))
  } catch {
    // Ignore
  }
}
