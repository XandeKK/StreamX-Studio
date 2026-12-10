export type RecordingSession = {
  recording_id: number
  stream_id: number
  state: string
  duration: number
  file_size: number
  path: string
  error: string | null
  retry_count: number
  name: string
  url: string
  resolution: string | null
  bitrate: number | null
}

export type AvailabilityInfo = {
  state: string
  qualities: string[]
  error: string | null
}

export type PreviewInfo = {
  state: string
  url: string
  error: string | null
  started_at: number
}

export type PlaybackSession = {
  session_id: string
  stream_id: number
  state: string
  error: string | null
  url: string
  started_at: number
  buffer_minutes: number
  buffer_seconds: number
  storage_bytes: number
}

export type StreamItem = {
  id: number
  name: string
  url: string
  group_name: string
  quality: string
  container: 'mkv' | 'mp4' | 'ts'
  auto_record: boolean
  monitor: boolean
  created_at: string
  session: RecordingSession | null
  availability: AvailabilityInfo
  preview: PreviewInfo | null
  timeshift: PlaybackSession | null
}

export type StreamPayload = {
  name: string
  url: string
  group_name: string
  quality: string
  container: 'mkv' | 'mp4' | 'ts'
  auto_record: boolean
  monitor: boolean
}

export type RecordingItem = {
  id: number
  stream_id: number | null
  stream_name: string
  path: string
  format: string
  started_at: string
  ended_at: string | null
  status: string
  error: string | null
  exists: boolean
  file_size: number
  progress?: RecordingSession
}

export type SystemInfo = {
  cpu: number
  ram: number
  network_bps: number
  disk: {
    free: number
    total: number
    low: boolean
  }
}

export type Settings = {
  recording_dir: string
  max_recordings: string
  retry_seconds: string
  monitor_seconds: string
  low_disk_gb: string
  segment_minutes: string
  timeshift_buffer_minutes: string
  timeshift_max_storage_gb: string
  timeshift_min_free_gb: string
  preview_transcode: string
}

export type HealthInfo = {
  ok: boolean
  streamlink: {
    installed: boolean
    version: string | null
  }
  ffmpeg: boolean
  ffprobe: boolean
  gstreamer_ready?: boolean
  gstreamer_missing?: string | null
}

export type DiagnosticsInfo = {
  runtime: string
  streamlink: {
    installed: boolean
    version: string | null
  }
  ffmpeg: string | null
  ffprobe: string | null
  gstreamer_ready?: boolean
  gstreamer_missing?: string | null
  database: string
  recording_dir: string
}

export type ProbeResult = {
  ok: boolean
  qualities: string[]
  resolution?: string | null
  bitrate?: number | null
}

export type LogEntry = {
  id: number
  at: string
  level: string
  message: string
}

export type NavSection =
  | 'overview'
  | 'monitors'
  | 'recordings'
  | 'library'
  | 'streams'
  | 'browser'
  | 'logs'
  | 'settings'
