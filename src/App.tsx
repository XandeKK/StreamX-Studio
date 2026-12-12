import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Circle,
  Clock,
  Cpu,
  Disc,
  ExternalLink,
  Film,
  FolderOpen,
  Globe,
  HardDrive,
  History,
  LayoutGrid,
  ListVideo,
  Loader2,
  Monitor,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Save,
  ScrollText,
  Search,
  SearchCheck,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Square,
  Trash2,
  Tv,
  Wifi,
  X,
} from 'lucide-react'
import {
  createStream,
  deleteRecording,
  deleteStream,
  getDiagnostics,
  getHealth,
  getSettings,
  getSystemInfo,
  initMediaBase,
  isTauriRuntime,
  listLogs,
  listRecordings,
  listStreams,
  openExternalBrowser,
  openPath,
  probeStream,
  saveSettings,
  startPreview,
  startRecording,
  startTimeShift,
  stopPreview,
  stopRecording,
  stopTimeShift,
  subscribeEvents,
  updateStream,
} from './api'
import {
  ConfirmModal,
  RecordingPlayerModal,
  StreamDetailModal,
  StreamEditorModal,
} from './components/Modals'
import { StudioSelect } from './components/StudioSelect'
import {
  clearResumePosition,
  formatBitrate,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRate,
  isRecordingActiveState,
  loadResumeMap,
  type ResumeEntry,
} from './components/format'
import { VideoPreview } from './VideoPreview'
import type {
  DiagnosticsInfo,
  HealthInfo,
  LogEntry,
  NavSection,
  RecordingItem,
  Settings,
  StreamItem,
  StreamPayload,
  SystemInfo,
} from './types'

type Toast = {
  id: number
  kind: 'info' | 'success' | 'error'
  text: string
}

declare global {
  interface Window {
    __streamxHandleBack?: () => boolean
  }
}

const DEFAULT_SYSTEM: SystemInfo = {
  cpu: 0,
  ram: 0,
  network_bps: 0,
  disk: { free: 0, total: 0, low: false },
}

export default function App() {
  const [nav, setNav] = useState<NavSection>('overview')
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)

  const [streams, setStreams] = useState<StreamItem[]>([])
  const [recordings, setRecordings] = useState<RecordingItem[]>([])
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [system, setSystem] = useState<SystemInfo>(DEFAULT_SYSTEM)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [settingsDraft, setSettingsDraft] = useState<Settings | null>(null)
  const [health, setHealth] = useState<HealthInfo | null>(null)
  const [diagnostics, setDiagnostics] = useState<DiagnosticsInfo | null>(null)
  const [initialLoading, setInitialLoading] = useState(true)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])

  // Filters & view state
  const [streamSearch, setStreamSearch] = useState('')
  const [groupFilter, setGroupFilter] = useState('All')
  const [monitorCols, setMonitorCols] = useState<2 | 3>(2)
  const [recSearch, setRecSearch] = useState('')
  const [recDateFilter, setRecDateFilter] = useState('')
  const [logLevelFilter, setLogLevelFilter] = useState<'all' | 'info' | 'warning' | 'error'>('all')
  const [logSearch, setLogSearch] = useState('')
  const [browserUrl, setBrowserUrl] = useState('https://stripchat.com')
  const [resumeMap, setResumeMap] = useState<Record<number, ResumeEntry>>(() => loadResumeMap())

  // Modals
  const [editorState, setEditorState] = useState<{
    open: boolean
    editing?: StreamItem | null
    prefillUrl?: string
  }>({ open: false })
  const [detailState, setDetailState] = useState<{
    streamId: number
    mode: 'preview' | 'timeshift'
  } | null>(null)
  const [playingRec, setPlayingRec] = useState<RecordingItem | null>(null)
  const [confirmState, setConfirmState] = useState<{
    title: string
    message: string
    confirmLabel: string
    action: () => Promise<void>
  } | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)

  const pushToast = useCallback((kind: Toast['kind'], text: string) => {
    const id = Date.now() + Math.floor(Math.random() * 1000)
    setToasts((prev) => [...prev.slice(-3), { id, kind, text }])
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 4200)
  }, [])

  const refreshAll = useCallback(async (silent = false) => {
    try {
      const [sList, rList, sysInfo, cfg, hInfo, dInfo, lList] = await Promise.all([
        listStreams(),
        listRecordings(),
        getSystemInfo(),
        getSettings(),
        getHealth(),
        getDiagnostics(),
        listLogs(),
      ])
      setStreams(sList)
      setRecordings(rList)
      setSystem(sysInfo)
      setSettings(cfg)
      setSettingsDraft((prev) => prev || cfg)
      setHealth(hInfo)
      setDiagnostics(dInfo)
      setLogs(lList)
    } catch (err) {
      if (!silent) {
        pushToast('error', err instanceof Error ? err.message : 'Failed to load studio state.')
      }
    } finally {
      setInitialLoading(false)
    }
  }, [pushToast])

  const refreshStreamsAndRecordings = useCallback(async () => {
    try {
      const [sList, rList] = await Promise.all([listStreams(), listRecordings()])
      setStreams(sList)
      setRecordings(rList)
    } catch {
      // Ignore transient poll failure
    }
  }, [])

  useEffect(() => {
    let cleanup: (() => void) | null = null
    void initMediaBase().then(() => {
      void refreshAll(true)
      cleanup = subscribeEvents({
        onSnapshot: (snap) => {
          if (snap.streams) setStreams(snap.streams)
          if (snap.system) setSystem(snap.system)
          if (snap.recordings) setRecordings(snap.recordings)
        },
        onSystem: (sys) => setSystem(sys),
        onRecording: (session) => {
          setStreams((prev) =>
            prev.map((st) => (st.id === session.stream_id ? { ...st, session } : st))
          )
          setRecordings((prev) =>
            prev.map((rec) =>
              rec.id === session.recording_id
                ? {
                    ...rec,
                    status: session.state,
                    error: session.error,
                    file_size: session.file_size,
                    progress: session,
                  }
                : rec
            )
          )
        },
        onRecordingFinished: () => {
          void refreshStreamsAndRecordings()
          void listLogs().then(setLogs).catch(() => undefined)
        },
        onStreamStatus: () => {
          void listStreams().then(setStreams).catch(() => undefined)
        },
      })
    })

    return () => {
      cleanup?.()
    }
  }, [refreshAll, refreshStreamsAndRecordings])

  // Refresh active logs when switching into Activity Log
  useEffect(() => {
    if (nav === 'logs') {
      void listLogs().then(setLogs).catch(() => undefined)
    } else if (nav === 'settings') {
      void Promise.all([getSettings(), getDiagnostics(), getHealth()])
        .then(([cfg, diag, hlth]) => {
          setSettings(cfg)
          setSettingsDraft(cfg)
          setDiagnostics(diag)
          setHealth(hlth)
        })
        .catch(() => undefined)
    }
  }, [nav])

  // Android Tauri & mobile web double-back exit guard
  const backHandlerRef = useRef<() => boolean>(() => false)
  const lastWebBackAtRef = useRef<number>(0)

  backHandlerRef.current = () => {
    if (confirmState) {
      if (!confirmBusy) setConfirmState(null)
      return true
    }
    if (playingRec) {
      setPlayingRec(null)
      return true
    }
    if (detailState) {
      const openStream = streams.find((s) => s.id === detailState.streamId)
      if (openStream?.timeshift) {
        void stopTimeShift(openStream.id).catch(() => undefined)
      }
      setDetailState(null)
      return true
    }
    if (editorState.open) {
      setEditorState({ open: false })
      return true
    }
    if (mobileMenuOpen) {
      setMobileMenuOpen(false)
      return true
    }
    if (nav !== 'overview') {
      setNav('overview')
      return true
    }
    return false
  }

  useEffect(() => {
    window.__streamxHandleBack = () => backHandlerRef.current()

    if (isTauriRuntime()) {
      return () => {
        delete window.__streamxHandleBack
      }
    }

    // Mobile web / PWA double-back guard via History API sentinel
    try {
      window.history.pushState({ streamxGuard: true }, '')
    } catch {
      // ignore restricted history environments
    }

    const onPopState = () => {
      if (backHandlerRef.current()) {
        try {
          window.history.pushState({ streamxGuard: true }, '')
        } catch {
          // ignore
        }
        return
      }
      const now = Date.now()
      if (now - lastWebBackAtRef.current <= 2000) {
        return
      }
      lastWebBackAtRef.current = now
      pushToast('info', 'Pressione voltar novamente para sair')
      try {
        window.history.pushState({ streamxGuard: true }, '')
      } catch {
        // ignore
      }
    }

    window.addEventListener('popstate', onPopState)
    return () => {
      delete window.__streamxHandleBack
      window.removeEventListener('popstate', onPopState)
    }
  }, [pushToast])

  // Derived metrics
  const activeRecordingStreams = useMemo(
    () => streams.filter((s) => isRecordingActiveState(s.session?.state)),
    [streams]
  )
  const liveStreams = useMemo(
    () => streams.filter((s) => s.availability.state === 'live'),
    [streams]
  )
  const activePreviews = useMemo(
    () => streams.filter((s) => s.preview && s.preview.state !== 'error'),
    [streams]
  )
  const groups = useMemo(() => {
    const set = new Set<string>(['All'])
    streams.forEach((s) => set.add(s.group_name || 'General'))
    return Array.from(set)
  }, [streams])

  const filteredStreams = useMemo(() => {
    const q = streamSearch.trim().toLowerCase()
    return streams.filter((s) => {
      if (groupFilter !== 'All' && s.group_name !== groupFilter) return false
      if (!q) return true
      return (
        s.name.toLowerCase().includes(q) ||
        s.url.toLowerCase().includes(q) ||
        s.group_name.toLowerCase().includes(q)
      )
    })
  }, [streams, streamSearch, groupFilter])

  const liveMonitorStreams = useMemo(
    () =>
      filteredStreams.filter(
        (s) =>
          s.availability.state === 'live' ||
          isRecordingActiveState(s.session?.state) ||
          Boolean(s.preview && (s.preview.state === 'playing' || s.preview.state === 'starting'))
      ),
    [filteredStreams]
  )

  const filteredRecordings = useMemo(() => {
    const q = recSearch.trim().toLowerCase()
    return recordings.filter((r) => {
      if (recDateFilter && !r.started_at.startsWith(recDateFilter)) return false
      if (!q) return true
      return (
        r.stream_name.toLowerCase().includes(q) ||
        r.format.toLowerCase().includes(q) ||
        r.status.toLowerCase().includes(q)
      )
    })
  }, [recordings, recSearch, recDateFilter])

  const playableRecordings = useMemo(
    () =>
      filteredRecordings.filter(
        (r) => r.exists && !isRecordingActiveState(r.status) && r.file_size > 0
      ),
    [filteredRecordings]
  )

  const continueWatching = useMemo(() => {
    return playableRecordings
      .filter((r) => resumeMap[r.id] && resumeMap[r.id].time > 3)
      .sort((a, b) => (resumeMap[b.id]?.updatedAt || 0) - (resumeMap[a.id]?.updatedAt || 0))
  }, [playableRecordings, resumeMap])

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase()
    return logs.filter((entry) => {
      if (logLevelFilter !== 'all' && entry.level.toLowerCase() !== logLevelFilter) return false
      if (!q) return true
      return entry.message.toLowerCase().includes(q) || entry.level.toLowerCase().includes(q)
    })
  }, [logs, logLevelFilter, logSearch])

  const totalRecordingsBytes = useMemo(
    () => recordings.reduce((acc, r) => acc + (r.exists ? r.file_size : 0), 0),
    [recordings]
  )

  const detailStream = useMemo(
    () => (detailState ? streams.find((s) => s.id === detailState.streamId) || null : null),
    [detailState, streams]
  )

  // Actions
  const handleSaveStream = async (payload: StreamPayload, id?: number) => {
    if (id) {
      await updateStream(id, payload)
      pushToast('success', `Updated source "${payload.name}"`)
    } else {
      await createStream(payload)
      pushToast('success', `Added source "${payload.name}"`)
    }
    await refreshStreamsAndRecordings()
  }

  const handleProbe = async (stream: StreamItem) => {
    setBusyAction(`probe-${stream.id}`)
    try {
      const res = await probeStream(stream.id)
      pushToast(
        'success',
        `${stream.name} is live (${res.qualities.slice(0, 4).join(', ')})`
      )
    } catch (err) {
      pushToast('error', `${stream.name}: ${err instanceof Error ? err.message : 'Offline'}`)
    } finally {
      setBusyAction(null)
      await listStreams().then(setStreams).catch(() => undefined)
    }
  }

  const handleProbeAll = async () => {
    if (!streams.length) return
    setBusyAction('probe-all')
    let liveCount = 0
    for (const s of streams) {
      try {
        await probeStream(s.id)
        liveCount++
      } catch {
        // continue
      }
    }
    await listStreams().then(setStreams).catch(() => undefined)
    setBusyAction(null)
    pushToast('info', `Availability check complete: ${liveCount} of ${streams.length} live`)
  }

  const handleStartRecord = async (stream: StreamItem) => {
    setBusyAction(`rec-${stream.id}`)
    try {
      await startRecording(stream.id)
      pushToast('success', `Recording started for ${stream.name}`)
      await refreshStreamsAndRecordings()
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to start recording')
    } finally {
      setBusyAction(null)
    }
  }

  const handleStopRecord = async (stream: StreamItem) => {
    setBusyAction(`stop-${stream.id}`)
    try {
      await stopRecording(stream.id)
      pushToast('info', `Finalizing recording for ${stream.name}…`)
      await refreshStreamsAndRecordings()
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Failed to stop recording')
    } finally {
      setBusyAction(null)
    }
  }

  const handleStartPreview = async (stream: StreamItem) => {
    setBusyAction(`preview-${stream.id}`)
    try {
      const res = await startPreview(stream.id)
      if (res.state === 'error' && res.error) {
        pushToast('error', `${stream.name}: ${res.error}`)
      }
      await listStreams().then(setStreams).catch(() => undefined)
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Could not start live preview')
    } finally {
      setBusyAction(null)
    }
  }

  const handleStopPreview = async (stream: StreamItem) => {
    setBusyAction(`preview-${stream.id}`)
    try {
      await stopPreview(stream.id)
      await listStreams().then(setStreams).catch(() => undefined)
    } catch {
      // ignore
    } finally {
      setBusyAction(null)
    }
  }

  const handleStartTimeShift = async (stream: StreamItem) => {
    setBusyAction(`timeshift-${stream.id}`)
    try {
      const res = await startTimeShift(stream.id)
      if (res.state === 'error' && res.error) {
        pushToast('error', `${stream.name}: ${res.error}`)
      }
      await listStreams().then(setStreams).catch(() => undefined)
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Could not start time-shift buffer')
    } finally {
      setBusyAction(null)
    }
  }

  const handleStopTimeShift = async (stream: StreamItem) => {
    try {
      await stopTimeShift(stream.id)
      await listStreams().then(setStreams).catch(() => undefined)
    } catch {
      // ignore
    }
  }

  const requestDeleteStream = (stream: StreamItem) => {
    setConfirmState({
      title: 'Remove Stream Source',
      message: `Remove "${stream.name}" from your channel list? Existing recording files on disk will not be deleted.`,
      confirmLabel: 'Remove Source',
      action: async () => {
        await deleteStream(stream.id)
        if (detailState?.streamId === stream.id) setDetailState(null)
        pushToast('info', `Removed "${stream.name}"`)
        await refreshStreamsAndRecordings()
      },
    })
  }

  const requestDeleteRecording = (rec: RecordingItem) => {
    setConfirmState({
      title: 'Delete Recording',
      message: `Permanently delete the recording for "${rec.stream_name}" (${formatBytes(rec.file_size)}) from disk?`,
      confirmLabel: 'Delete Permanently',
      action: async () => {
        await deleteRecording(rec.id)
        clearResumePosition(rec.id)
        setResumeMap(loadResumeMap())
        if (playingRec?.id === rec.id) setPlayingRec(null)
        pushToast('info', `Deleted recording "${rec.stream_name}"`)
        await listRecordings().then(setRecordings).catch(() => undefined)
      },
    })
  }

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!settingsDraft) return
    setBusyAction('save-settings')
    try {
      const updated = await saveSettings(settingsDraft)
      setSettings(updated)
      setSettingsDraft(updated)
      pushToast('success', 'Studio settings saved')
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Could not save settings')
    } finally {
      setBusyAction(null)
    }
  }

  const openDetail = (stream: StreamItem, mode: 'preview' | 'timeshift') => {
    setDetailState({ streamId: stream.id, mode })
    if (mode === 'preview' && !stream.preview) {
      void handleStartPreview(stream)
    } else if (mode === 'timeshift' && !stream.timeshift) {
      void handleStartTimeShift(stream)
    }
  }

  const handleOpenInOsBrowser = async (targetUrl: string) => {
    const trimmed = targetUrl.trim()
    if (!/^https?:\/\//i.test(trimmed)) {
      pushToast('error', 'Enter a valid HTTP or HTTPS URL.')
      return
    }
    try {
      const opened = await openExternalBrowser(trimmed)
      if (opened) {
        pushToast('info', 'Opened URL in your system browser.')
      }
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : 'Could not open external browser.')
    }
  }

  const navGroups: {
    label: string
    items: { id: NavSection; label: string; icon: typeof LayoutGrid; count?: number }[]
  }[] = [
    {
      label: 'Operations',
      items: [
        { id: 'overview', label: 'Control Room', icon: LayoutGrid },
        { id: 'monitors', label: 'Live Monitors', icon: Tv, count: liveStreams.length },
        { id: 'streams', label: 'Stream Manager', icon: Radio, count: streams.length },
      ],
    },
    {
      label: 'Media Archive',
      items: [
        {
          id: 'recordings',
          label: 'Recordings',
          icon: Disc,
          count: activeRecordingStreams.length || undefined,
        },
        { id: 'library', label: 'Playback Library', icon: Film, count: playableRecordings.length },
        { id: 'browser', label: 'Site Browser', icon: Globe },
      ],
    },
    {
      label: 'System',
      items: [
        { id: 'logs', label: 'Activity Log', icon: ScrollText },
        { id: 'settings', label: 'Settings', icon: SettingsIcon },
      ],
    },
  ]

  const viewTitles: Record<NavSection, { title: string; subtitle: string }> = {
    overview: {
      title: 'Control Room',
      subtitle: 'Live capture status, channel matrix, and system throughput',
    },
    monitors: {
      title: 'Live Monitors',
      subtitle: 'Multi-view independent HLS monitoring wall',
    },
    recordings: {
      title: 'Recordings',
      subtitle: 'Active FFmpeg pipelines and recorded archive files',
    },
    library: {
      title: 'Playback Library',
      subtitle: 'On-demand review with automatic resume positions',
    },
    streams: {
      title: 'Stream Manager',
      subtitle: 'Configure sources, containers, monitoring, and auto-record rules',
    },
    browser: {
      title: 'Site Browser',
      subtitle: 'Launch channels in your native browser and register new feeds',
    },
    logs: {
      title: 'Activity Log',
      subtitle: 'Chronological operational events and diagnostics trail',
    },
    settings: {
      title: 'Settings & Diagnostics',
      subtitle: 'Storage quotas, FFmpeg pipeline parameters, and engine health',
    },
  }

  const diskUsedPct =
    system.disk.total > 0
      ? Math.min(100, Math.round(((system.disk.total - system.disk.free) / system.disk.total) * 100))
      : 0

  const isSecondaryNav =
    nav === 'streams' || nav === 'browser' || nav === 'logs' || nav === 'settings'

  return (
    <div className="flex h-[100dvh] w-screen overflow-hidden bg-[#090c11] text-[#e6edf5]">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-[244px] shrink-0 flex-col border-r border-[#222c3a] bg-[#0c1017]">
        {/* Brand Header */}
        <div className="flex h-14 items-center justify-between border-b border-[#222c3a] px-4">
          <div className="flex items-center gap-2.5">
            <img
              src="/icon.png"
              alt="StreamX Studio"
              referrerPolicy="no-referrer"
              className="h-8 w-8 rounded-lg border border-[#222c3a] object-cover"
            />
            <div>
              <div className="font-display text-sm font-bold tracking-tight text-white">
                StreamX Studio
              </div>
              <div className="text-[10px] text-[#7c8da3]">
                {isTauriRuntime() ? 'Rust · Tauri Desktop' : 'Studio Control Desk'}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="rounded p-1 text-[#7c8da3] hover:text-white lg:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
          {navGroups.map((group) => (
            <div key={group.label}>
              <div className="mb-1.5 px-2.5 text-[11px] font-medium text-[#5e7087]">
                {group.label}
              </div>
              <div className="space-y-0.5">
                {group.items.map((item) => {
                  const Icon = item.icon
                  const active = nav === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setNav(item.id)
                        setMobileMenuOpen(false)
                      }}
                      className={`flex w-full items-center justify-between rounded px-2.5 py-2 text-left text-[13px] font-medium transition-colors ${
                        active
                          ? 'bg-[#16202e] text-white'
                          : 'text-[#9aa8bc] hover:bg-[#121923] hover:text-[#e6edf5]'
                      }`}
                    >
                      <span className="flex items-center gap-2.5">
                        <Icon
                          className={`h-4 w-4 ${active ? 'text-[#00d4b8]' : 'text-[#6c7d94]'}`}
                        />
                        {item.label}
                      </span>
                      {typeof item.count === 'number' && item.count > 0 && (
                        <span
                          className={`font-mono text-[11px] tabular-nums ${
                            item.id === 'recordings'
                              ? 'text-[#f43f5e] font-semibold'
                              : active
                                ? 'text-[#00d4b8]'
                                : 'text-[#64748b]'
                          }`}
                        >
                          {item.count}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </nav>

        {/* Bottom Real Hardware Telemetry Readout */}
        <div className="border-t border-[#222c3a] bg-[#0a0d13] px-4 py-3 text-[11px]">
          <div className="mb-2 flex items-center justify-between text-[#7c8da3]">
            <span className="font-medium">System Resources</span>
            {system.disk.low && (
              <span className="font-medium text-[#f59e0b]">Low Disk</span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 font-mono tabular-nums">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1 text-[#6c7d94]">
                <Cpu className="h-3 w-3" /> CPU
              </span>
              <span className="text-[#cbd5e1]">{system.cpu.toFixed(0)}%</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1 text-[#6c7d94]">
                <Activity className="h-3 w-3" /> RAM
              </span>
              <span className="text-[#cbd5e1]">{system.ram.toFixed(0)}%</span>
            </div>
            <div className="flex items-center justify-between col-span-2">
              <span className="inline-flex items-center gap-1 text-[#6c7d94]">
                <Wifi className="h-3 w-3" /> I/O Rate
              </span>
              <span className="text-[#cbd5e1]">{formatRate(system.network_bps)}</span>
            </div>
            <div className="col-span-2 pt-1">
              <div className="mb-1 flex items-center justify-between">
                <span className="inline-flex items-center gap-1 text-[#6c7d94]">
                  <HardDrive className="h-3 w-3" /> Disk Free
                </span>
                <span className={system.disk.low ? 'text-[#f59e0b]' : 'text-[#cbd5e1]'}>
                  {formatBytes(system.disk.free)}
                </span>
              </div>
              <div className="h-1 w-full overflow-hidden rounded-full bg-[#1b2431]">
                <div
                  className={`h-full transition-all ${
                    system.disk.low ? 'bg-[#f59e0b]' : 'bg-[#00d4b8]'
                  }`}
                  style={{ width: `${diskUsedPct}%` }}
                />
              </div>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Bar (safe-area aware for Android edge-to-edge) */}
        <header className="pt-safe shrink-0 border-b border-[#222c3a] bg-[#0c1017]/95 backdrop-blur-md">
          <div className="flex h-14 items-center justify-between gap-3 px-4 lg:px-5">
            <div className="flex min-w-0 items-center gap-2.5">
              <img
                src="/icon.png"
                alt="StreamX Studio"
                referrerPolicy="no-referrer"
                className="h-8 w-8 shrink-0 rounded-lg border border-[#222c3a] object-cover lg:hidden"
              />
              <div className="min-w-0">
                <h1 className="truncate font-display text-[15px] font-bold text-white lg:text-base">
                  {viewTitles[nav].title}
                </h1>
                <p className="hidden truncate text-xs text-[#7c8da3] lg:block">
                  {viewTitles[nav].subtitle}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {activeRecordingStreams.length > 0 && (
                <button
                  type="button"
                  onClick={() => setNav('recordings')}
                  className="inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-2.5 text-xs font-medium text-[#fda4af] hover:bg-[#f43f5e]/20 lg:h-8 lg:rounded"
                >
                  <span className="h-2 w-2 animate-pulse rounded-full bg-[#f43f5e]" />
                  <span className="font-mono tabular-nums">{activeRecordingStreams.length}</span> REC
                </button>
              )}

              {(nav === 'overview' || nav === 'streams' || nav === 'monitors') && streams.length > 0 && (
                <button
                  type="button"
                  disabled={busyAction === 'probe-all'}
                  onClick={() => void handleProbeAll()}
                  className="hidden lg:inline-flex items-center gap-1.5 whitespace-nowrap rounded border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs font-medium text-[#cbd5e1] hover:border-[#00d4b8] hover:text-white disabled:opacity-50"
                >
                  {busyAction === 'probe-all' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <SearchCheck className="h-3.5 w-3.5" />
                  )}
                  Probe All
                </button>
              )}

              <button
                type="button"
                onClick={() => void refreshAll(false)}
                title="Refresh studio state"
                aria-label="Refresh studio state"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-[#2a3647] bg-[#161d27] text-[#9aa8bc] active:scale-95 hover:text-white lg:h-8 lg:w-8 lg:rounded"
              >
                <RefreshCw className="h-4 w-4 lg:h-3.5 lg:w-3.5" />
              </button>

              <button
                type="button"
                onClick={() => setEditorState({ open: true, editing: null })}
                aria-label="Add stream source"
                className="inline-flex h-10 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#00d4b8] px-3 text-xs font-semibold text-[#051412] active:scale-95 hover:bg-[#19e6cb] lg:h-8 lg:rounded lg:px-3.5"
              >
                <Plus className="h-4 w-4 lg:h-3.5 lg:w-3.5" />
                <span className="hidden sm:inline">Add Source</span>
                <span className="sm:hidden">Add</span>
              </button>
            </div>
          </div>
        </header>

        {/* Main Workspace Canvas */}
        <main className="flex-1 overflow-y-auto px-4 pt-4 pb-[calc(5.5rem+env(safe-area-inset-bottom,0px))] lg:p-6">
          {initialLoading ? (
            <div className="flex h-64 flex-col items-center justify-center gap-2 text-sm text-[#7c8da3]">
              <Loader2 className="h-6 w-6 animate-spin text-[#00d4b8]" />
              <span>Initializing StreamX Studio…</span>
            </div>
          ) : (
            <div className="mx-auto max-w-[1440px] space-y-5 lg:space-y-6">
              {/* Low disk warning banner */}
              {system.disk.low && (
                <div className="flex items-center justify-between gap-3 rounded-md border border-[#f59e0b]/40 bg-[#f59e0b]/10 px-4 py-2.5 text-xs text-[#fcd34d]">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    <span>
                      Low free disk space on recording drive ({formatBytes(system.disk.free)}{' '}
                      remaining). Free up space or adjust thresholds in Settings.
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setNav('settings')}
                    className="shrink-0 font-medium underline hover:text-white"
                  >
                    Open Settings
                  </button>
                </div>
              )}

              {/* ==================== 1. CONTROL ROOM ==================== */}
              {nav === 'overview' && (
                <>
                  {/* KPI Strip */}
                  <section className="grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
                    <div className="rounded-xl border border-[#222c3a] bg-[#10151d] p-3.5 lg:rounded-md lg:p-4">
                      <div className="text-xs text-[#7c8da3]">Active Recordings</div>
                      <div className="mt-1.5 flex items-baseline justify-between lg:mt-2">
                        <span className="font-display text-2xl font-bold tabular-nums text-white">
                          {activeRecordingStreams.length}
                        </span>
                        <span className="font-mono text-xs tabular-nums text-[#64748b]">
                          / {settings?.max_recordings || '4'} limit
                        </span>
                      </div>
                    </div>

                    <div className="rounded-xl border border-[#222c3a] bg-[#10151d] p-3.5 lg:rounded-md lg:p-4">
                      <div className="text-xs text-[#7c8da3]">Configured Sources</div>
                      <div className="mt-1.5 flex items-baseline justify-between lg:mt-2">
                        <span className="font-display text-2xl font-bold tabular-nums text-white">
                          {streams.length}
                        </span>
                        <span className="font-mono text-xs tabular-nums text-[#00d4b8]">
                          {liveStreams.length} live
                        </span>
                      </div>
                    </div>

                    <div className="rounded-xl border border-[#222c3a] bg-[#10151d] p-3.5 lg:rounded-md lg:p-4">
                      <div className="text-xs text-[#7c8da3]">Archive Footprint</div>
                      <div className="mt-1.5 flex items-baseline justify-between lg:mt-2">
                        <span className="font-display text-xl font-bold tabular-nums text-white sm:text-2xl">
                          {formatBytes(totalRecordingsBytes)}
                        </span>
                        <span className="font-mono text-xs tabular-nums text-[#64748b]">
                          {recordings.length} files
                        </span>
                      </div>
                    </div>

                    <div className="rounded-xl border border-[#222c3a] bg-[#10151d] p-3.5 lg:rounded-md lg:p-4">
                      <div className="text-xs text-[#7c8da3]">Storage Available</div>
                      <div className="mt-1.5 flex items-baseline justify-between lg:mt-2">
                        <span className="font-display text-xl font-bold tabular-nums text-white sm:text-2xl">
                          {formatBytes(system.disk.free)}
                        </span>
                        <span className="font-mono text-xs tabular-nums text-[#64748b]">
                          {formatRate(system.network_bps)}
                        </span>
                      </div>
                    </div>
                  </section>

                  {/* Active Capture Pipelines */}
                  {activeRecordingStreams.length > 0 && (
                    <section className="overflow-hidden rounded-xl border border-[#222c3a] bg-[#10151d] lg:rounded-md">
                      <div className="flex items-center justify-between border-b border-[#222c3a] px-4 py-3">
                        <div className="flex items-center gap-2">
                          <span className="h-2 w-2 animate-pulse rounded-full bg-[#f43f5e]" />
                          <h2 className="font-display text-sm font-semibold text-white">
                            Active Capture Pipelines
                          </h2>
                        </div>
                        <span className="font-mono text-xs tabular-nums text-[#7c8da3]">
                          {activeRecordingStreams.length} running
                        </span>
                      </div>
                      <div className="divide-y divide-[#1b2330]">
                        {activeRecordingStreams.map((stream) => (
                          <div
                            key={stream.id}
                            className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span className="truncate text-sm font-semibold text-white">
                                  {stream.name}
                                </span>
                                <span className="text-xs text-[#7c8da3]">
                                  {stream.group_name} · {stream.container.toUpperCase()}
                                </span>
                                {stream.session?.state === 'reconnecting' && (
                                  <span className="font-mono text-[11px] font-medium text-[#fbbf24]">
                                    Reconnecting ({stream.session.retry_count || 1}/5)
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[11px] text-[#64748b]">
                                {stream.session?.state === 'reconnecting' && stream.session.error
                                  ? stream.session.error
                                  : stream.session?.path}
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-4 sm:justify-end">
                              <div className="font-mono text-xs tabular-nums sm:text-right">
                                <div className="text-white">
                                  {formatDuration(stream.session?.duration || 0)}
                                </div>
                                <div className="text-[#7c8da3]">
                                  {formatBytes(stream.session?.file_size || 0)}
                                  {stream.session?.resolution
                                    ? ` · ${stream.session.resolution}`
                                    : ''}
                                </div>
                              </div>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => openDetail(stream, 'preview')}
                                  className="min-h-[40px] rounded-lg border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs font-medium text-[#cbd5e1] active:scale-95 hover:text-white lg:min-h-0 lg:rounded"
                                >
                                  Monitor
                                </button>
                                <button
                                  type="button"
                                  disabled={busyAction === `stop-${stream.id}`}
                                  onClick={() => void handleStopRecord(stream)}
                                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg bg-[#f43f5e] px-3.5 py-1.5 text-xs font-semibold text-white active:scale-95 hover:bg-[#e11d48] lg:min-h-0 lg:rounded lg:px-2.5"
                                >
                                  <Square className="h-3 w-3 fill-current" />
                                  Stop
                                </button>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Source Deck */}
                  <section className="space-y-3">
                    <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                      <div className="flex items-center justify-between">
                        <h2 className="font-display text-sm font-semibold text-white">
                          Channel Matrix
                        </h2>
                        {streams.length > 0 && (
                          <button
                            type="button"
                            disabled={busyAction === 'probe-all'}
                            onClick={() => void handleProbeAll()}
                            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs font-medium text-[#cbd5e1] active:scale-95 hover:border-[#00d4b8] hover:text-white disabled:opacity-50 lg:hidden"
                          >
                            {busyAction === 'probe-all' ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <SearchCheck className="h-3.5 w-3.5" />
                            )}
                            Probe All
                          </button>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="relative flex-1 sm:flex-initial">
                          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#5c6c82] sm:left-2.5 sm:h-3.5 sm:w-3.5" />
                          <input
                            type="text"
                            value={streamSearch}
                            onChange={(e) => setStreamSearch(e.target.value)}
                            placeholder="Filter channels…"
                            className="min-h-[44px] w-full rounded-lg border border-[#222c3a] bg-[#10151d] py-2 pl-9 pr-3 text-sm text-white placeholder-[#5c6c82] focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:w-48 sm:rounded sm:py-1.5 sm:pl-8 sm:text-xs"
                          />
                        </div>
                        <StudioSelect
                          value={groupFilter}
                          options={groups}
                          onChange={setGroupFilter}
                          className="w-32 shrink-0 sm:w-36"
                          ariaLabel="Filter by group"
                        />
                      </div>
                    </div>

                    {filteredStreams.length === 0 ? (
                      <div className="flex flex-col items-center justify-center rounded-md border border-dashed border-[#263242] bg-[#0e131b] px-6 py-14 text-center">
                        <Radio className="h-7 w-7 text-[#475569]" />
                        <h3 className="mt-3 font-display text-sm font-semibold text-white">
                          {streams.length === 0
                            ? 'No stream sources configured yet'
                            : 'No channels match your current filter'}
                        </h3>
                        <p className="mt-1 max-w-md text-xs text-[#7c8da3]">
                          Add a Stripchat room URL or direct HLS (.m3u8) feed to monitor live
                          availability, preview, time-shift, and record in parallel.
                        </p>
                        {streams.length === 0 && (
                          <button
                            type="button"
                            onClick={() => setEditorState({ open: true, editing: null })}
                            className="mt-4 inline-flex items-center gap-1.5 rounded bg-[#00d4b8] px-3.5 py-2 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            Add First Source
                          </button>
                        )}
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 lg:gap-4 xl:grid-cols-3">
                        {filteredStreams.map((stream) => {
                          const recActive = isRecordingActiveState(stream.session?.state)
                          const isLive = stream.availability.state === 'live'
                          const isOffline = stream.availability.state === 'offline'
                          return (
                            <div
                              key={stream.id}
                              className="flex flex-col justify-between rounded-xl border border-[#222c3a] bg-[#10151d] p-4 transition-colors hover:border-[#324156] lg:rounded-md"
                            >
                              <div>
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0">
                                    <button
                                      type="button"
                                      onClick={() => openDetail(stream, 'preview')}
                                      className="truncate text-left font-display text-[15px] font-semibold text-white hover:text-[#00d4b8] sm:text-sm"
                                    >
                                      {stream.name}
                                    </button>
                                    <div className="mt-0.5 text-xs text-[#7c8da3]">
                                      {stream.group_name} · {stream.quality} ·{' '}
                                      {stream.container.toUpperCase()}
                                      {stream.auto_record ? ' · Auto-Rec' : ''}
                                    </div>
                                  </div>

                                  <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium">
                                    {recActive ? (
                                      stream.session?.state === 'reconnecting' ? (
                                        <span className="inline-flex items-center gap-1.5 font-mono text-[#fbbf24]">
                                          <span className="h-2 w-2 animate-pulse rounded-full bg-[#f59e0b]" />
                                          Retry {stream.session.retry_count || 1}/5
                                        </span>
                                      ) : (
                                        <span className="inline-flex items-center gap-1.5 text-[#fb7185]">
                                          <span className="h-2 w-2 animate-pulse rounded-full bg-[#f43f5e]" />
                                          REC
                                        </span>
                                      )
                                    ) : isLive ? (
                                      <span className="inline-flex items-center gap-1.5 text-[#00d4b8]">
                                        <span className="h-2 w-2 rounded-full bg-[#00d4b8]" />
                                        Live
                                      </span>
                                    ) : isOffline ? (
                                      <span className="text-[#64748b]">Offline</span>
                                    ) : (
                                      <span className="text-[#8b9bb0]">Idle</span>
                                    )}
                                  </div>
                                </div>

                                <div className="mt-2 truncate font-mono text-[11px] text-[#5c6c82]">
                                  {stream.url}
                                </div>

                                {recActive && stream.session && (
                                  <div className="mt-3 flex items-center justify-between border-t border-[#1b2330] pt-2.5 font-mono text-xs tabular-nums text-[#cbd5e1]">
                                    <span>{formatDuration(stream.session.duration)}</span>
                                    <span>{formatBytes(stream.session.file_size)}</span>
                                  </div>
                                )}

                                {!recActive && stream.availability.error && (
                                  <div className="mt-2.5 truncate text-[11px] text-[#d97706]">
                                    {stream.availability.error}
                                  </div>
                                )}
                              </div>

                              <div className="mt-4 flex flex-col gap-2 border-t border-[#1c2431] pt-3 sm:flex-row sm:items-center sm:justify-between">
                                <div className="grid grid-cols-3 gap-2 sm:flex sm:items-center sm:gap-1.5">
                                  {recActive ? (
                                    <button
                                      type="button"
                                      disabled={busyAction === `stop-${stream.id}`}
                                      onClick={() => void handleStopRecord(stream)}
                                      className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg bg-[#f43f5e] px-2.5 py-2 text-xs font-semibold text-white active:scale-95 hover:bg-[#e11d48] sm:min-h-0 sm:rounded sm:py-1.5"
                                    >
                                      <Square className="h-3.5 w-3.5 fill-current sm:h-3 sm:w-3" />
                                      Stop
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={busyAction === `rec-${stream.id}`}
                                      onClick={() => void handleStartRecord(stream)}
                                      className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg border border-[#f43f5e]/45 bg-[#f43f5e]/12 px-2.5 py-2 text-xs font-medium text-[#fda4af] active:scale-95 hover:bg-[#f43f5e] hover:text-white sm:min-h-0 sm:rounded sm:py-1.5"
                                    >
                                      <Circle className="h-3.5 w-3.5 fill-current sm:h-3 sm:w-3" />
                                      Record
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    onClick={() => openDetail(stream, 'preview')}
                                    className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-2.5 py-2 text-xs font-medium text-[#cbd5e1] active:scale-95 hover:border-[#00d4b8] hover:text-white sm:min-h-0 sm:rounded sm:py-1.5"
                                  >
                                    <Tv className="h-3.5 w-3.5" />
                                    Watch
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => openDetail(stream, 'timeshift')}
                                    className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-2.5 py-2 text-xs font-medium text-[#cbd5e1] active:scale-95 hover:border-[#00d4b8] hover:text-white sm:min-h-0 sm:rounded sm:py-1.5"
                                    title="Time-Shift Playback"
                                  >
                                    <History className="h-3.5 w-3.5" />
                                    Shift
                                  </button>
                                </div>

                                <div className="flex items-center justify-end gap-2 sm:gap-1">
                                  <button
                                    type="button"
                                    disabled={busyAction === `probe-${stream.id}`}
                                    onClick={() => void handleProbe(stream)}
                                    title="Check availability"
                                    className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-[#222c3a] bg-[#0c1017] px-3 text-xs text-[#9aa8bc] active:scale-95 hover:bg-[#1a2230] hover:text-[#00d4b8] sm:h-7 sm:w-7 sm:flex-initial sm:border-0 sm:bg-transparent sm:px-0"
                                  >
                                    {busyAction === `probe-${stream.id}` ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                    ) : (
                                      <SearchCheck className="h-3.5 w-3.5" />
                                    )}
                                    <span className="sm:hidden">Probe</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setEditorState({ open: true, editing: stream })
                                    }
                                    title="Edit source"
                                    className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg border border-[#222c3a] bg-[#0c1017] px-3 text-xs text-[#9aa8bc] active:scale-95 hover:bg-[#1a2230] hover:text-white sm:h-7 sm:w-7 sm:flex-initial sm:border-0 sm:bg-transparent sm:px-0"
                                  >
                                    <Pencil className="h-3.5 w-3.5" />
                                    <span className="sm:hidden">Edit</span>
                                  </button>
                                </div>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </section>
                </>
              )}

              {/* ==================== 2. LIVE MONITORS ==================== */}
              {nav === 'monitors' && (
                <section className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="text-xs text-[#8b9bb0]">
                      <span className="font-medium text-[#00d4b8]">{liveMonitorStreams.length} live</span>{' '}
                      · {activePreviews.length} active monitor{activePreviews.length === 1 ? '' : 's'}{' '}
                      · Showing only channels currently live
                    </div>
                    <div className="flex items-center gap-2">
                      <StudioSelect
                        value={groupFilter}
                        options={groups}
                        onChange={setGroupFilter}
                        className="w-36"
                        ariaLabel="Filter monitors by group"
                      />
                      {streams.length > 0 && (
                        <button
                          type="button"
                          disabled={busyAction === 'probe-all'}
                          onClick={() => void handleProbeAll()}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs font-medium text-[#cbd5e1] active:scale-95 hover:border-[#00d4b8] hover:text-white disabled:opacity-50 lg:hidden"
                        >
                          {busyAction === 'probe-all' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <SearchCheck className="h-3.5 w-3.5" />
                          )}
                          Probe
                        </button>
                      )}
                      <div className="hidden rounded border border-[#222c3a] bg-[#10151d] p-0.5 text-xs lg:flex">
                        <button
                          type="button"
                          onClick={() => setMonitorCols(2)}
                          className={`rounded px-2.5 py-1 ${
                            monitorCols === 2
                              ? 'bg-[#1c2635] text-[#00d4b8] font-medium'
                              : 'text-[#8b9bb0]'
                          }`}
                        >
                          2× Grid
                        </button>
                        <button
                          type="button"
                          onClick={() => setMonitorCols(3)}
                          className={`rounded px-2.5 py-1 ${
                            monitorCols === 3
                              ? 'bg-[#1c2635] text-[#00d4b8] font-medium'
                              : 'text-[#8b9bb0]'
                          }`}
                        >
                          3× Grid
                        </button>
                      </div>
                    </div>
                  </div>

                  {liveMonitorStreams.length === 0 ? (
                    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[#263242] bg-[#0e131b] px-6 py-14 text-center lg:rounded-md">
                      <Tv className="h-7 w-7 text-[#475569]" />
                      <div className="mt-3 font-display text-sm font-semibold text-white">
                        {streams.length === 0
                          ? 'No channels configured'
                          : 'No channels are live right now'}
                      </div>
                      <p className="mt-1 max-w-md text-xs text-[#7c8da3]">
                        {streams.length === 0
                          ? 'Add a stream source to monitor live channels here.'
                          : 'Live Monitors only shows channels currently broadcasting. Run Probe All to refresh availability.'}
                      </p>
                      {streams.length > 0 && (
                        <button
                          type="button"
                          disabled={busyAction === 'probe-all'}
                          onClick={() => void handleProbeAll()}
                          className="mt-4 inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-4 py-2 text-xs font-medium text-[#e6edf5] active:scale-95 hover:border-[#00d4b8] hover:text-white disabled:opacity-50 lg:min-h-0 lg:rounded"
                        >
                          {busyAction === 'probe-all' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <SearchCheck className="h-3.5 w-3.5" />
                          )}
                          Probe All Channels
                        </button>
                      )}
                    </div>
                  ) : (
                    <div
                      className={`grid grid-cols-1 gap-4 ${
                        monitorCols === 3 ? 'md:grid-cols-2 xl:grid-cols-3' : 'lg:grid-cols-2'
                      }`}
                    >
                      {liveMonitorStreams.map((stream) => {
                        const previewActive = Boolean(
                          stream.preview &&
                            (stream.preview.state === 'playing' ||
                              stream.preview.state === 'starting')
                        )
                        const recActive = isRecordingActiveState(stream.session?.state)
                        return (
                          <div
                            key={stream.id}
                            className="overflow-hidden rounded-xl border border-[#222c3a] bg-[#10151d] lg:rounded-md"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1d2633] px-3.5 py-2.5">
                              <div className="min-w-0">
                                <div className="truncate font-display text-sm font-semibold text-white sm:text-xs">
                                  {stream.name}
                                </div>
                                <div className="text-[11px] text-[#7c8da3]">
                                  {stream.group_name} · {stream.quality}
                                  {recActive && stream.session
                                    ? ` · REC ${formatDuration(stream.session.duration)}`
                                    : ''}
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5">
                                {previewActive ? (
                                  <button
                                    type="button"
                                    onClick={() => void handleStopPreview(stream)}
                                    className="min-h-[38px] rounded-lg border border-[#2a3647] bg-[#161d27] px-3 py-1 text-xs text-[#cbd5e1] active:scale-95 hover:text-[#fda4af] sm:min-h-0 sm:rounded sm:px-2 sm:text-[11px]"
                                  >
                                    Stop Feed
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={busyAction === `preview-${stream.id}`}
                                    onClick={() => void handleStartPreview(stream)}
                                    className="min-h-[38px] rounded-lg bg-[#00d4b8] px-3 py-1 text-xs font-semibold text-[#051412] active:scale-95 hover:bg-[#19e6cb] sm:min-h-0 sm:rounded sm:px-2.5 sm:text-[11px]"
                                  >
                                    Start Feed
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openDetail(stream, 'timeshift')}
                                  className="min-h-[38px] rounded-lg border border-[#2a3647] bg-[#161d27] px-3 py-1 text-xs text-[#cbd5e1] active:scale-95 hover:text-white sm:min-h-0 sm:rounded sm:px-2 sm:text-[11px]"
                                >
                                  Time-Shift
                                </button>
                              </div>
                            </div>
                            <div className="p-2.5">
                              <VideoPreview
                                src={stream.preview?.url || ''}
                                active={previewActive}
                                title={stream.name}
                                muted
                                compact
                                gstreamerReady={health?.gstreamer_ready ?? true}
                                gstreamerMissing={health?.gstreamer_missing}
                                errorText={stream.preview?.error}
                                onRetry={() => void handleStartPreview(stream)}
                                onNotice={pushToast}
                              />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </section>
              )}

              {/* ==================== 3. RECORDINGS ==================== */}
              {nav === 'recordings' && (
                <section className="space-y-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
                    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                      <div className="relative flex-1 sm:flex-initial">
                        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#5c6c82] sm:left-2.5 sm:h-3.5 sm:w-3.5" />
                        <input
                          type="text"
                          value={recSearch}
                          onChange={(e) => setRecSearch(e.target.value)}
                          placeholder="Search recordings…"
                          className="min-h-[44px] w-full rounded-lg border border-[#222c3a] bg-[#10151d] py-2 pl-9 pr-3 text-sm text-white placeholder-[#5c6c82] focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:w-56 sm:rounded sm:py-1.5 sm:pl-8 sm:text-xs"
                        />
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="date"
                          value={recDateFilter}
                          onChange={(e) => setRecDateFilter(e.target.value)}
                          className="min-h-[44px] flex-1 rounded-lg border border-[#222c3a] bg-[#10151d] px-3 py-2 text-sm text-[#cbd5e1] focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:flex-initial sm:rounded sm:px-2.5 sm:py-1.5 sm:text-xs"
                        />
                        {recDateFilter && (
                          <button
                            type="button"
                            onClick={() => setRecDateFilter('')}
                            className="min-h-[44px] px-2 text-xs text-[#7c8da3] hover:text-white sm:min-h-0"
                          >
                            Clear date
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 text-xs text-[#7c8da3] sm:justify-end">
                      <span className="font-mono tabular-nums">
                        {filteredRecordings.length} items · {formatBytes(totalRecordingsBytes)}
                      </span>
                      {isTauriRuntime() && settings?.recording_dir && (
                        <button
                          type="button"
                          onClick={() => void openPath(settings.recording_dir)}
                          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs text-[#cbd5e1] hover:text-white sm:min-h-0 sm:rounded sm:px-2.5"
                        >
                          <FolderOpen className="h-3.5 w-3.5" />
                          Open Folder
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Mobile Recording Cards */}
                  <div className="space-y-3 md:hidden">
                    {filteredRecordings.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[#263242] bg-[#0e131b] px-4 py-12 text-center text-xs text-[#7c8da3]">
                        No recordings found.
                      </div>
                    ) : (
                      filteredRecordings.map((rec) => {
                        const active = isRecordingActiveState(rec.status)
                        return (
                          <div
                            key={rec.id}
                            className="rounded-xl border border-[#222c3a] bg-[#10151d] p-4 space-y-3"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="truncate font-display text-sm font-semibold text-white">
                                  {rec.stream_name}
                                </div>
                                <div className="mt-0.5 font-mono text-xs tabular-nums text-[#7c8da3]">
                                  {rec.format.toUpperCase()} · {formatBytes(rec.file_size)} ·{' '}
                                  {formatDateTime(rec.started_at)}
                                </div>
                              </div>
                              <div className="shrink-0 text-xs font-medium">
                                {active ? (
                                  rec.status === 'reconnecting' ? (
                                    <span className="inline-flex items-center gap-1.5 text-[#fbbf24]">
                                      <span className="h-2 w-2 animate-pulse rounded-full bg-[#f59e0b]" />
                                      Retry {rec.progress?.retry_count || 1}/5
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1.5 text-[#fb7185]">
                                      <span className="h-2 w-2 animate-pulse rounded-full bg-[#f43f5e]" />
                                      {rec.progress
                                        ? formatDuration(rec.progress.duration)
                                        : rec.status}
                                    </span>
                                  )
                                ) : rec.status === 'completed' ? (
                                  <span className="text-[#00d4b8]">Completed</span>
                                ) : rec.status === 'interrupted' ? (
                                  <span className="text-[#f59e0b]">Recovered</span>
                                ) : (
                                  <span className="text-[#f43f5e] capitalize">{rec.status}</span>
                                )}
                              </div>
                            </div>

                            {rec.error && (
                              <div className="text-xs text-[#f59e0b]">{rec.error}</div>
                            )}

                            {!active && (
                              <div className="flex items-center gap-2 border-t border-[#1c2431] pt-3">
                                {rec.exists && rec.file_size > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setPlayingRec(rec)}
                                    className="inline-flex min-h-[42px] flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#00d4b8] px-3 text-xs font-semibold text-[#051412] active:scale-95"
                                  >
                                    <Play className="h-3.5 w-3.5 fill-current" />
                                    Play
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => requestDeleteRecording(rec)}
                                  className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-lg border border-[#2a3647] bg-[#161d27] px-3.5 text-xs font-medium text-[#fda4af] active:scale-95"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                  Delete
                                </button>
                              </div>
                            )}
                          </div>
                        )
                      })
                    )}
                  </div>

                  {/* Desktop Recordings Table */}
                  <div className="hidden overflow-x-auto rounded-md border border-[#222c3a] bg-[#10151d] md:block">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#222c3a] bg-[#0d1219] text-[#7c8da3]">
                        <tr>
                          <th className="px-4 py-3 font-medium">Channel</th>
                          <th className="px-4 py-3 font-medium">Status</th>
                          <th className="px-4 py-3 font-medium">Started</th>
                          <th className="px-4 py-3 font-medium">Format</th>
                          <th className="px-4 py-3 font-medium text-right">Size</th>
                          <th className="px-4 py-3 font-medium text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1b2330]">
                        {filteredRecordings.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="px-4 py-12 text-center text-[#7c8da3]">
                              No recordings found.
                            </td>
                          </tr>
                        ) : (
                          filteredRecordings.map((rec) => {
                            const active = isRecordingActiveState(rec.status)
                            return (
                              <tr key={rec.id} className="hover:bg-[#141b25]">
                                <td className="px-4 py-3">
                                  <div className="font-medium text-white">{rec.stream_name}</div>
                                  <div className="max-w-xs truncate font-mono text-[11px] text-[#5c6c82]">
                                    {rec.path}
                                  </div>
                                  {rec.error && (
                                    <div className="mt-0.5 max-w-md truncate text-[11px] text-[#f59e0b]">
                                      {rec.error}
                                    </div>
                                  )}
                                </td>
                                <td className="px-4 py-3">
                                  {active ? (
                                    rec.status === 'reconnecting' ? (
                                      <span className="inline-flex items-center gap-1.5 font-medium text-[#fbbf24]">
                                        <span className="h-2 w-2 animate-pulse rounded-full bg-[#f59e0b]" />
                                        Reconnecting ({rec.progress?.retry_count || 1}/5)
                                      </span>
                                    ) : (
                                      <span className="inline-flex items-center gap-1.5 font-medium text-[#fb7185] capitalize">
                                        <span className="h-2 w-2 animate-pulse rounded-full bg-[#f43f5e]" />
                                        {rec.status}
                                        {rec.progress
                                          ? ` · ${formatDuration(rec.progress.duration)}`
                                          : ''}
                                      </span>
                                    )
                                  ) : rec.status === 'completed' ? (
                                    <span className="text-[#00d4b8]">Completed</span>
                                  ) : rec.status === 'interrupted' ? (
                                    <span className="text-[#f59e0b]">Recovered</span>
                                  ) : (
                                    <span className="text-[#f43f5e] capitalize">{rec.status}</span>
                                  )}
                                </td>
                                <td className="px-4 py-3 font-mono tabular-nums text-[#9aa8bc]">
                                  {formatDateTime(rec.started_at)}
                                </td>
                                <td className="px-4 py-3 font-mono uppercase text-[#9aa8bc]">
                                  {rec.format}
                                </td>
                                <td className="px-4 py-3 text-right font-mono tabular-nums text-[#e6edf5]">
                                  {formatBytes(rec.file_size)}
                                </td>
                                <td className="px-4 py-3 text-right">
                                  <div className="inline-flex items-center gap-1.5">
                                    {!active && rec.exists && rec.file_size > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => setPlayingRec(rec)}
                                        className="inline-flex items-center gap-1 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1 text-xs text-[#cbd5e1] hover:border-[#00d4b8] hover:text-white"
                                      >
                                        <Play className="h-3 w-3" />
                                        Play
                                      </button>
                                    )}
                                    {isTauriRuntime() && rec.exists && (
                                      <button
                                        type="button"
                                        onClick={() => void openPath(rec.path)}
                                        title="Open file in system player"
                                        className="rounded border border-[#2a3647] bg-[#161d27] p-1.5 text-[#9aa8bc] hover:text-white"
                                      >
                                        <FolderOpen className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                    {!active && (
                                      <button
                                        type="button"
                                        onClick={() => requestDeleteRecording(rec)}
                                        title="Delete recording"
                                        className="rounded border border-[#2a3647] bg-[#161d27] p-1.5 text-[#9aa8bc] hover:border-[#f43f5e]/50 hover:text-[#fda4af]"
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* ==================== 4. PLAYBACK LIBRARY ==================== */}
              {nav === 'library' && (
                <section className="space-y-6">
                  {continueWatching.length > 0 && (
                    <div className="space-y-3">
                      <h2 className="font-display text-sm font-semibold text-white">
                        Continue Watching
                      </h2>
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                        {continueWatching.map((rec) => {
                          const entry = resumeMap[rec.id]
                          const pct =
                            entry && entry.duration > 0
                              ? Math.min(100, Math.round((entry.time / entry.duration) * 100))
                              : 0
                          return (
                            <div
                              key={rec.id}
                              onClick={() => setPlayingRec(rec)}
                              className="cursor-pointer rounded-md border border-[#222c3a] bg-[#10151d] p-4 transition-colors hover:border-[#00d4b8]/60"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="truncate font-display text-sm font-semibold text-white">
                                  {rec.stream_name}
                                </span>
                                <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-[#00d4b8]">
                                  <Clock className="h-3 w-3" />
                                  {formatDuration(entry?.time || 0)}
                                </span>
                              </div>
                              <div className="mt-1 text-xs text-[#7c8da3]">
                                {rec.format.toUpperCase()} · {formatBytes(rec.file_size)} ·{' '}
                                {formatDateTime(rec.started_at)}
                              </div>
                              <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-[#1e2736]">
                                <div
                                  className="h-full bg-[#00d4b8]"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )}

                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <h2 className="font-display text-sm font-semibold text-white">
                        All Playable Recordings ({playableRecordings.length})
                      </h2>
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5c6c82]" />
                        <input
                          type="text"
                          value={recSearch}
                          onChange={(e) => setRecSearch(e.target.value)}
                          placeholder="Search library…"
                          className="w-52 rounded border border-[#222c3a] bg-[#10151d] py-1.5 pl-8 pr-3 text-xs text-white placeholder-[#5c6c82] focus:border-[#00d4b8] focus:outline-none"
                        />
                      </div>
                    </div>

                    {playableRecordings.length === 0 ? (
                      <div className="rounded-md border border-dashed border-[#263242] bg-[#0e131b] py-14 text-center">
                        <ListVideo className="mx-auto h-7 w-7 text-[#475569]" />
                        <p className="mt-3 text-xs text-[#7c8da3]">
                          Completed recordings will appear here ready for instant playback and
                          resume tracking.
                        </p>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                        {playableRecordings.map((rec) => (
                          <div
                            key={rec.id}
                            className="overflow-hidden rounded-md border border-[#222c3a] bg-[#10151d]"
                          >
                            <button
                              type="button"
                              onClick={() => setPlayingRec(rec)}
                              className="group relative flex aspect-video w-full items-center justify-center bg-[#070a0f]"
                            >
                              <div className="flex h-11 w-11 items-center justify-center rounded-full border border-[#2a3647] bg-[#10151d]/90 text-[#00d4b8] transition-transform group-hover:scale-105 group-hover:border-[#00d4b8]">
                                <Play className="h-5 w-5 fill-current pl-0.5" />
                              </div>
                              <span className="absolute bottom-2 right-2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] uppercase text-[#cbd5e1]">
                                {rec.format} · {formatBytes(rec.file_size)}
                              </span>
                            </button>
                            <div className="flex items-center justify-between gap-2 px-3.5 py-3">
                              <div className="min-w-0">
                                <div className="truncate font-display text-sm font-semibold text-white">
                                  {rec.stream_name}
                                </div>
                                <div className="text-[11px] text-[#7c8da3]">
                                  {formatDateTime(rec.started_at)}
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => requestDeleteRecording(rec)}
                                title="Delete recording"
                                className="rounded p-1.5 text-[#7c8da3] hover:bg-[#1a2230] hover:text-[#fda4af]"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </section>
              )}

              {/* ==================== 5. STREAM MANAGER ==================== */}
              {nav === 'streams' && (
                <section className="space-y-4">
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1 sm:flex-initial">
                        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#5c6c82] sm:left-2.5 sm:h-3.5 sm:w-3.5" />
                        <input
                          type="text"
                          value={streamSearch}
                          onChange={(e) => setStreamSearch(e.target.value)}
                          placeholder="Search streams…"
                          className="min-h-[44px] w-full rounded-lg border border-[#222c3a] bg-[#10151d] py-2 pl-9 pr-3 text-sm text-white placeholder-[#5c6c82] focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:w-56 sm:rounded sm:py-1.5 sm:pl-8 sm:text-xs"
                        />
                      </div>
                      <StudioSelect
                        value={groupFilter}
                        options={groups}
                        onChange={setGroupFilter}
                        className="w-32 shrink-0 sm:w-36"
                        ariaLabel="Filter stream manager by group"
                      />
                    </div>
                    <span className="font-mono text-xs tabular-nums text-[#7c8da3]">
                      {filteredStreams.length} source{filteredStreams.length === 1 ? '' : 's'}
                    </span>
                  </div>

                  {/* Mobile Stream Manager Cards */}
                  <div className="space-y-3 md:hidden">
                    {filteredStreams.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-[#263242] bg-[#0e131b] px-4 py-12 text-center text-xs text-[#7c8da3]">
                        No stream sources found.
                      </div>
                    ) : (
                      filteredStreams.map((stream) => {
                        const recActive = isRecordingActiveState(stream.session?.state)
                        return (
                          <div
                            key={stream.id}
                            className="rounded-xl border border-[#222c3a] bg-[#10151d] p-4 space-y-3"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <button
                                  type="button"
                                  onClick={() => openDetail(stream, 'preview')}
                                  className="truncate text-left font-display text-sm font-semibold text-white hover:text-[#00d4b8]"
                                >
                                  {stream.name}
                                </button>
                                <div className="mt-0.5 text-xs text-[#7c8da3]">
                                  {stream.group_name} · {stream.quality} ·{' '}
                                  {stream.container.toUpperCase()} ·{' '}
                                  {stream.monitor ? 'Monitored' : 'Manual'}
                                  {stream.auto_record ? ' · Auto-Rec' : ''}
                                </div>
                              </div>
                              <div className="shrink-0 text-xs font-medium">
                                {recActive ? (
                                  stream.session?.state === 'reconnecting' ? (
                                    <span className="text-[#fbbf24]">
                                      Retry {stream.session.retry_count || 1}/5
                                    </span>
                                  ) : (
                                    <span className="text-[#fb7185]">Recording</span>
                                  )
                                ) : stream.availability.state === 'live' ? (
                                  <span className="text-[#00d4b8]">Live</span>
                                ) : stream.availability.state === 'offline' ? (
                                  <span className="text-[#64748b]">Offline</span>
                                ) : (
                                  <span className="text-[#8b9bb0]">Unknown</span>
                                )}
                              </div>
                            </div>
                            <div className="truncate font-mono text-[11px] text-[#5c6c82]">
                              {stream.url}
                            </div>
                            <div className="grid grid-cols-4 gap-2 border-t border-[#1c2431] pt-3">
                              {recActive ? (
                                <button
                                  type="button"
                                  onClick={() => void handleStopRecord(stream)}
                                  className="col-span-2 inline-flex min-h-[40px] items-center justify-center gap-1 rounded-lg bg-[#f43f5e] text-xs font-semibold text-white active:scale-95"
                                >
                                  <Square className="h-3 w-3 fill-current" />
                                  Stop
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => void handleStartRecord(stream)}
                                  className="col-span-2 inline-flex min-h-[40px] items-center justify-center gap-1 rounded-lg border border-[#f43f5e]/40 bg-[#f43f5e]/10 text-xs font-medium text-[#fda4af] active:scale-95"
                                >
                                  <Circle className="h-3 w-3 fill-current" />
                                  Record
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setEditorState({ open: true, editing: stream })}
                                aria-label="Edit source"
                                className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-[#2a3647] bg-[#161d27] text-[#cbd5e1] active:scale-95"
                              >
                                <Pencil className="h-4 w-4" />
                              </button>
                              <button
                                type="button"
                                disabled={recActive}
                                onClick={() => requestDeleteStream(stream)}
                                aria-label="Remove source"
                                className="inline-flex min-h-[40px] items-center justify-center rounded-lg border border-[#2a3647] bg-[#161d27] text-[#fda4af] active:scale-95 disabled:opacity-40"
                              >
                                <Trash2 className="h-4 w-4" />
                              </button>
                            </div>
                          </div>
                        )
                      })
                    )}
                  </div>

                  {/* Desktop Stream Manager Table */}
                  <div className="hidden overflow-x-auto rounded-md border border-[#222c3a] bg-[#10151d] md:block">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#222c3a] bg-[#0d1219] text-[#7c8da3]">
                        <tr>
                          <th className="px-4 py-3 font-medium">Source</th>
                          <th className="px-4 py-3 font-medium">Group</th>
                          <th className="px-4 py-3 font-medium">Profile</th>
                          <th className="px-4 py-3 font-medium">Automation</th>
                          <th className="px-4 py-3 font-medium">Status</th>
                          <th className="px-4 py-3 font-medium text-right">Controls</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1b2330]">
                        {filteredStreams.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="px-4 py-12 text-center text-[#7c8da3]">
                              No stream sources found.
                            </td>
                          </tr>
                        ) : (
                          filteredStreams.map((stream) => {
                            const recActive = isRecordingActiveState(stream.session?.state)
                            return (
                              <tr key={stream.id} className="hover:bg-[#141b25]">
                                <td className="px-4 py-3">
                                  <button
                                    type="button"
                                    onClick={() => openDetail(stream, 'preview')}
                                    className="font-medium text-white hover:text-[#00d4b8]"
                                  >
                                    {stream.name}
                                  </button>
                                  <div className="max-w-sm truncate font-mono text-[11px] text-[#5c6c82]">
                                    {stream.url}
                                  </div>
                                </td>
                                <td className="px-4 py-3 text-[#9aa8bc]">{stream.group_name}</td>
                                <td className="px-4 py-3 font-mono text-[#cbd5e1]">
                                  {stream.quality} · {stream.container.toUpperCase()}
                                </td>
                                <td className="px-4 py-3 text-[#9aa8bc]">
                                  {stream.monitor ? 'Monitored' : 'Manual'}
                                  {stream.auto_record ? ' · Auto-Rec' : ''}
                                </td>
                                <td className="px-4 py-3">
                                  {recActive ? (
                                    stream.session?.state === 'reconnecting' ? (
                                      <span className="inline-flex items-center gap-1.5 font-medium text-[#fbbf24]">
                                        <span className="h-2 w-2 animate-pulse rounded-full bg-[#f59e0b]" />
                                        Reconnecting ({stream.session.retry_count || 1}/5)
                                      </span>
                                    ) : (
                                      <span className="inline-flex items-center gap-1.5 font-medium text-[#fb7185]">
                                        <span className="h-2 w-2 animate-pulse rounded-full bg-[#f43f5e]" />
                                        Recording
                                      </span>
                                    )
                                  ) : stream.availability.state === 'live' ? (
                                    <span className="text-[#00d4b8]">Live</span>
                                  ) : stream.availability.state === 'offline' ? (
                                    <span className="text-[#64748b]">Offline</span>
                                  ) : (
                                    <span className="text-[#8b9bb0]">Unknown</span>
                                  )}
                                </td>
                                <td className="px-4 py-3 text-right">
                                  <div className="inline-flex items-center gap-1.5">
                                    {recActive ? (
                                      <button
                                        type="button"
                                        onClick={() => void handleStopRecord(stream)}
                                        className="rounded bg-[#f43f5e] px-2 py-1 text-[11px] font-semibold text-white hover:bg-[#e11d48]"
                                      >
                                        Stop
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => void handleStartRecord(stream)}
                                        className="rounded border border-[#f43f5e]/40 bg-[#f43f5e]/10 px-2 py-1 text-[11px] font-medium text-[#fda4af] hover:bg-[#f43f5e] hover:text-white"
                                      >
                                        Record
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() => void handleProbe(stream)}
                                      title="Probe"
                                      className="rounded border border-[#2a3647] bg-[#161d27] p-1.5 text-[#9aa8bc] hover:text-[#00d4b8]"
                                    >
                                      <SearchCheck className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setEditorState({ open: true, editing: stream })
                                      }
                                      title="Edit"
                                      className="rounded border border-[#2a3647] bg-[#161d27] p-1.5 text-[#9aa8bc] hover:text-white"
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={recActive}
                                      onClick={() => requestDeleteStream(stream)}
                                      title="Remove"
                                      className="rounded border border-[#2a3647] bg-[#161d27] p-1.5 text-[#9aa8bc] hover:text-[#fda4af] disabled:opacity-40"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                </td>
                              </tr>
                            )
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
              )}

              {/* ==================== 6. SITE BROWSER ==================== */}
              {nav === 'browser' && (
                <section className="max-w-3xl space-y-5">
                  <div className="rounded-md border border-[#222c3a] bg-[#10151d] p-5 space-y-4">
                    <div>
                      <h2 className="font-display text-sm font-semibold text-white">
                        Native Browser Launcher &amp; Quick Import
                      </h2>
                      <p className="mt-1 text-xs text-[#7c8da3]">
                        Open streaming sites directly in your system browser to browse channels,
                        then register any channel or HLS URL in StreamX Studio with one click.
                      </p>
                    </div>

                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        type="url"
                        value={browserUrl}
                        onChange={(e) => setBrowserUrl(e.target.value)}
                        placeholder="https://stripchat.com/..."
                        className="flex-1 rounded border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-xs text-white placeholder-[#546378] focus:border-[#00d4b8] focus:outline-none"
                      />
                      {isTauriRuntime() ? (
                        <button
                          type="button"
                          onClick={() => void handleOpenInOsBrowser(browserUrl)}
                          className="inline-flex items-center justify-center gap-1.5 rounded bg-[#00d4b8] px-3.5 py-2 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          Open in Browser
                        </button>
                      ) : (
                        <a
                          href={/^https?:\/\//i.test(browserUrl) ? browserUrl : '#'}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center justify-center gap-1.5 rounded bg-[#00d4b8] px-3.5 py-2 text-xs font-semibold text-[#051412] hover:bg-[#19e6cb]"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                          Open in Browser
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setEditorState({ open: true, editing: null, prefillUrl: browserUrl })
                        }
                        className="inline-flex items-center justify-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-3.5 py-2 text-xs font-medium text-[#e6edf5] hover:border-[#00d4b8]"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add as Source
                      </button>
                    </div>
                  </div>

                  {streams.length > 0 && (
                    <div className="rounded-md border border-[#222c3a] bg-[#10151d]">
                      <div className="border-b border-[#222c3a] px-4 py-3 text-xs font-semibold text-white">
                        Saved Source Bookmarks
                      </div>
                      <div className="divide-y divide-[#1b2330]">
                        {streams.map((s) => (
                          <div
                            key={s.id}
                            className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-white">{s.name}</div>
                              <div className="truncate font-mono text-[11px] text-[#64748b]">
                                {s.url}
                              </div>
                            </div>
                            {isTauriRuntime() ? (
                              <button
                                type="button"
                                onClick={() => void handleOpenInOsBrowser(s.url)}
                                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1 text-xs text-[#cbd5e1] hover:text-white"
                              >
                                <ExternalLink className="h-3 w-3" />
                                Launch
                              </button>
                            ) : (
                              <a
                                href={s.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#2a3647] bg-[#161d27] px-2.5 py-1 text-xs text-[#cbd5e1] hover:text-white"
                              >
                                <ExternalLink className="h-3 w-3" />
                                Launch
                              </a>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </section>
              )}

              {/* ==================== 7. ACTIVITY LOG ==================== */}
              {nav === 'logs' && (
                <section className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="relative">
                        <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[#5c6c82]" />
                        <input
                          type="text"
                          value={logSearch}
                          onChange={(e) => setLogSearch(e.target.value)}
                          placeholder="Filter log messages…"
                          className="w-56 rounded border border-[#222c3a] bg-[#10151d] py-1.5 pl-8 pr-3 text-xs text-white placeholder-[#5c6c82] focus:border-[#00d4b8] focus:outline-none"
                        />
                      </div>
                      <div className="flex rounded border border-[#222c3a] bg-[#10151d] p-0.5 text-xs">
                        {(['all', 'info', 'warning', 'error'] as const).map((lvl) => (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => setLogLevelFilter(lvl)}
                            className={`rounded px-2.5 py-1 capitalize ${
                              logLevelFilter === lvl
                                ? 'bg-[#1c2635] text-[#00d4b8] font-medium'
                                : 'text-[#8b9bb0] hover:text-white'
                            }`}
                          >
                            {lvl}
                          </button>
                        ))}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void listLogs().then(setLogs)}
                      className="inline-flex items-center gap-1.5 rounded border border-[#2a3647] bg-[#161d27] px-3 py-1.5 text-xs text-[#cbd5e1] hover:text-white"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      Refresh
                    </button>
                  </div>

                  <div className="overflow-hidden rounded-md border border-[#222c3a] bg-[#0c1017]">
                    <div className="divide-y divide-[#18202c] font-mono text-xs">
                      {filteredLogs.length === 0 ? (
                        <div className="px-4 py-10 text-center font-sans text-[#7c8da3]">
                          No log entries match your filter.
                        </div>
                      ) : (
                        filteredLogs.map((entry) => (
                          <div
                            key={entry.id}
                            className="flex flex-col gap-1 px-4 py-2.5 sm:flex-row sm:items-baseline sm:gap-4"
                          >
                            <span className="shrink-0 tabular-nums text-[#5c6c82]">
                              {formatDateTime(entry.at)}
                            </span>
                            <span
                              className={`w-16 shrink-0 uppercase font-semibold ${
                                entry.level === 'error'
                                  ? 'text-[#f43f5e]'
                                  : entry.level === 'warning'
                                    ? 'text-[#f59e0b]'
                                    : 'text-[#00d4b8]'
                              }`}
                            >
                              {entry.level}
                            </span>
                            <span className="min-w-0 break-words text-[#cbd5e1]">
                              {entry.message}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </section>
              )}

              {/* ==================== 8. SETTINGS & DIAGNOSTICS ==================== */}
              {nav === 'settings' && settingsDraft && (
                <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
                  <form
                    onSubmit={handleSaveSettings}
                    className="space-y-6 xl:col-span-2"
                  >
                    {/* Recording Pipeline Settings */}
                    <div className="rounded-md border border-[#222c3a] bg-[#10151d] p-5 space-y-4">
                      <div className="flex items-center gap-2 border-b border-[#1d2633] pb-3">
                        <SlidersHorizontal className="h-4 w-4 text-[#00d4b8]" />
                        <h2 className="font-display text-sm font-semibold text-white">
                          Recording &amp; Monitoring Pipeline
                        </h2>
                      </div>

                      <div>
                        <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                          Recording Output Directory
                        </label>
                        <input
                          type="text"
                          value={settingsDraft.recording_dir}
                          onChange={(e) =>
                            setSettingsDraft({ ...settingsDraft, recording_dir: e.target.value })
                          }
                          className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                        />
                      </div>

                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Max Concurrent Recordings
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={32}
                            value={settingsDraft.max_recordings}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                max_recordings: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>

                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Reconnect Delay (seconds)
                          </label>
                          <input
                            type="number"
                            min={3}
                            max={300}
                            value={settingsDraft.retry_seconds}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                retry_seconds: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>

                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Monitor Interval (seconds)
                          </label>
                          <input
                            type="number"
                            min={10}
                            max={600}
                            value={settingsDraft.monitor_seconds}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                monitor_seconds: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>

                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Segment Split (minutes, 0 = off)
                          </label>
                          <input
                            type="number"
                            min={0}
                            max={720}
                            value={settingsDraft.segment_minutes}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                segment_minutes: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>

                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Low Disk Alert Threshold (GB)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={500}
                            value={settingsDraft.low_disk_gb}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                low_disk_gb: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>
                      </div>
                    </div>

                    {/* Preview & Time-Shift Settings */}
                    <div className="rounded-md border border-[#222c3a] bg-[#10151d] p-5 space-y-4">
                      <div className="flex items-center gap-2 border-b border-[#1d2633] pb-3">
                        <History className="h-4 w-4 text-[#00d4b8]" />
                        <h2 className="font-display text-sm font-semibold text-white">
                          Live Preview &amp; Time-Shift Buffer
                        </h2>
                      </div>

                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Buffer Window (minutes)
                          </label>
                          <input
                            type="number"
                            min={5}
                            max={360}
                            value={settingsDraft.timeshift_buffer_minutes}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                timeshift_buffer_minutes: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>

                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Max Buffer Storage (GB)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={100}
                            value={settingsDraft.timeshift_max_storage_gb}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                timeshift_max_storage_gb: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>

                        <div>
                          <label className="mb-1.5 block text-xs font-medium text-[#a8b6c9]">
                            Minimum Free Disk (GB)
                          </label>
                          <input
                            type="number"
                            min={1}
                            max={500}
                            value={settingsDraft.timeshift_min_free_gb}
                            onChange={(e) =>
                              setSettingsDraft({
                                ...settingsDraft,
                                timeshift_min_free_gb: e.target.value,
                              })
                            }
                            className="min-h-[44px] w-full rounded-lg border border-[#263242] bg-[#0b0f15] px-3 py-2 font-mono text-sm text-white focus:border-[#00d4b8] focus:outline-none sm:min-h-0 sm:rounded sm:text-xs"
                          />
                        </div>
                      </div>

                      <label className="flex cursor-pointer items-center gap-3 rounded border border-[#222c3a] bg-[#0c1017] p-3">
                        <input
                          type="checkbox"
                          checked={settingsDraft.preview_transcode !== 'false'}
                          onChange={(e) =>
                            setSettingsDraft({
                              ...settingsDraft,
                              preview_transcode: e.target.checked ? 'true' : 'false',
                            })
                          }
                          className="h-4 w-4 accent-[#00d4b8]"
                        />
                        <div>
                          <div className="text-xs font-medium text-white">
                            Transcode non-HLS preview feeds to H.264 / AAC
                          </div>
                          <div className="text-[11px] text-[#7c8da3]">
                            Ensures browser compatibility for exotic codecs (Stripchat streams
                            always use zero-CPU direct HLS proxy)
                          </div>
                        </div>
                      </label>

                      <div className="flex justify-end pt-2">
                        <button
                          type="submit"
                          disabled={busyAction === 'save-settings'}
                          className="inline-flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-lg bg-[#00d4b8] px-4 py-2 text-xs font-semibold text-[#051412] active:scale-95 hover:bg-[#19e6cb] disabled:opacity-60 sm:min-h-0 sm:w-auto sm:rounded"
                        >
                          {busyAction === 'save-settings' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Save className="h-3.5 w-3.5" />
                          )}
                          Save Settings
                        </button>
                      </div>
                    </div>
                  </form>

                  {/* Runtime Diagnostics Column */}
                  <div className="space-y-4">
                    <div className="rounded-md border border-[#222c3a] bg-[#10151d] p-5 space-y-3">
                      <h2 className="font-display text-sm font-semibold text-white">
                        Engine Diagnostics
                      </h2>
                      <dl className="divide-y divide-[#1b2330] text-xs">
                        <div className="py-2.5">
                          <dt className="text-[#7c8da3]">Runtime</dt>
                          <dd className="mt-0.5 font-mono text-[#e6edf5]">
                            {diagnostics?.runtime || 'Detecting…'}
                          </dd>
                        </div>
                        <div className="py-2.5 flex items-center justify-between">
                          <dt className="text-[#7c8da3]">Native Resolver</dt>
                          <dd className="font-mono text-[#00d4b8]">
                            {health?.streamlink.version || 'Active'}
                          </dd>
                        </div>
                        <div className="py-2.5 flex items-center justify-between">
                          <dt className="text-[#7c8da3]">FFmpeg</dt>
                          <dd
                            className={`font-mono ${
                              health?.ffmpeg ? 'text-[#00d4b8]' : 'text-[#f43f5e]'
                            }`}
                          >
                            {health?.ffmpeg ? 'Available' : 'Missing'}
                          </dd>
                        </div>
                        <div className="py-2.5 flex items-center justify-between">
                          <dt className="text-[#7c8da3]">FFprobe</dt>
                          <dd
                            className={`font-mono ${
                              health?.ffprobe ? 'text-[#00d4b8]' : 'text-[#f59e0b]'
                            }`}
                          >
                            {health?.ffprobe ? 'Available' : 'Missing'}
                          </dd>
                        </div>
                        <div className="py-2.5 flex items-center justify-between">
                          <dt className="text-[#7c8da3]">WebView Media</dt>
                          <dd
                            className={`font-mono ${
                              (health?.gstreamer_ready ?? true)
                                ? 'text-[#00d4b8]'
                                : 'text-[#f59e0b]'
                            }`}
                          >
                            {(health?.gstreamer_ready ?? true) ? 'Ready' : 'Missing autoaudiosink'}
                          </dd>
                        </div>
                        <div className="py-2.5">
                          <dt className="text-[#7c8da3]">State Database</dt>
                          <dd className="mt-0.5 break-all font-mono text-[11px] text-[#9aa8bc]">
                            {diagnostics?.database || '—'}
                          </dd>
                        </div>
                        <div className="py-2.5">
                          <dt className="text-[#7c8da3]">Recording Folder</dt>
                          <dd className="mt-0.5 break-all font-mono text-[11px] text-[#9aa8bc]">
                            {diagnostics?.recording_dir || '—'}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* Modals */}
      {editorState.open && (
        <StreamEditorModal
          initial={editorState.editing}
          prefillUrl={editorState.prefillUrl}
          existingGroups={groups.filter((g) => g !== 'All')}
          onSave={handleSaveStream}
          onClose={() => setEditorState({ open: false })}
        />
      )}

      {detailStream && detailState && (
        <StreamDetailModal
          stream={detailStream}
          initialMode={detailState.mode}
          busyAction={busyAction}
          gstreamerReady={health?.gstreamer_ready ?? true}
          gstreamerMissing={health?.gstreamer_missing}
          onClose={() => setDetailState(null)}
          onStartRecord={(s) => void handleStartRecord(s)}
          onStopRecord={(s) => void handleStopRecord(s)}
          onStartPreview={(s) => void handleStartPreview(s)}
          onStopPreview={(s) => void handleStopPreview(s)}
          onStartTimeShift={(s) => void handleStartTimeShift(s)}
          onStopTimeShift={(s) => void handleStopTimeShift(s)}
          onProbe={(s) => void handleProbe(s)}
          onEdit={(s) => setEditorState({ open: true, editing: s })}
          onRequestDelete={requestDeleteStream}
          onNotice={pushToast}
        />
      )}

      {playingRec && (
        <RecordingPlayerModal
          recording={playingRec}
          gstreamerReady={health?.gstreamer_ready ?? true}
          gstreamerMissing={health?.gstreamer_missing}
          onClose={() => setPlayingRec(null)}
          onResumeUpdated={() => setResumeMap(loadResumeMap())}
          onNotice={pushToast}
        />
      )}

      {confirmState && (
        <ConfirmModal
          title={confirmState.title}
          message={confirmState.message}
          confirmLabel={confirmState.confirmLabel}
          busy={confirmBusy}
          onCancel={() => setConfirmState(null)}
          onConfirm={async () => {
            setConfirmBusy(true)
            try {
              await confirmState.action()
              setConfirmState(null)
            } catch (err) {
              pushToast('error', err instanceof Error ? err.message : 'Action failed.')
            } finally {
              setConfirmBusy(false)
            }
          }}
        />
      )}

      {/* Mobile Bottom Tab Bar */}
      <nav
        aria-label="Mobile Navigation"
        className="pb-safe fixed bottom-0 left-0 right-0 z-30 border-t border-[#222c3a] bg-[#0c1017]/95 backdrop-blur-md lg:hidden"
      >
        <div className="grid h-[60px] grid-cols-5 items-center">
          {(
            [
              { id: 'overview' as const, label: 'Home', icon: LayoutGrid },
              {
                id: 'monitors' as const,
                label: 'Live',
                icon: Tv,
                badge: liveStreams.length > 0 ? liveStreams.length : undefined,
                badgeTone: 'teal' as const,
              },
              {
                id: 'recordings' as const,
                label: 'Recs',
                icon: Disc,
                badge: activeRecordingStreams.length > 0 ? activeRecordingStreams.length : undefined,
                badgeTone: 'red' as const,
              },
              { id: 'library' as const, label: 'Library', icon: Film },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon
            const active = nav === tab.id && !mobileMenuOpen
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setNav(tab.id)
                  setMobileMenuOpen(false)
                }}
                className={`relative flex h-full flex-col items-center justify-center gap-1 transition-colors active:scale-95 ${
                  active ? 'text-[#00d4b8]' : 'text-[#8b9bb0]'
                }`}
              >
                <span className="relative">
                  <Icon className="h-5 w-5" />
                  {'badge' in tab && tab.badge !== undefined && (
                    <span
                      className={`absolute -right-2.5 -top-1.5 font-mono text-[10px] font-bold tabular-nums ${
                        tab.badgeTone === 'red' ? 'text-[#f43f5e]' : 'text-[#00d4b8]'
                      }`}
                    >
                      {tab.badge}
                    </span>
                  )}
                </span>
                <span className="text-[10px] font-medium leading-none">{tab.label}</span>
              </button>
            )
          })}

          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className={`relative flex h-full flex-col items-center justify-center gap-1 transition-colors active:scale-95 ${
              mobileMenuOpen || isSecondaryNav ? 'text-[#00d4b8]' : 'text-[#8b9bb0]'
            }`}
          >
            <MoreHorizontal className="h-5 w-5" />
            <span className="text-[10px] font-medium leading-none">More</span>
          </button>
        </div>
      </nav>

      {/* Mobile "More" Bottom Sheet */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 flex items-end bg-black/65 backdrop-blur-[2px] lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        >
          <div
            className="pb-safe w-full rounded-t-2xl border-t border-[#2a3647] bg-[#0e131b] px-4 pt-2.5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-[#334155]" />
            <div className="mb-3 flex items-center justify-between px-1">
              <span className="font-display text-sm font-semibold text-white">Studio Menu</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#8b9bb0] hover:bg-[#1a2230] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              {(
                [
                  { id: 'streams' as const, label: 'Stream Manager', icon: Radio, count: streams.length },
                  { id: 'browser' as const, label: 'Site Browser', icon: Globe },
                  { id: 'logs' as const, label: 'Activity Log', icon: ScrollText },
                  { id: 'settings' as const, label: 'Settings', icon: SettingsIcon },
                ] as const
              ).map((item) => {
                const Icon = item.icon
                const active = nav === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setNav(item.id)
                      setMobileMenuOpen(false)
                    }}
                    className={`flex min-h-[60px] items-center justify-between rounded-xl border px-3.5 py-3 text-left transition-colors active:scale-[0.98] ${
                      active
                        ? 'border-[#00d4b8]/50 bg-[#14202e] text-white'
                        : 'border-[#222c3a] bg-[#10151d] text-[#cbd5e1]'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className={`h-4 w-4 ${active ? 'text-[#00d4b8]' : 'text-[#7c8da3]'}`} />
                      <span className="text-xs font-semibold">{item.label}</span>
                    </span>
                    {'count' in item && item.count > 0 && (
                      <span className="font-mono text-xs tabular-nums text-[#7c8da3]">
                        {item.count}
                      </span>
                    )}
                  </button>
                )
              })}
            </div>

            {/* Compact Device Resource Summary */}
            <div className="mt-3 mb-4 flex items-center justify-between rounded-xl border border-[#1d2633] bg-[#0a0d13] px-3.5 py-2.5 font-mono text-[11px] tabular-nums text-[#9aa8bc]">
              <span>CPU {system.cpu.toFixed(0)}%</span>
              <span>·</span>
              <span>RAM {system.ram.toFixed(0)}%</span>
              <span>·</span>
              <span className={system.disk.low ? 'text-[#f59e0b]' : ''}>
                Free {formatBytes(system.disk.free)}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Toast Notifications */}
      {toasts.length > 0 && (
        <div className="pointer-events-none fixed bottom-[calc(4.75rem+env(safe-area-inset-bottom,0px))] left-3 right-3 z-50 flex flex-col gap-2 sm:bottom-4 sm:left-auto sm:right-4 sm:max-w-sm">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs shadow-xl sm:rounded-md ${
                t.kind === 'error'
                  ? 'border-[#f43f5e]/40 bg-[#1a1015] text-[#fda4af]'
                  : t.kind === 'success'
                    ? 'border-[#00d4b8]/40 bg-[#0d1c1b] text-[#67f3de]'
                    : 'border-[#2a3647] bg-[#141b25] text-[#e6edf5]'
              }`}
            >
              {t.kind === 'error' ? (
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{t.text}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
