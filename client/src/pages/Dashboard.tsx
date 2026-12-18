import { useEffect, useState } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useConfig } from '../store/config'
import api from '../services/api'
import type { ServiceName } from '../types'

// ── Types ──────────────────────────────────────────────────────────────
interface HealthEntry { ok: boolean; version?: string; error?: string }
interface HealthAlert { service: string; level: 'warning' | 'error'; source: string; message: string }
interface IndexerStatus { indexerId: number; mostRecentFailure: string; initialFailure: string; disabledTill: string }
interface HealthData { alerts: HealthAlert[]; indexerStatus: IndexerStatus[] }

interface DashboardData {
  health: Partial<Record<ServiceName, HealthEntry>>
  stats: {
    movies: number | null; shows: number | null; episodes: number | null
    artists: number | null; albums: number | null; tracks?: number | null
    plexStreams: number | null; pendingRequests: number | null
    openIssues: number | null
  }
  plexDisk: { total: number; free: number; used: number } | null
  downloads: {
    qbittorrent: { ok: boolean; dlSpeed: number; upSpeed: number; active: number } | null
    qbittorrentMam?: { ok: boolean; dlSpeed: number; upSpeed: number; active: number } | null
    nzbget:      { ok: boolean; dlSpeed: number; active: number } | null
    nzbgetMusic: { ok: boolean; dlSpeed: number; active: number } | null
    slskd?:      { ok: boolean; dlSpeed: number; active: number } | null
  }
  plexStreams: {
    title: string; year?: number | null; episode?: string | null; user: string; player: string; platform: string | null; state: string
    viewOffset: number; duration: number | null
    videoCodec: string | null; videoResolution: string | null; audioCodec: string | null
    playMethod: string
    bandwidthKbps?: number | null; location?: string | null
  }[]
  // Per Plex user: bandwidth their streams use now and bytes sent in the last 24 h
  // (null when Plex's bandwidth log couldn't be read).
  plexUserBandwidth?: { user: string; kbps: number; streams: number; remote: boolean; bytes24h: number | null }[]
  recentlyAdded:     { title: string; subtitle?: string; year?: number; type: string; service: string; date: string }[]
  recentlyDownloaded: { name: string; date: string; size: number; client: string }[]
  recentlyPlayed:     { title: string; subtitle?: string; type: string; user: string; date: string }[]
  pendingRequests:    { id: number; title: string; type: string; requestedBy: string }[]
  openIssues: {
    id: number; title: string; issueType: string; mediaType: string | null; tmdbId: number | null
    reportedBy: string; createdAt: string | null
    problemSeason: number; problemEpisode: number; commentCount: number
  }[]
  musicRequests?: MusicRequests | { error: string } | null
  audiobooks?: Audiobooks | null
  comics?: Comics | null
}

// Mylar (PanelDrop) and Komga, from server/comics.js getComics.
interface Comics {
  mylar: {
    series: number; pausedSeries: number
    wanted: { series: string; issue: string; year: string | null; date: string | null }[]
    grabbedDay: number; grabbedWeek: number; snatchedPending: number
    recent: { series: string; issue: string; date: string }[]
    stoppedQueues: string[]; stranded: number | null
  } | { error: string } | null
  komga: {
    libraries: { id: string; name: string; unavailable: boolean }[]
    series: number | null; books: number | null; broken: number | null; trash: number | null
    recent: { series: string; title: string; number: string | null; date: string }[]
  } | { error: string } | null
  panelUrl: string | null
  komgaUrl: string | null
}

// Audiobook Requester's /api/stats plus Listenarr's wanted books and who's
// listening in Audiobookshelf (server/routes/dashboard.js getAudiobooks).
interface AudiobookRequests {
  counts: Record<'pending' | 'approved' | 'processing' | 'available' | 'declined' | 'failed', number>
  total: number
  completed: { day: number; week: number }
  stages: Record<'searching' | 'downloading' | 'importing' | 'missing' | 'stuck', number>
  attention: {
    id: number; title: string; authors: string[]; user: string
    status: string; stage: 'missing' | 'stuck' | null
    problem: string | null; createdAt: string
  }[]
}
interface Audiobooks {
  requests: AudiobookRequests | { error: string } | null
  wanted: { title: string; authors: string[]; series: string | null; instance: string }[]
  listening: { title: string; author: string | null; user: string; device: string | null; currentTime: number; duration: number | null }[]
  books: number | null
}

// Plexamp Requester's /api/stats.
interface MusicRequests {
  counts: Record<'pending' | 'approved' | 'processing' | 'available' | 'declined' | 'failed', number>
  total: number
  completed: { day: number; week: number }
  stages: Record<'searching' | 'downloading' | 'importing' | 'stuck', number>
  issues: number | null
  attention: {
    id: number; artist: string; albums: string[] | null; user: string
    status: string; stage: 'searching' | 'downloading' | 'importing' | 'stuck' | null
    problem: string | null; createdAt: string
  }[]
}

type DlClient = 'qbittorrent' | 'qbittorrentMam' | 'nzbget' | 'nzbgetMusic' | 'slskd'

// Short badge text + colour for a download's client.
const CLIENT_BADGE: Record<DlClient, [string, string]> = {
  qbittorrent: ['qBit', 'bg-blue-900/60 text-blue-300'],
  qbittorrentMam: ['qBit MAM', 'bg-teal-900/60 text-teal-300'],
  nzbget: ['NZB', 'bg-orange-900/60 text-orange-300'],
  nzbgetMusic: ['NZB Music', 'bg-orange-900/60 text-orange-300'],
  slskd: ['Soulseek', 'bg-pink-900/60 text-pink-300'],
}

interface QueueItem {
  id: string; client: DlClient; name: string
  size: number; downloaded: number; progress: number
  dlSpeed: number; upSpeed: number; eta: number; status: string
}
interface ImportingItem {
  id: string; service: string; mediaTitle: string | null; title: string; state: string; size: number
}
interface DownloadsData {
  queue: QueueItem[]; completed: QueueItem[]
  importing: ImportingItem[]; arrQueueHashes: string[]
}

// ── Helpers ────────────────────────────────────────────────────────────
function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
  return h > 0 ? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}` : `${m}:${String(sec).padStart(2,'0')}`
}
function formatSize(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`
  if (bytes >= 1_048_576)     return `${(bytes / 1_048_576).toFixed(0)} MB`
  return `${Math.round(bytes / 1024)} KB`
}
// Plex reports stream bandwidth in kbps; show it the way video bitrates are usually quoted.
function formatKbps(kbps: number): string {
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${Math.round(kbps)} kbps`
}
function formatSpeed(bps: number): string {
  if (bps >= 1_048_576) return `${(bps / 1_048_576).toFixed(1)} MB/s`
  if (bps >= 1024)      return `${Math.round(bps / 1024)} KB/s`
  return bps > 0 ? `${bps} B/s` : '0'
}
function formatEta(sec: number): string {
  if (sec < 0 || sec > 86400 * 7) return '∞'
  if (sec < 60)   return `${sec}s`
  if (sec < 3600) return `${Math.floor(sec / 60)}m`
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`
}
function timeAgo(dateStr: string): string {
  const mins = Math.floor((Date.now() - new Date(dateStr).getTime()) / 60000)
  if (mins < 1)  return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  return hrs < 24 ? `${hrs}h ago` : `${Math.floor(hrs / 24)}d ago`
}

const SERVICE_LABELS: Partial<Record<ServiceName, string>> = {
  plex: 'Plex', sonarr: 'Sonarr', radarr: 'Radarr', lidarr: 'Lidarr',
  bazarr: 'Bazarr', overseerr: 'Marquee', prowlarr: 'Prowlarr',
  jackett: 'Jackett', qbittorrent: 'qBittorrent', nzbget: 'NZBGet', nzbgetMusic: 'NZBGet (Music)',
  huntarr: 'Huntarr', requestrr: 'Requestrr', tautulli: 'Tautulli',
  qbittorrentMam: 'qBittorrent (MAM)', listenarr: 'Listenarr', listenarrMam: 'Listenarr (MAM)',
  audiobookshelf: 'Audiobookshelf', audiobookRequester: 'Audiobook Requester',
  audiobookshelfDemo: 'Audiobookshelf (Demo)', homeshelfWeb: 'Homeshelf Web',
  plexampRequester: 'Plexamp Requester', wizarr: 'Wizarr',
  slskd: 'slskd', soularr: 'Soularr',
  mylar: 'Mylar (PanelDrop)', komga: 'Komga',
}

// ── Hooks ──────────────────────────────────────────────────────────────
function useDownloadNotifications(items: { name: string; date: string; client: string }[]) {
  useEffect(() => {
    if (!items.length || typeof Notification === 'undefined') return
    if (Notification.permission === 'default') { Notification.requestPermission(); return }
    if (Notification.permission !== 'granted') return
    const key = 'mediaops_seen_downloads'
    const seen = new Set<string>(JSON.parse(localStorage.getItem(key) ?? '[]'))
    const fresh = items.filter(i => !seen.has(`${i.client}-${i.name}-${i.date}`))
    if (!fresh.length) return
    fresh.forEach(i => new Notification('MediaOps — Download Complete', { body: i.name, icon: '/favicon.ico', tag: `${i.client}-${i.name}`, silent: false }))
    localStorage.setItem(key, JSON.stringify([...seen, ...fresh.map(i => `${i.client}-${i.name}-${i.date}`)].slice(-100)))
  }, [items])
}

// ── Sub-components ─────────────────────────────────────────────────────
function AlertsBanner({ healthData, dismissed, onDismiss }: {
  healthData: HealthData
  dismissed: Set<string>
  onDismiss: (key: string) => void
}) {
  const indexerAlerts = healthData.indexerStatus.filter(s => !dismissed.has(`indexer-${s.indexerId}`))
  const healthAlerts  = healthData.alerts.filter(a => !dismissed.has(`alert-${a.source}-${a.service}-${a.message}`))
  if (!indexerAlerts.length && !healthAlerts.length) return null
  return (
    <section className="mb-6 space-y-1.5">
      {indexerAlerts.map(s => (
        <div key={s.indexerId} className="flex items-center gap-3 bg-orange-900/20 border border-orange-800/50 rounded-lg px-4 py-2.5 text-sm">
          <span className="text-orange-400 shrink-0">⚠</span>
          <div className="min-w-0 flex-1">
            <span className="text-orange-300 font-medium">Prowlarr indexer disabled</span>
            <span className="text-orange-400/80 ml-2 text-xs">
              Re-enables {new Date(s.disabledTill) <= new Date() ? 'soon' : `at ${new Date(s.disabledTill).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
            </span>
          </div>
          <button onClick={() => onDismiss(`indexer-${s.indexerId}`)} className="text-orange-600 hover:text-orange-400 shrink-0 text-base leading-none transition-colors" title="Dismiss">✕</button>
        </div>
      ))}
      {healthAlerts.map((a, i) => (
        <div key={i} className={`flex items-center gap-3 rounded-lg px-4 py-2.5 text-sm border ${a.level === 'error' ? 'bg-red-900/20 border-red-800/50' : 'bg-yellow-900/20 border-yellow-800/50'}`}>
          <span className={`shrink-0 ${a.level === 'error' ? 'text-red-400' : 'text-yellow-400'}`}>⚠</span>
          <div className="min-w-0 flex-1">
            <span className={`font-medium capitalize mr-2 ${a.level === 'error' ? 'text-red-300' : 'text-yellow-300'}`}>{a.service}</span>
            <span className={`text-xs ${a.level === 'error' ? 'text-red-400/80' : 'text-yellow-400/80'}`}>{a.message}</span>
          </div>
          <button onClick={() => onDismiss(`alert-${a.source}-${a.service}-${a.message}`)} className={`shrink-0 text-base leading-none transition-colors ${a.level === 'error' ? 'text-red-700 hover:text-red-400' : 'text-yellow-700 hover:text-yellow-400'}`} title="Dismiss">✕</button>
        </div>
      ))}
    </section>
  )
}

const ACTIVE_STATUSES = new Set(['downloading', 'stalled', 'queued', 'checking', 'processing'])

function ActiveDownloads({ data }: { data: DownloadsData | undefined }) {
  const active    = data?.queue?.filter(i => ACTIVE_STATUSES.has(i.status)) ?? []
  const importing = data?.importing ?? []
  if (!active.length && !importing.length) return null
  return (
    <section className="mb-8">
      <h2 className="section-label">Active Downloads</h2>
      <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
        {active.map(item => {
          const pct = Math.round(item.progress * 100)
          const barColor = item.status === 'stalled' ? 'bg-yellow-500' : item.status === 'error' ? 'bg-red-500' : 'bg-blue-500'
          const statusColor = item.status === 'downloading' ? 'text-green-400' : item.status === 'stalled' ? 'text-yellow-400' : item.status === 'error' ? 'text-red-400' : 'text-gray-500'
          return (
            <div key={`${item.client}-${item.id}`} className="px-4 py-3 space-y-1.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`text-[10px] shrink-0 px-1.5 py-0.5 rounded font-medium ${CLIENT_BADGE[item.client]?.[1] ?? CLIENT_BADGE.nzbget[1]}`}>
                    {CLIENT_BADGE[item.client]?.[0] ?? 'NZB'}
                  </span>
                  <p className="text-sm text-white truncate">{item.name}</p>
                </div>
                <div className="flex items-center gap-3 shrink-0 text-xs">
                  <span className={`capitalize ${statusColor}`}>{item.status}</span>
                  <span className="text-gray-500 tabular-nums">{pct}%</span>
                </div>
              </div>
              <div className="w-full bg-gray-800 rounded-full h-1">
                <div className={`h-1 rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
              </div>
              <div className="flex justify-between text-xs text-gray-600">
                <span>{formatSize(item.downloaded)} / {formatSize(item.size)}</span>
                <div className="flex gap-3">
                  {item.dlSpeed > 0 && <span className="text-green-400/80">↓ {formatSpeed(item.dlSpeed)}</span>}
                  {item.eta > 0     && <span>ETA {formatEta(item.eta)}</span>}
                </div>
              </div>
            </div>
          )
        })}
        {importing.map(item => (
          <div key={item.id} className="px-4 py-3 space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[10px] shrink-0 px-1.5 py-0.5 rounded font-medium bg-violet-900/60 text-violet-300">
                  {item.service === 'sonarr' ? 'TV' : 'Movie'}
                </span>
                <p className="text-sm text-white truncate">
                  {item.mediaTitle ? `${item.mediaTitle} — ` : ''}{item.title}
                </p>
              </div>
              <span className="text-xs text-violet-400 shrink-0 capitalize">
                {item.state === 'importPending' ? 'pending' : item.state}
              </span>
            </div>
            {item.state === 'importing' ? (
              <div className="w-full bg-gray-800 rounded-full h-1 overflow-hidden">
                <div className="h-1 rounded-full animate-shimmer" style={{ background: 'linear-gradient(90deg, transparent 0%, #8B5CF6 40%, #A78BFA 50%, #8B5CF6 60%, transparent 100%)', backgroundSize: '200% 100%' }} />
              </div>
            ) : (
              <div className="w-full bg-gray-800 rounded-full h-1">
                <div className="h-1 rounded-full bg-violet-900/60 w-full" />
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  )
}

// ── Page ───────────────────────────────────────────────────────────────
export default function Dashboard() {
  const { enabledServices, isLoading: configLoading } = useConfig()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [dismissed, setDismissed] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!configLoading && enabledServices.length === 0) navigate('/settings')
  }, [configLoading, enabledServices, navigate])

  const enabled = enabledServices.length > 0

  const { data: healthData } = useQuery<HealthData>({
    queryKey: ['health'],
    queryFn: async () => (await api.get<HealthData>('/health')).data,
    refetchInterval: 60_000, enabled,
  })
  const { data, isLoading, dataUpdatedAt } = useQuery<DashboardData>({
    queryKey: ['dashboard'],
    queryFn: async () => (await api.get<DashboardData>('/dashboard')).data,
    refetchInterval: 10_000, enabled,
  })
  const { data: downloadsData } = useQuery<DownloadsData>({
    queryKey: ['downloads'],
    queryFn: async () => (await api.get<DownloadsData>('/downloads')).data,
    refetchInterval: 5_000, enabled,
  })

  const approveMutation = useMutation({
    mutationFn: (id: number) => api.post(`/services/overseerr/requests/${id}/approve`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['dashboard'] }),
  })
  const declineMutation = useMutation({
    mutationFn: (id: number) => api.post(`/services/overseerr/requests/${id}/decline`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['dashboard'] }),
  })

  useDownloadNotifications(data?.recentlyDownloaded ?? [])

  if (configLoading || isLoading) return (
    <div className="p-6">
      <h1 className="text-2xl font-bold text-white mb-6">Dashboard</h1>
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
        {enabledServices.map(s => <div key={s} className="bg-gray-900 border border-gray-800 rounded-lg p-3 animate-pulse h-16" />)}
      </div>
    </div>
  )

  if (!data) return null

  return (
    <div className="p-6 max-w-6xl">
      {/* Header */}
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-bold text-white">Dashboard</h1>
        {dataUpdatedAt > 0 && <span className="text-xs text-gray-600">Updated {timeAgo(new Date(dataUpdatedAt).toISOString())}</span>}
      </div>

      {/* Alerts */}
      {healthData && <AlertsBanner healthData={healthData} dismissed={dismissed} onDismiss={k => setDismissed(p => new Set([...p, k]))} />}

      {/* Service Health */}
      <section className="mb-8">
        <h2 className="section-label">Service Health</h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
          {(Object.entries(data.health) as [ServiceName, HealthEntry][]).map(([name, h]) => (
            <div key={name} title={h.ok ? (h.version ? showVersion(h.version) : 'Online') : h.error} className={`bg-gray-900 border rounded-lg px-3 py-2.5 flex items-center gap-2 ${h.ok ? 'border-gray-700' : 'border-red-900/60'}`}>
              <span className={`w-2 h-2 rounded-full shrink-0 ${h.ok ? 'bg-green-400' : 'bg-red-500'}`} />
              <div className="min-w-0">
                <p className="text-xs font-medium text-white truncate">{SERVICE_LABELS[name] ?? name}</p>
                {h.version && <p className="text-[10px] text-gray-600 truncate">{showVersion(h.version)}</p>}
                {!h.ok && <p className="text-[10px] text-red-500 truncate">{h.error}</p>}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Library Stats */}
      <section className="mb-8">
        <h2 className="section-label">Library</h2>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <StatCard label="Movies"   value={data.stats.movies} />
          <StatCard label="Shows"    value={data.stats.shows} />
          <StatCard label="Episodes" value={data.stats.episodes} />
          {data.stats.artists != null && <StatCard label="Artists" value={data.stats.artists} />}
          {data.stats.albums  != null && <StatCard label="Albums"  value={data.stats.albums} />}
          {data.stats.tracks  != null && <StatCard label="Tracks"  value={data.stats.tracks} />}
          {data.audiobooks?.books != null && <StatCard label="Audiobooks" value={data.audiobooks.books} />}
          {data.comics?.komga && !('error' in data.comics.komga) && data.comics.komga.books != null && <StatCard label="Comics" value={data.comics.komga.books} />}
          <StatCard label="Streams"  value={data.stats.plexStreams}      highlight={!!data.stats.plexStreams} />
          <StatCard label="Requests" value={data.stats.pendingRequests}  highlight={!!data.stats.pendingRequests} />
          <StatCard label="Issues"   value={data.stats.openIssues}       highlight={!!data.stats.openIssues} />
          {data.plexDisk && (
            <>
              <StatCard label="Plex Drive Total"     value={formatDiskBytes(data.plexDisk.total)} />
              <StatCard label="Plex Drive Available"  value={formatDiskBytes(data.plexDisk.free)} />
              <DiskUsageCard disk={data.plexDisk} />
            </>
          )}
        </div>
      </section>

      {/* Active Streams — above downloads */}
      {data.plexStreams.length > 0 && (
        <section className="mb-8">
          <h2 className="section-label">Active Streams</h2>
            {!!data.plexUserBandwidth?.length && <UserBandwidth users={data.plexUserBandwidth} />}
            <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
              {data.plexStreams.map((s, i) => {
                const pct = s.duration ? Math.round((s.viewOffset / s.duration) * 100) : null
                // Plex's videoResolution is usually a bare number ("1080"), but some
                // sources report it with the "p" already on ("1080p") — strip any
                // trailing p before adding ours so it can't end up doubled.
                const res = !s.videoResolution
                  ? null
                  : /^4k$/i.test(s.videoResolution)
                    ? '4K'
                    : `${s.videoResolution.replace(/p$/i, '')}p`
                const codec = [res, s.videoCodec?.toUpperCase(), s.audioCodec?.toUpperCase()].filter(Boolean).join(' · ')
                const methodColor = s.playMethod === 'direct play' ? 'text-green-400' : s.playMethod === 'transcode' ? 'text-yellow-400' : 'text-blue-400'
                return (
                  <div key={i} className="px-4 py-3 space-y-2">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm text-white truncate">
                          {s.episode && <span className="text-[11px] font-medium text-gray-300 bg-gray-800 rounded px-1.5 py-0.5 mr-2 tabular-nums">{s.episode}</span>}
                          {s.title}
                          {s.year && <span className="text-gray-500"> ({s.year})</span>}
                        </p>
                        <p className="text-xs text-gray-500">{s.user} · {s.player}{s.platform ? ` (${s.platform})` : ''}</p>
                      </div>
                      <span className={`text-xs shrink-0 mt-0.5 ${s.state === 'playing' ? 'text-green-400' : 'text-yellow-400'}`}>{s.state}</span>
                    </div>
                    <div className="flex items-center justify-between gap-3 text-xs text-gray-500">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 min-w-0">
                        {codec && <span>{codec}</span>}
                        <span className={`capitalize ${methodColor}`}>{s.playMethod}</span>
                        {s.bandwidthKbps != null && (
                          <span className="tabular-nums" title={s.location === 'wan' ? 'Remote stream (over the internet)' : s.location === 'lan' ? 'Local network stream' : undefined}>
                            {formatKbps(s.bandwidthKbps)}{s.location === 'wan' ? ' · remote' : s.location === 'lan' ? ' · local' : ''}
                          </span>
                        )}
                      </div>
                      {s.duration && <span className="shrink-0 tabular-nums">{formatDuration(s.viewOffset)} / {formatDuration(s.duration)}</span>}
                    </div>
                    {pct !== null && (
                      <div className="w-full bg-gray-800 rounded-full h-0.5">
                        <div className="bg-blue-500 h-0.5 rounded-full" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </section>
        )}

      {/* Audiobookshelf listeners */}
      {!!data.audiobooks?.listening.length && <ListeningSection sessions={data.audiobooks.listening} />}

      {/* Download clients overview */}
      {(data.downloads.qbittorrent || data.downloads.qbittorrentMam || data.downloads.nzbget || data.downloads.nzbgetMusic || data.downloads.slskd) && (
        <section className="mb-8">
          <h2 className="section-label">Downloads</h2>
          <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
            {data.downloads.qbittorrent && <DownloadRow label="qBittorrent" {...data.downloads.qbittorrent} />}
            {data.downloads.qbittorrentMam && <DownloadRow label="qBittorrent (MAM)" {...data.downloads.qbittorrentMam} />}
            {data.downloads.nzbget      && <DownloadRow label="NZBGet"      {...data.downloads.nzbget} />}
            {data.downloads.nzbgetMusic && <DownloadRow label="NZBGet (Music)" {...data.downloads.nzbgetMusic} />}
            {data.downloads.slskd       && <DownloadRow label="Soulseek (slskd)" {...data.downloads.slskd} />}
          </div>
        </section>
      )}

      {/* Active Downloads */}
      <ActiveDownloads data={downloadsData} />

      {/* Music requests from Plexamp Requester */}
      {data.musicRequests && <MusicRequestsSection data={data.musicRequests} />}

      {/* Audiobook requests + Listenarr wanted */}
      {data.audiobooks && (data.audiobooks.requests || data.audiobooks.wanted.length > 0) && <AudiobooksSection data={data.audiobooks} />}

      {/* Comics: Mylar (PanelDrop) wanted + downloads, Komga library health */}
      {data.comics && <ComicsSection data={data.comics} />}

      {/* Reported Issues — someone told us something is broken */}
      {data.openIssues.length > 0 && (
        <section className="mb-8">
          <h2 className="section-label">Reported Issues</h2>
          <div className="bg-gray-900 border border-red-900/60 rounded-lg divide-y divide-gray-800">
            {data.openIssues.map(issue => (
              <div key={issue.id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-red-900/60 text-red-400 shrink-0">
                      {issue.issueType}
                    </span>
                    <p className="text-sm text-white truncate">{issue.title}</p>
                  </div>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {issue.reportedBy}
                    {issue.problemSeason
                      ? ` · S${String(issue.problemSeason).padStart(2, '0')}${issue.problemEpisode ? `E${String(issue.problemEpisode).padStart(2, '0')}` : ''}`
                      : ''}
                    {issue.commentCount ? ` · ${issue.commentCount} comment${issue.commentCount === 1 ? '' : 's'}` : ''}
                    {issue.createdAt ? ` · ${timeAgo(issue.createdAt)}` : ''}
                  </p>
                </div>
                <Link
                  to="/requests?tab=issues"
                  className="text-xs bg-gray-700 hover:bg-gray-600 text-white px-2.5 py-1 rounded transition-colors shrink-0"
                >
                  View
                </Link>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Pending Requests */}
      {data.pendingRequests.length > 0 && (
        <section className="mb-8">
          <h2 className="section-label">Pending Requests</h2>
          <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
            {data.pendingRequests.map(req => (
              <div key={req.id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-white truncate">{req.title}</p>
                  <p className="text-xs text-gray-500 capitalize">{req.type} · {req.requestedBy}</p>
                </div>
                <div className="flex gap-1.5 shrink-0">
                  <button onClick={() => approveMutation.mutate(req.id)} disabled={approveMutation.isPending} className="text-xs bg-green-700 hover:bg-green-600 text-white px-2.5 py-1 rounded transition-colors disabled:opacity-50">Approve</button>
                  <button onClick={() => declineMutation.mutate(req.id)}  disabled={declineMutation.isPending}  className="text-xs bg-gray-700  hover:bg-red-700  text-white px-2.5 py-1 rounded transition-colors disabled:opacity-50">Decline</button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Recently Played */}
      {data.recentlyPlayed.length > 0 && (
        <section className="mb-8">
          <h2 className="section-label">Recently Played</h2>
          <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
            {data.recentlyPlayed.map((item, i) => (
              <div key={i} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <TypeBadge type={item.type} />
                  <div className="min-w-0">
                    <p className="text-sm text-white truncate">{item.title}</p>
                    {item.subtitle && <p className="text-xs text-gray-500 truncate">{item.subtitle}</p>}
                  </div>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="text-xs text-gray-600 hidden sm:block">{item.user}</span>
                  <span className="text-xs text-gray-600">{timeAgo(item.date)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Recently Downloaded */}
      {data.recentlyDownloaded.length > 0 && (
        <section className="mb-8">
          <h2 className="section-label">Recently Downloaded</h2>
          <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
            {data.recentlyDownloaded.map((item, i) => (
              <div key={i} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <span className={`text-xs shrink-0 px-1.5 py-0.5 rounded font-medium ${CLIENT_BADGE[item.client as DlClient]?.[1] ?? CLIENT_BADGE.nzbget[1]}`}>
                    {CLIENT_BADGE[item.client as DlClient]?.[0] ?? 'NZB'}
                  </span>
                  <p className="text-sm text-white truncate">{item.name}</p>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="text-xs text-gray-600 hidden sm:block">{formatSize(item.size)}</span>
                  <span className="text-xs text-gray-600">{timeAgo(item.date)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Recently Added */}
      {data.recentlyAdded.length > 0 && (
        <section>
          <h2 className="section-label">Recently Added</h2>
          <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
            {data.recentlyAdded.map((item, i) => (
              <div key={i} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <TypeBadge type={item.type === 'album' ? 'music' : item.type} />
                  <div className="min-w-0">
                    <p className="text-sm text-white truncate">{item.title}{item.year ? ` (${item.year})` : ''}</p>
                    {item.subtitle && <p className="text-xs text-gray-500 truncate">{item.subtitle}</p>}
                  </div>
                </div>
                <span className="text-xs text-gray-600 shrink-0">{timeAgo(item.date)}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

// ── Music requests ─────────────────────────────────────────────────────
const STAGE_STYLE: Record<string, [string, string]> = {
  failed:    ['Failed',    'bg-red-900/60 text-red-300'],
  stuck:     ['Stuck',     'bg-yellow-900/60 text-yellow-300'],
  searching: ['Searching', 'bg-gray-800 text-gray-400'],
}

// Plexamp Requester stores SQLite datetimes: UTC, "YYYY-MM-DD HH:MM:SS".
const daysSince = (sqlite: string) => Math.floor((Date.now() - new Date(`${sqlite.replace(' ', 'T')}Z`).getTime()) / 86_400_000)

function MusicRequestsSection({ data }: { data: MusicRequests | { error: string } }) {
  const [showAll, setShowAll] = useState(false)
  if ('error' in data) {
    return (
      <section className="mb-8">
        <h2 className="section-label">Music Requests</h2>
        <p className="bg-gray-900 border border-gray-800 rounded-lg px-4 py-3 text-xs text-red-400">{data.error}</p>
      </section>
    )
  }
  const { counts, stages, completed } = data
  const tiles: [string, number, string?][] = [
    ['Searching', stages.searching],
    ['Downloading', stages.downloading + stages.importing, 'text-green-400'],
    ['Stuck', stages.stuck, 'text-yellow-400'],
    ['Failed', counts.failed, 'text-red-400'],
    ['Pending', counts.pending, 'text-blue-400'],
    ['Done today', completed.day],
    ['Done 7 days', completed.week],
    ['Available', counts.available],
  ]
  const shown = showAll ? data.attention : data.attention.slice(0, 6)
  return (
    <section className="mb-8">
      <div className="flex items-baseline justify-between">
        <h2 className="section-label">Music Requests</h2>
        <span className="text-xs text-gray-600">{data.total.toLocaleString()} total · <Link to="/requests/music" className="text-blue-400 hover:text-blue-300">Manage</Link></span>
      </div>
      <div className="grid grid-cols-4 lg:grid-cols-8 gap-2 mb-3">
        {tiles.map(([label, n, color]) => (
          <div key={label} className="bg-gray-900 border border-gray-800 rounded-lg px-2 sm:px-3 py-2 min-w-0">
            <p className={`text-lg sm:text-xl font-bold tabular-nums ${n && color ? color : 'text-white'}`}>{n.toLocaleString()}</p>
            <p className="text-[10px] sm:text-[11px] text-gray-500 truncate">{label}</p>
          </div>
        ))}
      </div>
      {data.attention.length > 0 && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
          {shown.map((r) => {
            const [label, style] = STAGE_STYLE[r.status === 'failed' ? 'failed' : r.stage ?? 'searching'] ?? STAGE_STYLE.searching
            const days = daysSince(r.createdAt)
            const what = r.albums ? (r.albums.length === 1 ? r.albums[0] : `${r.albums.length} albums`) : 'Discography'
            return (
              <div key={r.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`text-[10px] shrink-0 px-1.5 py-0.5 rounded font-medium ${style}`}>{label}</span>
                  <div className="min-w-0">
                    <p className="text-sm text-white truncate" title={r.albums?.join(', ')}>
                      {r.artist} <span className="text-gray-500">· {what}</span>
                    </p>
                    {r.problem && <p className="text-xs text-gray-500 truncate">{r.problem}</p>}
                  </div>
                </div>
                <span className="text-xs text-gray-600 shrink-0">{r.user} · {days < 1 ? 'today' : `${days}d`}</span>
              </div>
            )
          })}
          {data.attention.length > 6 && (
            <button onClick={() => setShowAll((v) => !v)} className="w-full px-4 py-2 text-xs text-gray-500 hover:text-white text-left">
              {showAll ? 'Show fewer' : `Show ${data.attention.length - 6} more`}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

// "2.38.0" → "v2.38.0"; a build with no version number ("main@33116da") as it is.
const showVersion = (v: string) => (/^\d/.test(v) ? `v${v}` : v)

const BOOK_STAGE: Record<string, [string, string]> = {
  failed:  ['Failed', 'bg-red-900/60 text-red-300'],
  stuck:   ['Not in ABS', 'bg-yellow-900/60 text-yellow-300'],
  missing: ['Not found', 'bg-gray-800 text-gray-400'],
}

function AudiobooksSection({ data }: { data: Audiobooks }) {
  const [showAll, setShowAll] = useState(false)
  const req = data.requests && !('error' in data.requests) ? data.requests : null
  const reqError = data.requests && 'error' in data.requests ? data.requests.error : null
  const tiles: [string, number, string?][] = req
    ? [
        ['Searching', req.stages.searching],
        ['Downloading', req.stages.downloading + req.stages.importing, 'text-green-400'],
        ['Not found', req.stages.missing, 'text-yellow-400'],
        ['Not in ABS', req.stages.stuck, 'text-yellow-400'],
        ['Failed', req.counts.failed, 'text-red-400'],
        ['Pending', req.counts.pending, 'text-blue-400'],
        ['Done 7 days', req.completed.week],
        ['Wanted', data.wanted.length, 'text-yellow-400'],
      ]
    : [['Wanted', data.wanted.length, 'text-yellow-400']]
  // Requests that need a look, then Listenarr's wanted books.
  const rows = [
    ...(req?.attention ?? []).map((r) => ({
      key: `r${r.id}`,
      badge: BOOK_STAGE[r.status === 'failed' ? 'failed' : r.stage ?? 'missing'] ?? BOOK_STAGE.missing,
      title: r.title, by: r.authors.join(', '), problem: r.problem,
      right: `${r.user} · ${daysSince(r.createdAt) < 1 ? 'today' : `${daysSince(r.createdAt)}d`}`,
    })),
    ...data.wanted.map((b, i) => ({
      key: `w${i}`,
      badge: ['Wanted', 'bg-gray-800 text-gray-400'] as [string, string],
      title: b.title, by: b.authors.join(', '), problem: b.series,
      right: b.instance,
    })),
  ]
  const shown = showAll ? rows : rows.slice(0, 6)
  return (
    <section className="mb-8">
      <div className="flex items-baseline justify-between">
        <h2 className="section-label">Audiobooks</h2>
        {req && <span className="text-xs text-gray-600">{req.total.toLocaleString()} requests · <Link to="/requests/audiobooks" className="text-blue-400 hover:text-blue-300">Manage</Link></span>}
      </div>
      {reqError && <p className="bg-gray-900 border border-gray-800 rounded-lg px-4 py-2 mb-3 text-xs text-red-400">Audiobook Requester: {reqError}</p>}
      <div className={`grid gap-2 mb-3 ${req ? 'grid-cols-4 lg:grid-cols-8' : 'grid-cols-4'}`}>
        {tiles.map(([label, n, color]) => (
          <div key={label} className="bg-gray-900 border border-gray-800 rounded-lg px-2 sm:px-3 py-2 min-w-0">
            <p className={`text-lg sm:text-xl font-bold tabular-nums ${n && color ? color : 'text-white'}`}>{n.toLocaleString()}</p>
            <p className="text-[10px] sm:text-[11px] text-gray-500 truncate">{label}</p>
          </div>
        ))}
      </div>
      {rows.length > 0 && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
          {shown.map((r) => (
            <div key={r.key} className="px-4 py-2.5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`text-[10px] shrink-0 px-1.5 py-0.5 rounded font-medium ${r.badge[1]}`}>{r.badge[0]}</span>
                <div className="min-w-0">
                  <p className="text-sm text-white truncate">
                    {r.title}{r.by && <span className="text-gray-500"> · {r.by}</span>}
                  </p>
                  {r.problem && <p className="text-xs text-gray-500 truncate">{r.problem}</p>}
                </div>
              </div>
              <span className="text-xs text-gray-600 shrink-0">{r.right}</span>
            </div>
          ))}
          {rows.length > 6 && (
            <button onClick={() => setShowAll((v) => !v)} className="w-full px-4 py-2 text-xs text-gray-500 hover:text-white text-left">
              {showAll ? 'Show fewer' : `Show ${rows.length - 6} more`}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function ComicsSection({ data }: { data: Comics }) {
  const [showAll, setShowAll] = useState(false)
  const mylar = data.mylar && !('error' in data.mylar) ? data.mylar : null
  const komga = data.komga && !('error' in data.komga) ? data.komga : null
  const errors = [
    data.mylar && 'error' in data.mylar ? `Mylar: ${data.mylar.error}` : null,
    data.komga && 'error' in data.komga ? `Komga: ${data.komga.error}` : null,
  ].filter(Boolean) as string[]
  const alerts = [
    ...(mylar?.stoppedQueues.length ? [`Mylar's ${mylar.stoppedQueues.join(', ')} ${mylar.stoppedQueues.length > 1 ? 'have' : 'has'} stopped. Searches or imports won't run until Mylar restarts.`] : []),
    ...(mylar?.stranded ? [`${mylar.stranded} finished download${mylar.stranded > 1 ? 's' : ''} never made it into the library. Open PanelDrop → Activity to process ${mylar.stranded > 1 ? 'them' : 'it'}.`] : []),
    ...(komga?.libraries.filter((l) => l.unavailable).map((l) => `Komga can't reach the ${l.name} library folder.`) ?? []),
  ]
  const tiles: [string, number | null | undefined, string?][] = [
    ...(mylar ? [
      ['Series', mylar.series],
      ['Wanted', mylar.wanted.length, 'text-yellow-400'],
      ['Downloading', mylar.snatchedPending, 'text-green-400'],
      ['Got today', mylar.grabbedDay],
      ['Got 7 days', mylar.grabbedWeek],
      ...(mylar.stranded != null ? [['Stuck', mylar.stranded, 'text-red-400']] : []),
    ] as [string, number, string?][] : []),
    ...(komga ? [
      ['In Komga', komga.books],
      ['Unreadable', komga.broken, 'text-red-400'],
      ['In trash', komga.trash, 'text-yellow-400'],
    ] as [string, number | null, string?][] : []),
  ].filter(([, n]) => n != null)
  const ago = (iso: string) => {
    const d = Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000)
    return d < 1 ? 'today' : `${d}d`
  }
  // Fresh downloads first (Mylar's history, else Komga's newest books), then what's still wanted.
  const rows = [
    ...(mylar
      ? mylar.recent.slice(0, 5).map((r, i) => ({ key: `g${i}`, badge: ['Got', 'bg-green-900/60 text-green-300'], title: `${r.series} #${r.issue}`, sub: null as string | null, right: ago(r.date) }))
      : (komga?.recent ?? []).slice(0, 5).map((b, i) => ({ key: `k${i}`, badge: ['New', 'bg-green-900/60 text-green-300'], title: b.number ? `${b.series} #${b.number}` : b.title, sub: null as string | null, right: ago(b.date) }))),
    ...(mylar?.wanted ?? []).map((w, i) => ({
      key: `w${i}`, badge: ['Wanted', 'bg-gray-800 text-gray-400'],
      title: `${w.series}${w.year ? ` (${w.year})` : ''} #${w.issue}`,
      sub: w.date ? `Out ${w.date}` : null, right: '',
    })),
  ]
  const shown = showAll ? rows : rows.slice(0, 8)
  if (!tiles.length && !rows.length && !errors.length && !alerts.length) return null
  return (
    <section className="mb-8">
      <div className="flex items-baseline justify-between">
        <h2 className="section-label">Comics</h2>
        <span className="text-xs text-gray-600">
          {data.panelUrl && <a href={data.panelUrl} target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300">PanelDrop</a>}
          {data.panelUrl && data.komgaUrl && ' · '}
          {data.komgaUrl && <a href={data.komgaUrl} target="_blank" rel="noreferrer" className="text-blue-400 hover:text-blue-300">Komga</a>}
        </span>
      </div>
      {errors.map((e) => <p key={e} className="bg-gray-900 border border-gray-800 rounded-lg px-4 py-2 mb-3 text-xs text-red-400">{e}</p>)}
      {alerts.map((a) => <p key={a} className="bg-gray-900 border border-red-900/60 rounded-lg px-4 py-2 mb-3 text-xs text-red-300">{a}</p>)}
      {tiles.length > 0 && (
        <div className="grid gap-2 mb-3 grid-cols-3 sm:grid-cols-5 lg:grid-cols-9">
          {tiles.map(([label, n, color]) => (
            <div key={label} className="bg-gray-900 border border-gray-800 rounded-lg px-2 sm:px-3 py-2 min-w-0">
              <p className={`text-lg sm:text-xl font-bold tabular-nums ${n && color ? color : 'text-white'}`}>{(n ?? 0).toLocaleString()}</p>
              <p className="text-[10px] sm:text-[11px] text-gray-500 truncate">{label}</p>
            </div>
          ))}
        </div>
      )}
      {rows.length > 0 && (
        <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
          {shown.map((r) => (
            <div key={r.key} className="px-4 py-2.5 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`text-[10px] shrink-0 px-1.5 py-0.5 rounded font-medium ${r.badge[1]}`}>{r.badge[0]}</span>
                <div className="min-w-0">
                  <p className="text-sm text-white truncate">{r.title}</p>
                  {r.sub && <p className="text-xs text-gray-500 truncate">{r.sub}</p>}
                </div>
              </div>
              {r.right && <span className="text-xs text-gray-600 shrink-0">{r.right}</span>}
            </div>
          ))}
          {rows.length > 8 && (
            <button onClick={() => setShowAll((v) => !v)} className="w-full px-4 py-2 text-xs text-gray-500 hover:text-white text-left">
              {showAll ? 'Show fewer' : `Show ${rows.length - 8} more`}
            </button>
          )}
        </div>
      )}
    </section>
  )
}

function ListeningSection({ sessions }: { sessions: Audiobooks['listening'] }) {
  return (
    <section className="mb-8">
      <h2 className="section-label">Listening Now</h2>
      <div className="bg-gray-900 border border-gray-800 rounded-lg divide-y divide-gray-800">
        {sessions.map((s, i) => {
          const pct = s.duration ? Math.min(100, Math.round((s.currentTime / s.duration) * 100)) : null
          return (
            <div key={i} className="px-4 py-3 space-y-2">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm text-white truncate">{s.title}{s.author && <span className="text-gray-500"> · {s.author}</span>}</p>
                  <p className="text-xs text-gray-500">{s.user}{s.device ? ` · ${s.device}` : ''}</p>
                </div>
                <span className="text-[10px] shrink-0 mt-0.5 px-1.5 py-0.5 rounded font-medium bg-teal-900/60 text-teal-300">Audiobookshelf</span>
              </div>
              {s.duration != null && (
                <>
                  <div className="flex justify-end text-xs text-gray-500 tabular-nums">
                    {formatDuration(s.currentTime * 1000)} / {formatDuration(s.duration * 1000)}
                  </div>
                  <div className="w-full bg-gray-800 rounded-full h-0.5">
                    <div className="bg-teal-500 h-0.5 rounded-full" style={{ width: `${pct}%` }} />
                  </div>
                </>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}

// ── Small components ───────────────────────────────────────────────────
function formatDiskBytes(bytes: number): string {
  const tb = bytes / 1_099_511_627_776
  if (tb >= 1) return `${tb.toFixed(1)} TB`
  const gb = bytes / 1_073_741_824
  return `${gb.toFixed(0)} GB`
}

function DiskUsageCard({ disk }: { disk: { total: number; free: number; used: number } }) {
  const pct = disk.total > 0 ? (disk.used / disk.total) * 100 : 0
  const color = pct >= 95 ? 'text-red-400' : pct >= 90 ? 'text-orange-400' : 'text-white'
  const barColor = pct >= 95 ? 'bg-red-500' : pct >= 90 ? 'bg-orange-500' : 'bg-blue-500'
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg px-4 py-3">
      <p className={`text-2xl font-bold tabular-nums ${color}`}>{pct.toFixed(1)}%</p>
      <p className="text-xs text-gray-500 mt-0.5">Plex Drive Used · {formatDiskBytes(disk.used)}</p>
      <div className="mt-2 h-1.5 rounded-full bg-gray-800 overflow-hidden">
        <div className={`h-full rounded-full ${barColor}`} style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
    </div>
  )
}

function StatCard({ label, value, highlight = false }: { label: string; value: number | string | null; highlight?: boolean }) {
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg px-4 py-3">
      <p className={`text-2xl font-bold tabular-nums ${highlight && value ? 'text-blue-400' : 'text-white'}`}>
        {value === null ? '—' : typeof value === 'number' ? value.toLocaleString() : value}
      </p>
      <p className="text-xs text-gray-500 mt-0.5">{label}</p>
    </div>
  )
}

function DownloadRow({ label, ok, dlSpeed, upSpeed, active }: {
  label: string; ok: boolean; dlSpeed: number; upSpeed?: number; active: number
}) {
  const idle = active === 0 && dlSpeed === 0
  return (
    <div className="px-4 py-3 flex items-center justify-between">
      <div className="flex items-center gap-2">
        <span className={`w-1.5 h-1.5 rounded-full ${ok ? 'bg-green-400' : 'bg-red-500'}`} />
        <span className="text-sm text-white">{label}</span>
        {!idle && <span className="text-xs text-gray-500">{active} active</span>}
      </div>
      <div className="flex gap-4 text-xs">
        {idle
          ? <span className="text-gray-600">Idle</span>
          : <>
              <span className="text-green-400">↓ {formatSpeed(dlSpeed)}</span>
              {upSpeed !== undefined && <span className="text-blue-400">↑ {formatSpeed(upSpeed)}</span>}
            </>
        }
      </div>
    </div>
  )
}

// Data per Plex user: what their streams use right now, and what Plex sent them
// in the last 24 hours. Users not streaming now appear (dimmed) when they used
// 100 MB or more in that time.
function UserBandwidth({ users }: { users: NonNullable<DashboardData['plexUserBandwidth']> }) {
  const totalKbps = users.reduce((s, u) => s + u.kbps, 0)
  const has24h = users.some((u) => u.bytes24h != null)
  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg mb-3">
      <div className="px-4 py-2 flex items-center justify-between gap-3 text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-800">
        <span>Data by user</span>
        <span className="flex gap-4 tabular-nums normal-case tracking-normal">
          <span className="w-24 text-right">Now · {formatKbps(totalKbps)}</span>
          {has24h && <span className="w-16 text-right">Last 24 h</span>}
        </span>
      </div>
      <div className="divide-y divide-gray-800">
        {users.map((u) => (
          <div key={u.user} className={`px-4 py-2 flex items-center justify-between gap-3 text-sm ${u.streams ? '' : 'opacity-60'}`}>
            <div className="min-w-0 flex items-center gap-2">
              <span className="text-white truncate">{u.user}</span>
              {u.streams > 1 && <span className="text-xs text-gray-500 shrink-0">{u.streams} streams</span>}
              {u.remote && <span className="text-[10px] text-blue-300 bg-blue-900/40 rounded px-1.5 py-0.5 shrink-0">remote</span>}
            </div>
            <div className="flex gap-4 text-xs tabular-nums shrink-0">
              <span className={`w-24 text-right ${u.streams ? 'text-green-400' : 'text-gray-600'}`}>{u.streams ? formatKbps(u.kbps) : 'idle'}</span>
              {has24h && <span className="w-16 text-right text-gray-400">{u.bytes24h != null ? formatSize(u.bytes24h) : '—'}</span>}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

const TYPE_BADGE: Record<string, string> = {
  movie:   'bg-blue-900/60 text-blue-300',
  episode: 'bg-green-900/60 text-green-300',
  music:   'bg-purple-900/60 text-purple-300',
}
const TYPE_LABEL: Record<string, string> = { movie: 'Movie', episode: 'TV', music: 'Music' }

function TypeBadge({ type }: { type: string }) {
  return (
    <span className={`text-xs shrink-0 px-1.5 py-0.5 rounded font-medium ${TYPE_BADGE[type] ?? 'bg-gray-800 text-gray-400'}`}>
      {TYPE_LABEL[type] ?? type}
    </span>
  )
}
