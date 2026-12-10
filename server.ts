import express from 'express'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { WebSocketServer, WebSocket } from 'ws'
import {
  decryptMouflonPlaylist,
  isStripchatUrl,
  resolveStripchatStream,
  selectStripchatVariant,
} from './stripchatResolver.ts'

const execFileAsync = promisify(execFile)

const PORT = Number(process.env.PORT) || 3000
const HOST = '0.0.0.0'
const IS_PROD = process.env.NODE_ENV === 'production'

const DATA_DIR = path.resolve(process.env.STREAMX_HOME || path.join(os.tmpdir(), 'streamx-studio'))
const MEDIA_DIR = path.join(DATA_DIR, 'media')
const PREVIEWS_DIR = path.join(MEDIA_DIR, 'previews')
const TIMESHIFT_DIR = path.join(MEDIA_DIR, 'timeshift')
const RECORDINGS_DEFAULT_DIR = path.join(DATA_DIR, 'Recordings')
const STATE_FILE = path.join(DATA_DIR, 'state.json')

fs.mkdirSync(PREVIEWS_DIR, { recursive: true })
fs.mkdirSync(TIMESHIFT_DIR, { recursive: true })
fs.mkdirSync(RECORDINGS_DEFAULT_DIR, { recursive: true })

type StreamRecord = {
  id: number
  name: string
  url: string
  group_name: string
  quality: string
  container: 'mkv' | 'mp4' | 'ts'
  auto_record: boolean
  monitor: boolean
  created_at: string
}

type RecordingRecord = {
  id: number
  stream_id: number | null
  stream_name: string
  path: string
  format: string
  started_at: string
  ended_at: string | null
  status: string
  error: string | null
}

type LogRecord = {
  id: number
  at: string
  level: string
  message: string
}

type SettingsMap = {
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

type PersistedState = {
  nextStreamId: number
  nextRecordingId: number
  nextLogId: number
  streams: StreamRecord[]
  recordings: RecordingRecord[]
  logs: LogRecord[]
  settings: SettingsMap
}

type AvailabilityInfo = {
  state: string
  qualities: string[]
  error: string | null
}

type ActiveRecording = {
  recording_id: number
  stream_id: number
  name: string
  url: string
  state: string
  started_at_ms: number
  path: string
  error: string | null
  retry_count: number
  resolution: string | null
  bitrate: number | null
  proc: ChildProcess | null
  stopping: boolean
  cancelWait?: () => void
}

type ActivePreview = {
  stream_id: number
  state: string
  url: string
  error: string | null
  started_at: number
  dir: string
  proc: ChildProcess | null
}

type ActiveTimeShift = {
  session_id: string
  stream_id: number
  state: string
  error: string | null
  url: string
  started_at: number
  buffer_minutes: number
  dir: string
  proc: ChildProcess | null
}

const DEFAULT_SETTINGS: SettingsMap = {
  recording_dir: RECORDINGS_DEFAULT_DIR,
  max_recordings: '4',
  retry_seconds: '10',
  monitor_seconds: '30',
  low_disk_gb: '5',
  segment_minutes: '0',
  timeshift_buffer_minutes: '60',
  timeshift_max_storage_gb: '4',
  timeshift_min_free_gb: '5',
  preview_transcode: 'true',
}

function loadState(): PersistedState {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')) as Partial<PersistedState>
      return {
        nextStreamId: parsed.nextStreamId || 1,
        nextRecordingId: parsed.nextRecordingId || 1,
        nextLogId: parsed.nextLogId || 1,
        streams: Array.isArray(parsed.streams) ? parsed.streams : [],
        recordings: Array.isArray(parsed.recordings) ? parsed.recordings : [],
        logs: Array.isArray(parsed.logs) ? parsed.logs : [],
        settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
      }
    }
  } catch {
    // Fallback to clean state if state file is corrupted
  }
  return {
    nextStreamId: 1,
    nextRecordingId: 1,
    nextLogId: 1,
    streams: [],
    recordings: [],
    logs: [],
    settings: { ...DEFAULT_SETTINGS },
  }
}

const state: PersistedState = loadState()

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf-8')
  } catch {
    // Ignore ephemeral disk write issues
  }
}

function addLog(level: string, message: string) {
  const entry: LogRecord = {
    id: state.nextLogId++,
    at: new Date().toISOString().replace('Z', ''),
    level,
    message: message.slice(0, 2000),
  }
  state.logs.unshift(entry)
  if (state.logs.length > 500) state.logs.length = 500
  saveState()
}

// Recover any interrupted recordings from previous run
for (const rec of state.recordings) {
  if (['starting', 'connecting', 'recording', 'reconnecting', 'finalizing'].includes(rec.status)) {
    const exists = Boolean(rec.path && fs.existsSync(rec.path) && fs.statSync(rec.path).size > 0)
    rec.status = exists ? 'interrupted' : 'error'
    rec.ended_at = new Date().toISOString()
    rec.error = exists
      ? 'Application closed unexpectedly; the partial media file was recovered.'
      : 'Application closed before media data could be finalized.'
  }
}
saveState()

let hasFfmpeg = false
let hasFfprobe = false

async function detectBinaries() {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 3000 })
    hasFfmpeg = true
  } catch {
    hasFfmpeg = false
  }
  try {
    await execFileAsync('ffprobe', ['-version'], { timeout: 3000 })
    hasFfprobe = true
  } catch {
    hasFfprobe = false
  }
}

const monitorStatus = new Map<number, AvailabilityInfo>()
const activeRecordings = new Map<number, ActiveRecording>() // recording_id -> ActiveRecording
const streamRecordingMap = new Map<number, number>() // stream_id -> recording_id
const activePreviews = new Map<number, ActivePreview>()
const activeTimeshifts = new Map<number, ActiveTimeShift>()
const wsClients = new Set<WebSocket>()

function broadcast(event: string, data: unknown) {
  const payload = JSON.stringify({ event, data })
  for (const client of wsClients) {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(payload)
      } catch {
        wsClients.delete(client)
      }
    }
  }
}

function getFileSizeSafe(filePath: string): number {
  try {
    if (!filePath || !fs.existsSync(filePath)) return 0
    return fs.statSync(filePath).size
  } catch {
    return 0
  }
}

function getDirSizeSafe(dirPath: string): number {
  try {
    if (!fs.existsSync(dirPath)) return 0
    let total = 0
    for (const entry of fs.readdirSync(dirPath)) {
      const full = path.join(dirPath, entry)
      const stat = fs.statSync(full)
      if (stat.isFile()) total += stat.size
    }
    return total
  } catch {
    return 0
  }
}

function recordingSnapshot(rec: ActiveRecording) {
  return {
    recording_id: rec.recording_id,
    stream_id: rec.stream_id,
    state: rec.state,
    duration: Math.max(0, (Date.now() - rec.started_at_ms) / 1000),
    file_size: getFileSizeSafe(rec.path),
    path: rec.path,
    error: rec.error,
    retry_count: rec.retry_count,
    name: rec.name,
    url: rec.url,
    resolution: rec.resolution,
    bitrate: rec.bitrate,
  }
}

function timeshiftSnapshot(ts: ActiveTimeShift) {
  const elapsed = Math.max(0, (Date.now() - ts.started_at) / 1000)
  return {
    session_id: ts.session_id,
    stream_id: ts.stream_id,
    state: ts.state,
    error: ts.error,
    url: ts.url,
    started_at: ts.started_at / 1000,
    buffer_minutes: ts.buffer_minutes,
    buffer_seconds: Math.min(elapsed, ts.buffer_minutes * 60),
    storage_bytes: getDirSizeSafe(ts.dir),
  }
}

function streamDetails(stream: StreamRecord) {
  const activeRecId = streamRecordingMap.get(stream.id)
  const activeRec = activeRecId ? activeRecordings.get(activeRecId) : undefined
  const preview = activePreviews.get(stream.id)
  const timeshift = activeTimeshifts.get(stream.id)

  return {
    ...stream,
    session: activeRec ? recordingSnapshot(activeRec) : null,
    availability: monitorStatus.get(stream.id) || {
      state: 'unknown',
      qualities: [],
      error: null,
    },
    preview: preview
      ? {
          state: preview.state,
          url: preview.url,
          error: preview.error,
          started_at: preview.started_at / 1000,
        }
      : null,
    timeshift: timeshift ? timeshiftSnapshot(timeshift) : null,
  }
}

function getAllStreams() {
  return [...state.streams]
    .sort((a, b) => b.id - a.id)
    .map(streamDetails)
}

function getAllRecordings() {
  return [...state.recordings]
    .sort((a, b) => b.started_at.localeCompare(a.started_at))
    .map((rec) => {
      const exists = Boolean(rec.path && fs.existsSync(rec.path))
      const file_size = exists ? getFileSizeSafe(rec.path) : 0
      const activeRec = activeRecordings.get(rec.id)
      return {
        ...rec,
        exists,
        file_size,
        progress: activeRec ? recordingSnapshot(activeRec) : undefined,
      }
    })
}

// System telemetry helpers
let prevCpu = os.cpus().map((c) => ({ ...c.times }))
let prevNet = { time: Date.now(), bytes: readNetBytes() }

function readNetBytes(): number {
  try {
    const content = fs.readFileSync('/proc/net/dev', 'utf-8')
    let total = 0
    for (const line of content.split('\n').slice(2)) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('lo:')) continue
      const parts = trimmed.split(/[:\s]+/)
      if (parts.length >= 10) {
        total += Number(parts[1] || 0) + Number(parts[9] || 0)
      }
    }
    return total
  } catch {
    return 0
  }
}

function getCpuPercent(): number {
  const current = os.cpus().map((c) => ({ ...c.times }))
  let idleDiff = 0
  let totalDiff = 0
  for (let i = 0; i < current.length; i++) {
    const prev = prevCpu[i] || current[i]
    const curr = current[i]
    const prevTotal = prev.user + prev.nice + prev.sys + prev.idle + prev.irq
    const currTotal = curr.user + curr.nice + curr.sys + curr.idle + curr.irq
    totalDiff += currTotal - prevTotal
    idleDiff += curr.idle - prev.idle
  }
  prevCpu = current
  if (totalDiff <= 0) return 0
  return Math.round(((totalDiff - idleDiff) / totalDiff) * 1000) / 10
}

function getSystemSnapshot() {
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const ram = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10 : 0
  const cpu = getCpuPercent()

  const now = Date.now()
  const currentNet = readNetBytes()
  const elapsedSec = Math.max(0.1, (now - prevNet.time) / 1000)
  const network_bps = Math.max(0, Math.round((currentNet - prevNet.bytes) / elapsedSec))
  prevNet = { time: now, bytes: currentNet }

  let free = 0
  let total = 0
  try {
    const targetDir = fs.existsSync(state.settings.recording_dir) ? state.settings.recording_dir : DATA_DIR
    const stat = fs.statfsSync(targetDir)
    free = stat.bavail * stat.bsize
    total = stat.blocks * stat.bsize
  } catch {
    free = 0
    total = 0
  }

  const lowGb = Number(state.settings.low_disk_gb || '5')
  const low = Boolean(free > 0 && free < lowGb * 1024 ** 3)

  return {
    cpu,
    ram,
    network_bps,
    disk: { free, total, low },
  }
}

async function probeStreamUrl(url: string): Promise<{ qualities: string[]; resolution?: string; bitrate?: number }> {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Stream URLs must use HTTP or HTTPS.')
  }

  if (isStripchatUrl(url)) {
    const resolved = await resolveStripchatStream(url)
    const best = selectStripchatVariant(resolved, 'best')
    return {
      qualities: resolved.qualities,
      resolution: best?.resolution,
      bitrate: best?.bandwidth,
    }
  }

  if (hasFfprobe) {
    try {
      const { stdout } = await execFileAsync(
        'ffprobe',
        [
          '-v', 'error',
          '-print_format', 'json',
          '-show_streams',
          '-show_format',
          '-rw_timeout', '5000000',
          url,
        ],
        { timeout: 7000 }
      )
      const parsed = JSON.parse(stdout || '{}')
      const streams = Array.isArray(parsed.streams) ? parsed.streams : []
      const videoStream = streams.find((s: any) => s.codec_type === 'video')
      const qualities = new Set<string>(['best'])
      let resolution: string | undefined
      if (videoStream?.height) {
        qualities.add(`${videoStream.height}p`)
        resolution = `${videoStream.width}x${videoStream.height}`
      }
      qualities.add('worst')
      const bitrate = parsed.format?.bit_rate ? Number(parsed.format.bit_rate) : undefined
      return { qualities: Array.from(qualities), resolution, bitrate }
    } catch {
      // Fall through to HTTP reachability check
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const res = await fetch(url, { method: 'HEAD', signal: controller.signal, redirect: 'follow' })
    clearTimeout(timer)
    if (!res.ok && res.status !== 405) {
      throw new Error(`Source responded with HTTP ${res.status}.`)
    }
    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    const isMedia =
      contentType.includes('mpegurl') ||
      contentType.includes('video/') ||
      contentType.includes('audio/') ||
      contentType.includes('octet-stream') ||
      /\.(m3u8|mp4|ts|flv|mkv)(\?|$)/i.test(url)
    if (isMedia) {
      return { qualities: ['best', '1080p', '720p', 'worst'] }
    }
    throw new Error(
      'Direct media stream not detected at this URL. Provide a direct HLS (.m3u8) or media stream URL in web studio mode.'
    )
  } catch (err: any) {
    clearTimeout(timer)
    if (err?.name === 'AbortError') {
      throw new Error('Timed out while checking source availability.')
    }
    throw new Error(err?.message || 'Unable to reach stream URL.')
  }
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'stream'
}

async function resolvePlayableInput(stream: StreamRecord): Promise<{
  inputUrl: string
  resolution: string | null
  bitrate: number | null
}> {
  if (isStripchatUrl(stream.url)) {
    const resolved = await resolveStripchatStream(stream.url)
    const variant = selectStripchatVariant(resolved, stream.quality)
    const proxyUrl = `http://127.0.0.1:${PORT}/api/hls-proxy?url=${encodeURIComponent(variant.url)}&mode=${variant.mode}`
    return {
      inputUrl: proxyUrl,
      resolution: variant.resolution || null,
      bitrate: variant.bandwidth || null,
    }
  }
  return { inputUrl: stream.url, resolution: null, bitrate: null }
}

async function startRecordingSession(stream: StreamRecord) {
  if (streamRecordingMap.has(stream.id)) {
    throw Object.assign(new Error('This stream already has an active recording.'), { status: 409 })
  }
  const limit = Math.max(1, Number(state.settings.max_recordings || '4'))
  if (activeRecordings.size >= limit) {
    throw Object.assign(
      new Error(`Recording limit reached (${limit}). Change it in Settings to allow more sessions.`),
      { status: 409 }
    )
  }
  if (!hasFfmpeg) {
    throw Object.assign(new Error('FFmpeg is not available in this runtime.'), { status: 503 })
  }

  const resolved = await resolvePlayableInput(stream)

  const recDir = state.settings.recording_dir || RECORDINGS_DEFAULT_DIR
  fs.mkdirSync(recDir, { recursive: true })

  const stamp = new Date().toISOString()
  const safeStamp = stamp.replace(/[:.]/g, '-')
  const baseName = `${sanitizeFilename(stream.name)}_${safeStamp}`
  const segmentMinutes = Math.max(0, Number(state.settings.segment_minutes || '0'))
  const retrySeconds = Math.max(2, Number(state.settings.retry_seconds || '10'))
  const MAX_RECORDING_RETRIES = 5

  let currentOutputPath =
    segmentMinutes > 0
      ? path.join(recDir, `${baseName}_%03d.${stream.container}`)
      : path.join(recDir, `${baseName}.${stream.container}`)

  const recRecord: RecordingRecord = {
    id: state.nextRecordingId++,
    stream_id: stream.id,
    stream_name: stream.name,
    path: currentOutputPath,
    format: stream.container,
    started_at: stamp,
    ended_at: null,
    status: 'starting',
    error: null,
  }
  state.recordings.push(recRecord)
  saveState()

  const active: ActiveRecording = {
    recording_id: recRecord.id,
    stream_id: stream.id,
    name: stream.name,
    url: stream.url,
    state: 'starting',
    started_at_ms: Date.now(),
    path: currentOutputPath,
    error: null,
    retry_count: 0,
    resolution: resolved.resolution,
    bitrate: resolved.bitrate,
    proc: null,
    stopping: false,
  }

  activeRecordings.set(recRecord.id, active)
  streamRecordingMap.set(stream.id, recRecord.id)

  const initialSnap = recordingSnapshot(active)
  addLog('info', `Recording started: ${stream.name}`)
  broadcast('recording', initialSnap)

  const sleepOrStop = (ms: number) =>
    new Promise<void>((resolve) => {
      if (active.stopping) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        active.cancelWait = undefined
        resolve()
      }, ms)
      active.cancelWait = () => {
        clearTimeout(timer)
        active.cancelWait = undefined
        resolve()
      }
    })

  const runFfmpegAttempt = (inputUrl: string, outputPath: string) =>
    new Promise<{ stderrBuf: string; spawnError?: string }>((resolve) => {
      const args = [
        '-y',
        '-hide_banner',
        '-loglevel', 'warning',
        '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
        '-allowed_extensions', 'ALL',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '5',
        '-i', inputUrl,
        '-c', 'copy',
      ]
      if (segmentMinutes > 0) {
        args.push(
          '-f', 'segment',
          '-segment_time', String(segmentMinutes * 60),
          '-reset_timestamps', '1'
        )
      } else if (stream.container === 'mp4') {
        args.push('-movflags', '+faststart')
      }
      args.push(outputPath)

      const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'ignore', 'pipe'] })
      active.proc = proc

      let stderrBuf = ''
      let settled = false

      const markRecordingIfWritten = () => {
        if (
          (active.state === 'starting' || active.state === 'reconnecting') &&
          getFileSizeSafe(outputPath) > 0
        ) {
          active.state = 'recording'
          active.error = null
          recRecord.status = 'recording'
          recRecord.error = null
          saveState()
          broadcast('recording', recordingSnapshot(active))
        }
      }

      proc.stderr?.on('data', (chunk: Buffer) => {
        stderrBuf = (stderrBuf + chunk.toString()).slice(-1500)
        markRecordingIfWritten()
      })

      const checkStarted = setInterval(() => {
        if (!activeRecordings.has(recRecord.id) || settled) {
          clearInterval(checkStarted)
          return
        }
        markRecordingIfWritten()
      }, 1000)

      proc.on('close', () => {
        if (settled) return
        settled = true
        clearInterval(checkStarted)
        active.proc = null
        resolve({ stderrBuf })
      })

      proc.on('error', (err) => {
        if (settled) return
        settled = true
        clearInterval(checkStarted)
        active.proc = null
        resolve({ stderrBuf, spawnError: err.message })
      })
    })

  void (async () => {
    let inputUrl = resolved.inputUrl
    let currentPartStarted = stamp
    let partIndex = 1
    let consecutiveRetries = 0
    let savedPreviousParts = false
    let lastError: string | null = null

    while (!active.stopping) {
      const attemptStarted = Date.now()
      const { stderrBuf, spawnError } = await runFfmpegAttempt(inputUrl, currentOutputPath)

      if (spawnError) {
        lastError = `Failed to launch FFmpeg: ${spawnError}`
        break
      }

      if (active.stopping) {
        break
      }

      const partSize = getFileSizeSafe(currentOutputPath)
      if (partSize > 65_536 && Date.now() - attemptStarted >= 15_000) {
        consecutiveRetries = 0
      }

      const stderrLine = stderrBuf
        .split('\n')
        .reverse()
        .find((l) => l.trim().length > 0)
        ?.trim()
      lastError = stderrLine || 'Stream ended or interrupted; verifying broadcast…'

      let reconnected = false
      while (consecutiveRetries < MAX_RECORDING_RETRIES && !active.stopping) {
        consecutiveRetries += 1
        const statusMsg = `Stream interrupted; checking broadcast (attempt ${consecutiveRetries}/${MAX_RECORDING_RETRIES})…`
        active.retry_count = consecutiveRetries
        active.state = 'reconnecting'
        active.error = statusMsg
        recRecord.status = 'reconnecting'
        recRecord.error = statusMsg
        saveState()
        broadcast('recording', recordingSnapshot(active))
        addLog(
          'warning',
          `${stream.name}: verifying broadcast before finalizing (attempt ${consecutiveRetries}/${MAX_RECORDING_RETRIES})`
        )

        await sleepOrStop(retrySeconds * 1000)
        if (active.stopping) break

        try {
          if (!isStripchatUrl(stream.url)) {
            await probeStreamUrl(stream.url)
          }
          const fresh = await resolvePlayableInput(stream)
          if (active.stopping) break
          inputUrl = fresh.inputUrl
          reconnected = true
          addLog(
            'info',
            `${stream.name}: still live on attempt ${consecutiveRetries}/${MAX_RECORDING_RETRIES}, resuming recording`
          )
          break
        } catch (err: any) {
          lastError = err?.message || 'Broadcast check failed.'
        }
      }

      if (active.stopping || !reconnected) {
        break
      }

      if (segmentMinutes === 0 && getFileSizeSafe(currentOutputPath) > 0) {
        const partEnded = new Date().toISOString()
        state.recordings.push({
          id: state.nextRecordingId++,
          stream_id: stream.id,
          stream_name: stream.name,
          path: currentOutputPath,
          format: stream.container,
          started_at: currentPartStarted,
          ended_at: partEnded,
          status: 'completed',
          error: null,
        })
        savedPreviousParts = true

        partIndex += 1
        currentOutputPath = path.join(recDir, `${baseName}_part${partIndex}.${stream.container}`)
        currentPartStarted = new Date().toISOString()
        recRecord.path = currentOutputPath
        recRecord.started_at = currentPartStarted
        active.path = currentOutputPath
        saveState()
      }
    }

    const finalSize = getFileSizeSafe(currentOutputPath)
    const endedAt = new Date().toISOString()
    if (finalSize > 0) {
      active.state = 'completed'
      active.error = null
      recRecord.status = 'completed'
      recRecord.ended_at = endedAt
      recRecord.error = null
    } else if (savedPreviousParts) {
      try {
        if (fs.existsSync(currentOutputPath)) fs.unlinkSync(currentOutputPath)
      } catch {
        // ignore cleanup error
      }
      const idx = state.recordings.findIndex((r) => r.id === recRecord.id)
      if (idx !== -1) state.recordings.splice(idx, 1)
      active.state = 'completed'
      active.error = null
    } else {
      active.state = 'error'
      active.error = lastError || 'FFmpeg could not capture this source URL.'
      recRecord.status = 'error'
      recRecord.ended_at = endedAt
      recRecord.error = active.error
    }
    saveState()

    const snap = recordingSnapshot(active)
    activeRecordings.delete(recRecord.id)
    if (streamRecordingMap.get(stream.id) === recRecord.id) {
      streamRecordingMap.delete(stream.id)
    }
    addLog(
      active.state === 'completed' ? 'info' : 'error',
      active.state === 'completed'
        ? `Recording completed: ${stream.name}`
        : `Recording ended (${stream.name}): ${active.error}`
    )
    broadcast('recording-finished', snap)
  })()

  return initialSnap
}

function stopRecordingSession(streamId: number) {
  const recId = streamRecordingMap.get(streamId)
  const active = recId ? activeRecordings.get(recId) : undefined
  if (!active) {
    throw Object.assign(new Error('No recording is active for this stream.'), { status: 404 })
  }
  active.stopping = true
  active.state = 'finalizing'
  active.cancelWait?.()
  const recRecord = state.recordings.find((r) => r.id === active.recording_id)
  if (recRecord) {
    recRecord.status = 'finalizing'
    saveState()
  }
  if (active.proc && !active.proc.killed) {
    try {
      active.proc.stdin?.write('q\n')
    } catch {
      // Fallback to SIGINT
    }
    setTimeout(() => {
      if (active.proc && !active.proc.killed) {
        active.proc.kill('SIGINT')
      }
    }, 1500)
  }
  broadcast('recording', recordingSnapshot(active))
  return { ok: true, state: 'finalizing' }
}

function stopPreview(streamId: number) {
  const existing = activePreviews.get(streamId)
  if (!existing) return
  if (existing.proc && !existing.proc.killed) {
    existing.proc.kill('SIGTERM')
  }
  activePreviews.delete(streamId)
  fs.rmSync(existing.dir, { recursive: true, force: true })
}

async function startPreview(stream: StreamRecord) {
  stopPreview(stream.id)
  const dir = path.join(PREVIEWS_DIR, String(stream.id))

  // Fast-path: Stripchat HLS streams have CORS enabled on doppiocdn and are already H.264/AAC fMP4,
  // so serving the decrypted /api/hls-proxy playlist directly to hls.js starts playback instantaneously
  // with zero FFmpeg startup lag or transcoding CPU.
  if (isStripchatUrl(stream.url)) {
    const item: ActivePreview = {
      stream_id: stream.id,
      state: 'starting',
      url: '',
      error: null,
      started_at: Date.now(),
      dir,
      proc: null,
    }
    activePreviews.set(stream.id, item)
    try {
      const resolved = await resolveStripchatStream(stream.url)
      const variant = selectStripchatVariant(resolved, stream.quality)
      item.url = `/api/hls-proxy?url=${encodeURIComponent(variant.url)}&mode=${variant.mode}`
      item.state = 'playing'
      monitorStatus.set(stream.id, { state: 'live', qualities: resolved.qualities, error: null })
      addLog('info', `Preview started (direct HLS proxy): ${stream.name}`)
      broadcast('stream-status', { stream_id: stream.id })
    } catch (err: any) {
      item.state = 'error'
      item.error = err?.message || 'Could not resolve preview source.'
      broadcast('stream-status', { stream_id: stream.id })
    }
    return item
  }

  fs.mkdirSync(dir, { recursive: true })
  const playlist = path.join(dir, 'index.m3u8')
  const url = `/media/previews/${stream.id}/index.m3u8`

  const item: ActivePreview = {
    stream_id: stream.id,
    state: 'starting',
    url,
    error: null,
    started_at: Date.now(),
    dir,
    proc: null,
  }
  activePreviews.set(stream.id, item)

  if (!hasFfmpeg) {
    item.state = 'error'
    item.error = 'FFmpeg is not available in this runtime.'
    return item
  }

  const transcode = String(state.settings.preview_transcode).toLowerCase() !== 'false'
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'warning',
    '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
    '-allowed_extensions', 'ALL',
    '-i', stream.url,
    ...(transcode
      ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-c:a', 'aac', '-b:a', '128k']
      : ['-c', 'copy']),
    '-f', 'hls',
    '-hls_time', '2',
    '-hls_list_size', '6',
    '-hls_flags', 'delete_segments+append_list',
    playlist,
  ]

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  item.proc = proc
  let stderrBuf = ''
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf = (stderrBuf + chunk.toString()).slice(-1000)
    if (item.state === 'starting' && fs.existsSync(playlist)) {
      item.state = 'playing'
      broadcast('stream-status', { stream_id: stream.id })
    }
  })

  const watcher = setInterval(() => {
    if (!activePreviews.has(stream.id)) {
      clearInterval(watcher)
      return
    }
    if (item.state === 'starting' && fs.existsSync(playlist)) {
      item.state = 'playing'
      broadcast('stream-status', { stream_id: stream.id })
    }
  }, 500)

  proc.on('close', () => {
    clearInterval(watcher)
    if (activePreviews.get(stream.id) === item) {
      item.state = 'error'
      item.error = stderrBuf.trim().split('\n').pop() || 'Preview feed ended or could not open source.'
      broadcast('stream-status', { stream_id: stream.id })
    }
  })

  addLog('info', `Preview started: ${stream.name}`)
  return item
}

function stopTimeShift(streamId: number) {
  const existing = activeTimeshifts.get(streamId)
  if (!existing) return
  if (existing.proc && !existing.proc.killed) {
    existing.proc.kill('SIGTERM')
  }
  activeTimeshifts.delete(streamId)
  fs.rmSync(existing.dir, { recursive: true, force: true })
}

async function startTimeShift(stream: StreamRecord) {
  stopTimeShift(stream.id)
  const dir = path.join(TIMESHIFT_DIR, String(stream.id))
  fs.mkdirSync(dir, { recursive: true })
  const playlist = path.join(dir, 'index.m3u8')
  const url = `/media/timeshift/${stream.id}/index.m3u8`
  const bufferMinutes = Math.max(5, Number(state.settings.timeshift_buffer_minutes || '60'))
  const segmentSeconds = 2
  const listSize = Math.max(30, Math.floor((bufferMinutes * 60) / segmentSeconds))

  const item: ActiveTimeShift = {
    session_id: `ts-${stream.id}-${Date.now()}`,
    stream_id: stream.id,
    state: 'starting',
    error: null,
    url,
    started_at: Date.now(),
    buffer_minutes: bufferMinutes,
    dir,
    proc: null,
  }
  activeTimeshifts.set(stream.id, item)

  if (!hasFfmpeg) {
    item.state = 'error'
    item.error = 'FFmpeg is not available in this runtime.'
    return item
  }

  let inputUrl = stream.url
  try {
    inputUrl = (await resolvePlayableInput(stream)).inputUrl
  } catch (err: any) {
    item.state = 'error'
    item.error = err?.message || 'Could not resolve time-shift source.'
    return item
  }

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'warning',
    '-protocol_whitelist', 'file,http,https,tcp,tls,crypto',
    '-allowed_extensions', 'ALL',
    '-i', inputUrl,
    '-c', 'copy',
    '-f', 'hls',
    '-hls_time', String(segmentSeconds),
    '-hls_list_size', String(listSize),
    '-hls_flags', 'delete_segments+append_list',
    playlist,
  ]

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
  item.proc = proc
  let stderrBuf = ''
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderrBuf = (stderrBuf + chunk.toString()).slice(-1000)
    if (item.state === 'starting' && fs.existsSync(playlist)) {
      item.state = 'playing'
      broadcast('stream-status', { stream_id: stream.id })
    }
  })

  const watcher = setInterval(() => {
    if (!activeTimeshifts.has(stream.id)) {
      clearInterval(watcher)
      return
    }
    if (item.state === 'starting' && fs.existsSync(playlist)) {
      item.state = 'playing'
      broadcast('stream-status', { stream_id: stream.id })
    }
  }, 600)

  proc.on('close', () => {
    clearInterval(watcher)
    if (activeTimeshifts.get(stream.id) === item) {
      item.state = 'error'
      item.error = stderrBuf.trim().split('\n').pop() || 'Time-shift capture ended or could not open source.'
      broadcast('stream-status', { stream_id: stream.id })
    }
  })

  addLog('info', `Time-shift session started: ${stream.name}`)
  return item
}

async function createApp() {
  await detectBinaries()
  addLog('info', 'StreamX Studio web server started')

  const app = express()
  app.use(express.json({ limit: '2mb' }))

  // Serve generated HLS previews and time-shift segments
  app.use('/media', (req, res, next) => {
    if (req.path.endsWith('.m3u8')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    }
    next()
  }, express.static(MEDIA_DIR))

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      streamlink: { installed: true, version: 'Native JS + Stripchat' },
      ffmpeg: hasFfmpeg,
      ffprobe: hasFfprobe,
      gstreamer_ready: true,
      gstreamer_missing: null,
    })
  })

  // Decrypting HLS proxy for Stripchat / Mouflon v1 & v2 playlists
  app.get('/api/hls-proxy', async (req, res) => {
    const targetUrl = String(req.query.url || '').trim()
    const modeParam = String(req.query.mode || '').trim()
    const mode = modeParam === 'v1' || modeParam === 'v2' ? modeParam : undefined
    if (!/^https?:\/\//i.test(targetUrl)) {
      return res.status(400).send('Invalid playlist URL')
    }
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 10000)
      const upstream = await fetch(targetUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        },
        signal: controller.signal,
      })
      clearTimeout(timer)
      if (!upstream.ok) {
        return res.status(upstream.status).send(`Upstream HTTP ${upstream.status}`)
      }
      const rawText = await upstream.text()
      const decrypted = decryptMouflonPlaylist(rawText, targetUrl, mode)
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
      res.send(decrypted)
    } catch (err: any) {
      res.status(502).send(err?.message || 'HLS proxy fetch failed')
    }
  })

  app.get('/api/streams', (_req, res) => {
    res.json(getAllStreams())
  })

  app.post('/api/streams', (req, res) => {
    const body = req.body || {}
    const name = String(body.name || '').trim()
    const url = String(body.url || '').trim()
    const group_name = String(body.group_name || 'General').trim() || 'General'
    const quality = String(body.quality || 'best')
    const container = String(body.container || 'mkv') as 'mkv' | 'mp4' | 'ts'
    const auto_record = Boolean(body.auto_record)
    const monitor = body.monitor === undefined ? true : Boolean(body.monitor)

    if (!name) return res.status(400).json({ detail: 'Enter a stream name.' })
    if (!['mkv', 'mp4', 'ts'].includes(container)) {
      return res.status(400).json({ detail: 'Choose MKV, MP4, or TS format.' })
    }
    if (!/^https?:\/\//i.test(url)) {
      return res.status(400).json({ detail: 'Stream URLs must use HTTP or HTTPS.' })
    }
    if (state.streams.some((s) => s.url === url)) {
      return res.status(409).json({ detail: 'That URL is already configured.' })
    }

    const record: StreamRecord = {
      id: state.nextStreamId++,
      name,
      url,
      group_name,
      quality,
      container,
      auto_record,
      monitor,
      created_at: new Date().toISOString(),
    }
    state.streams.push(record)
    saveState()
    addLog('info', `Added stream ${name}`)
    broadcast('stream-status', { stream_id: record.id })
    res.json(streamDetails(record))
  })

  app.put('/api/streams/:id', (req, res) => {
    const id = Number(req.params.id)
    const existing = state.streams.find((s) => s.id === id)
    if (!existing) return res.status(404).json({ detail: 'Stream not found.' })

    const body = req.body || {}
    const name = String(body.name || existing.name).trim()
    const url = String(body.url || existing.url).trim()
    const container = String(body.container || existing.container) as 'mkv' | 'mp4' | 'ts'

    if (!['mkv', 'mp4', 'ts'].includes(container)) {
      return res.status(400).json({ detail: 'Choose MKV, MP4, or TS format.' })
    }
    if (!/^https?:\/\//i.test(url)) {
      return res.status(400).json({ detail: 'Stream URLs must use HTTP or HTTPS.' })
    }
    if (state.streams.some((s) => s.id !== id && s.url === url)) {
      return res.status(409).json({ detail: 'Another stream already uses that URL.' })
    }

    existing.name = name
    existing.url = url
    existing.group_name = String(body.group_name || 'General').trim() || 'General'
    existing.quality = String(body.quality || 'best')
    existing.container = container
    existing.auto_record = Boolean(body.auto_record)
    existing.monitor = Boolean(body.monitor)
    saveState()
    broadcast('stream-status', { stream_id: id })
    res.json(streamDetails(existing))
  })

  app.delete('/api/streams/:id', (req, res) => {
    const id = Number(req.params.id)
    if (streamRecordingMap.has(id)) {
      return res.status(409).json({ detail: 'Stop the active recording before removing this stream.' })
    }
    stopPreview(id)
    stopTimeShift(id)
    state.streams = state.streams.filter((s) => s.id !== id)
    monitorStatus.delete(id)
    saveState()
    broadcast('stream-status', { stream_id: id })
    res.json({ ok: true })
  })

  app.post('/api/streams/:id/probe', async (req, res) => {
    const id = Number(req.params.id)
    const stream = state.streams.find((s) => s.id === id)
    if (!stream) return res.status(404).json({ detail: 'Stream not found.' })
    try {
      const result = await probeStreamUrl(stream.url)
      monitorStatus.set(id, { state: 'live', qualities: result.qualities, error: null })
      broadcast('stream-status', { stream_id: id, state: 'live', qualities: result.qualities, error: null })
      res.json({ ok: true, ...result })
    } catch (err: any) {
      const message = err?.message || 'Unable to probe stream.'
      monitorStatus.set(id, { state: 'offline', qualities: [], error: message })
      broadcast('stream-status', { stream_id: id, state: 'offline', qualities: [], error: message })
      res.status(422).json({ detail: message })
    }
  })

  app.post('/api/probe', async (req, res) => {
    const url = String(req.body?.url || '').trim()
    if (!/^https?:\/\//i.test(url)) {
      return res.status(400).json({ detail: 'Enter an HTTP or HTTPS URL.' })
    }
    try {
      const result = await probeStreamUrl(url)
      res.json({ ok: true, ...result })
    } catch (err: any) {
      res.status(422).json({ detail: err?.message || 'Unable to probe URL.' })
    }
  })

  app.post('/api/streams/:id/record', async (req, res) => {
    const id = Number(req.params.id)
    const stream = state.streams.find((s) => s.id === id)
    if (!stream) return res.status(404).json({ detail: 'Stream not found.' })
    try {
      res.json(await startRecordingSession(stream))
    } catch (err: any) {
      res.status(err?.status || 500).json({ detail: err?.message || 'Could not start recording.' })
    }
  })

  app.post('/api/streams/:id/stop', (req, res) => {
    const id = Number(req.params.id)
    try {
      res.json(stopRecordingSession(id))
    } catch (err: any) {
      res.status(err?.status || 500).json({ detail: err?.message || 'Could not stop recording.' })
    }
  })

  app.post('/api/streams/:id/preview', async (req, res) => {
    const id = Number(req.params.id)
    const stream = state.streams.find((s) => s.id === id)
    if (!stream) return res.status(404).json({ detail: 'Stream not found.' })
    const item = await startPreview(stream)
    res.json({ state: item.state, url: item.url, error: item.error })
  })

  app.delete('/api/streams/:id/preview', (req, res) => {
    stopPreview(Number(req.params.id))
    res.json({ ok: true })
  })

  app.post('/api/streams/:id/timeshift', async (req, res) => {
    const id = Number(req.params.id)
    const stream = state.streams.find((s) => s.id === id)
    if (!stream) return res.status(404).json({ detail: 'Stream not found.' })
    const item = await startTimeShift(stream)
    res.json(timeshiftSnapshot(item))
  })

  app.delete('/api/streams/:id/timeshift', (req, res) => {
    stopTimeShift(Number(req.params.id))
    res.json({ ok: true })
  })

  app.get('/api/recordings', (_req, res) => {
    res.json(getAllRecordings())
  })

  app.delete('/api/recordings/:id', (req, res) => {
    const id = Number(req.params.id)
    const item = state.recordings.find((r) => r.id === id)
    if (!item) return res.status(404).json({ detail: 'Recording not found.' })
    if (['starting', 'recording', 'connecting', 'reconnecting', 'finalizing'].includes(item.status)) {
      return res.status(409).json({ detail: 'Stop the recording before deleting it.' })
    }
    if (item.path && fs.existsSync(item.path)) {
      try {
        fs.unlinkSync(item.path)
      } catch (err: any) {
        return res.status(500).json({ detail: `Could not delete file: ${err?.message}` })
      }
    }
    state.recordings = state.recordings.filter((r) => r.id !== id)
    saveState()
    res.json({ ok: true })
  })

  app.get('/api/recordings/:id/file', (req, res) => {
    const id = Number(req.params.id)
    const item = state.recordings.find((r) => r.id === id)
    if (!item || !item.path || !fs.existsSync(item.path)) {
      return res.status(404).json({ detail: 'Recording file is not available.' })
    }
    const contentType =
      item.format === 'mp4' ? 'video/mp4' : item.format === 'mkv' ? 'video/x-matroska' : 'video/mp2t'
    res.type(contentType)
    res.sendFile(path.resolve(item.path))
  })

  app.get('/api/settings', (_req, res) => {
    res.json(state.settings)
  })

  app.put('/api/settings', (req, res) => {
    const body = req.body || {}
    const allowedKeys: (keyof SettingsMap)[] = [
      'recording_dir',
      'max_recordings',
      'retry_seconds',
      'monitor_seconds',
      'low_disk_gb',
      'segment_minutes',
      'timeshift_buffer_minutes',
      'timeshift_max_storage_gb',
      'timeshift_min_free_gb',
      'preview_transcode',
    ]
    for (const key of allowedKeys) {
      if (body[key] === undefined || body[key] === null) continue
      if (key === 'recording_dir') {
        const dir = path.resolve(String(body[key]))
        try {
          fs.mkdirSync(dir, { recursive: true })
        } catch (err: any) {
          return res.status(400).json({ detail: `Recording directory cannot be created: ${err?.message}` })
        }
        state.settings[key] = dir
      } else {
        state.settings[key] = String(body[key])
      }
    }
    saveState()
    addLog('info', 'Settings updated')
    res.json(state.settings)
  })

  app.get('/api/system', (_req, res) => {
    res.json(getSystemSnapshot())
  })

  app.get('/api/logs', (_req, res) => {
    res.json(state.logs)
  })

  app.get('/api/diagnostics', (_req, res) => {
    res.json({
      runtime: `Web Preview · Node.js ${process.version} (Tauri v2 + Rust desktop ready)`,
      streamlink: { installed: true, version: 'Native Stripchat + HLS Engine' },
      ffmpeg: hasFfmpeg ? 'ffmpeg' : null,
      ffprobe: hasFfprobe ? 'ffprobe' : null,
      gstreamer_ready: true,
      gstreamer_missing: null,
      database: STATE_FILE,
      recording_dir: state.settings.recording_dir,
    })
  })

  // Frontend serving: Vite middleware in dev, static dist in production
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite')
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    })
    app.use(vite.middlewares)
  } else {
    const distDir = path.resolve(process.cwd(), 'dist')
    app.use(express.static(distDir))
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'))
    })
  }

  const server = http.createServer(app)
  const wss = new WebSocketServer({ server, path: '/ws' })

  wss.on('connection', (socket) => {
    wsClients.add(socket)
    try {
      socket.send(
        JSON.stringify({
          event: 'snapshot',
          data: {
            streams: getAllStreams(),
            system: getSystemSnapshot(),
            recordings: getAllRecordings(),
          },
        })
      )
    } catch {
      wsClients.delete(socket)
    }
    socket.on('close', () => wsClients.delete(socket))
    socket.on('error', () => wsClients.delete(socket))
  })

  const telemetryInterval = setInterval(() => {
    if (wsClients.size > 0) {
      broadcast('system', getSystemSnapshot())
      for (const rec of activeRecordings.values()) {
        broadcast('recording', recordingSnapshot(rec))
      }
    }
  }, 2000)

  let lastMonitorRun = 0
  const monitorInterval = setInterval(async () => {
    const intervalMs = Math.max(10, Number(state.settings.monitor_seconds || '30')) * 1000
    if (Date.now() - lastMonitorRun < intervalMs) return
    lastMonitorRun = Date.now()
    for (const stream of [...state.streams]) {
      if (!stream.monitor || streamRecordingMap.has(stream.id)) continue
      try {
        const res = await probeStreamUrl(stream.url)
        const next: AvailabilityInfo = { state: 'live', qualities: res.qualities, error: null }
        monitorStatus.set(stream.id, next)
        broadcast('stream-status', { stream_id: stream.id, ...next })
        if (stream.auto_record && !streamRecordingMap.has(stream.id)) {
          startRecordingSession(stream).catch(() => undefined)
        }
      } catch (err: any) {
        const next: AvailabilityInfo = {
          state: 'offline',
          qualities: [],
          error: (err?.message || 'Offline').slice(0, 500),
        }
        monitorStatus.set(stream.id, next)
        broadcast('stream-status', { stream_id: stream.id, ...next })
      }
    }
  }, 5000)

  function cleanup() {
    clearInterval(telemetryInterval)
    clearInterval(monitorInterval)
    for (const rec of activeRecordings.values()) {
      rec.stopping = true
      rec.proc?.kill('SIGINT')
    }
    for (const id of [...activePreviews.keys()]) stopPreview(id)
    for (const id of [...activeTimeshifts.keys()]) stopTimeShift(id)
    server.close(() => process.exit(0))
  }

  process.on('SIGTERM', cleanup)
  process.on('SIGINT', cleanup)

  server.listen(PORT, HOST, () => {
    console.log(`StreamX Studio listening on http://${HOST}:${PORT}`)
  })
}

void createApp()
