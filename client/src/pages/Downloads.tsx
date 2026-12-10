import { useState, useRef, useEffect, useCallback } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useConfig } from '../store/config'
import api from '../services/api'

// One per NZBGet instance, keyed by its service name — each has its own queue,
// speed limit and error, and its NZBIDs are only unique within that instance.
const NZB_CLIENTS = [
  { key: 'nzbget', label: 'NZBGet', short: 'NZB' },
  { key: 'nzbgetMusic', label: 'NZBGet (Music)', short: 'NZB Music' },
] as const
type NzbClient = typeof NZB_CLIENTS[number]['key']
// Same for qBittorrent. Only the main instance is ever auto-deleted from: the
// MAM one holds Listenarr-MAM's torrents, which have to keep seeding.
const QBIT_CLIENTS = [
  { key: 'qbittorrent', label: 'qBittorrent', short: 'qBit' },
  { key: 'qbittorrentMam', label: 'qBittorrent (MAM)', short: 'qBit MAM' },
] as const
type QbitClient = typeof QBIT_CLIENTS[number]['key']
// slskd (Soulseek, fed by Soularr): one item per album folder. It can't pause,
// and removing only cancels/clears the transfer, never touches imported files.
const SLSKD = { key: 'slskd', label: 'Soulseek', short: 'Soulseek' } as const
type DownloadClient = QbitClient | NzbClient | 'slskd'
const isQbit = (c: DownloadClient): c is QbitClient => QBIT_CLIENTS.some((q) => q.key === c)
const clientMeta = (c: DownloadClient) => [...QBIT_CLIENTS, ...NZB_CLIENTS, SLSKD].find((x) => x.key === c)!
type ArrService = 'sonarr' | 'radarr' | 'lidarr'

interface DownloadItem {
  id: string
  client: DownloadClient
  name: string
  category: string
  size: number
  downloaded: number
  progress: number
  dlSpeed: number
  upSpeed: number
  eta: number
  status: string
  rawState: string
  canDeleteFiles: boolean
  history?: boolean   // an NZBGet history entry (finished/failed), not a queued group
  dead?: 'no-metadata' | 'no-seeders' | null
}

interface ImportingItem {
  id: string
  groupIds: string[]   // all underlying queue record ids sharing this download (season packs etc.)
  service: ArrService
  mediaTitle: string | null
  title: string
  state: 'importPending' | 'importing' | 'importBlocked'
  downloadClient: string | null
  downloadId: string | null   // qBittorrent torrent hash
  protocol: 'torrent' | 'usenet' | null
  size: number
  statusMessages: string[]
}

interface DownloadsData {
  queue: DownloadItem[]
  completed: DownloadItem[]
  importing: ImportingItem[]
  arrQueueHashes: string[]   // all download IDs currently tracked by Sonarr/Radarr/Lidarr
  arrQueueOk: boolean        // false if any arr's queue couldn't be read (hashes incomplete)
  replaceDeadTorrents?: boolean // server replaces dead torrents through the *arrs
  arrCategories: string[]    // qBittorrent categories the arrs use — the sweep touches nothing else
  limits: Record<QbitClient, { speedLimitMode: number } | null> & Record<NzbClient, { speedLimit: number } | null> & { slskd?: null }
  errors: Record<DownloadClient, string | null>
}

interface ManualImportFile {
  id: number
  path: string
  name: string
  size: number
  quality: unknown
  qualityName: string
  releaseGroup: string | null
  languages: { id: number; name: string }[]
  indexerFlags: number
  downloadId: string
  rejections: string[]
  movieId: number | null
  movieTitle: string | null
  seriesId: number | null
  seriesTitle: string | null
  episodeIds: number[]
  episodeLabels: string[]
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(0)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return '0 B'
}

function formatSpeed(bps: number): string {
  if (bps >= 1_048_576) return `${(bps / 1_048_576).toFixed(1)} MB/s`
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`
  return '0 B/s'
}

function formatEta(seconds: number): string {
  if (seconds < 0) return '—'
  if (seconds === 0) return '—'
  if (seconds >= 8640000) return '∞'  // qBit sentinel: 8640000s = 100 days = "no peers"
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
  if (seconds >= 60) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${seconds}s`
}

function statusColor(status: string): string {
  if (status === 'downloading') return 'text-blue-400'
  if (status === 'seeding') return 'text-green-400'
  if (status.includes('paused')) return 'text-yellow-400'
  if (status === 'error') return 'text-red-400'
  if (status === 'queued') return 'text-gray-500'
  if (status === 'processing') return 'text-purple-400'
  if (status === 'stalled' || status === 'finding peers') return 'text-orange-400'
  if (status === 'success') return 'text-green-500'
  if (status === 'failure' || status === 'deleted' || status === 'failed') return 'text-red-500'
  if (status === 'completed') return 'text-green-500'
  return 'text-gray-400'
}

function ClientBadge({ client }: { client: DownloadClient }) {
  return (
    <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 whitespace-nowrap ${
      client === 'qbittorrent' ? 'bg-blue-900/60 text-blue-300'
        : client === 'qbittorrentMam' ? 'bg-teal-900/60 text-teal-300'
        : client === 'nzbgetMusic' ? 'bg-purple-900/60 text-purple-300'
        : client === 'slskd' ? 'bg-pink-900/60 text-pink-300'
        : 'bg-green-900/60 text-green-300'
    }`}>
      {clientMeta(client)?.short ?? 'NZB'}
    </span>
  )
}

// Track when each item first entered 'importing' state so we can show elapsed time + avg rate.
// Key = `${service}-${id}`, value = Date.now() when first seen as 'importing'.
function useImportingTimestamps(importing: ImportingItem[] | undefined) {
  const startTimes = useRef<Map<string, number>>(new Map())
  const [, setTick] = useState(0)

  useEffect(() => {
    if (!importing) return
    const keys = new Set<string>()
    for (const item of importing) {
      const key = `${item.service}-${item.id}`
      keys.add(key)
      if (item.state === 'importing' && !startTimes.current.has(key)) {
        startTimes.current.set(key, Date.now())
      }
    }
    // Remove stale entries
    for (const k of startTimes.current.keys()) {
      if (!keys.has(k)) startTimes.current.delete(k)
    }
  }, [importing])

  // Tick every second while anything is actively importing
  useEffect(() => {
    const active = importing?.some((i) => i.state === 'importing') ?? false
    if (!active) return
    const id = setInterval(() => setTick((t) => t + 1), 1000)
    return () => clearInterval(id)
  }, [importing])

  return (key: string) => startTimes.current.get(key) ?? null
}

// When autoDeleteAfterImport is enabled, fire a qBit delete when an item
// disappears from the 'importing' list (= Sonarr/Radarr completed the import).
function useAutoDelete(
  importing: ImportingItem[] | undefined,
  enabled: boolean,
  onDelete: (hash: string) => void,
) {
  const onDeleteRef = useRef(onDelete)
  onDeleteRef.current = onDelete

  const prev = useRef<Map<string, string>>(new Map()) // key → downloadId

  useEffect(() => {
    if (!importing) return
    const currentKeys = new Set(importing.map((i) => `${i.service}-${i.id}`))

    if (enabled) {
      for (const [key, downloadId] of prev.current) {
        if (!currentKeys.has(key) && downloadId) {
          onDeleteRef.current(downloadId)
        }
      }
    }

    prev.current = new Map(
      importing
        .filter((i) => i.state === 'importing' && i.protocol === 'torrent' && i.downloadId)
        .map((i) => [`${i.service}-${i.id}`, i.downloadId!])
    )
  }, [importing, enabled]) // onDelete intentionally excluded — accessed via ref
}

export default function Downloads() {
  const { enabledServices, config } = useConfig()
  const queryClient = useQueryClient()
  const [tab, setTab] = useState<'queue' | 'completed'>('queue')
  const [clientFilter, setClientFilter] = useState<'all' | DownloadClient>('all')
  const [categoryFilter, setCategoryFilter] = useState('all')
  const [deleteTarget, setDeleteTarget] = useState<DownloadItem | null>(null)
  const [confirmClearHistory, setConfirmClearHistory] = useState(false)
  const [manualImportItem, setManualImportItem] = useState<ImportingItem | null>(null)
  const [selectedFiles, setSelectedFiles] = useState<Set<number>>(new Set())

  const qbitClients = QBIT_CLIENTS.filter((c) => enabledServices.includes(c.key))
  const hasQbit = qbitClients.length > 0
  const nzbClients = NZB_CLIENTS.filter((c) => enabledServices.includes(c.key))
  const hasNzb = nzbClients.length > 0
  const hasSlskd = enabledServices.includes('slskd')
  const listClients = [...qbitClients, ...nzbClients, ...(hasSlskd ? [SLSKD] : [])]

  const { data, isLoading } = useQuery<DownloadsData>({
    queryKey: ['downloads'],
    queryFn: async () => (await api.get<DownloadsData>('/downloads')).data,
    refetchInterval: 10_000,
    enabled: hasQbit || hasNzb || hasSlskd,
  })

  const getImportStart = useImportingTimestamps(data?.importing)

  const qbitAction = useMutation({
    mutationFn: ({ client = 'qbittorrent', ...body }: { client?: QbitClient; hash: string; action: string; deleteFiles?: boolean }) =>
      api.post(`/downloads/${client}/action`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['downloads'] }),
  })

  const autoDelete = config?.autoDeleteAfterImport ?? false

  // Use a ref so useAutoDelete and the sweep never go stale on qbitAction's
  // unstable reference (useMutation returns a new object every render).
  const qbitMutateRef = useRef(qbitAction.mutate)
  qbitMutateRef.current = qbitAction.mutate

  // Imports finishing only ever free up the main qBittorrent's torrents (the arrs' client).
  const handleAutoDelete = useCallback((hash: string) => {
    qbitMutateRef.current({ client: 'qbittorrent', hash, action: 'delete', deleteFiles: true })
  }, []) // stable — reads qbitAction via ref
  useAutoDelete(data?.importing, autoDelete, handleAutoDelete)

  // Sweep seeding qBit torrents that Sonarr/Radarr/Lidarr is no longer tracking.
  // Fires whenever autoDelete is true and data is available.
  // didSweep resets to false when autoDelete turns off, so re-enabling re-sweeps.
  const didSweep = useRef(false)
  useEffect(() => {
    if (!autoDelete) {
      didSweep.current = false   // reset so re-enabling triggers a fresh sweep
      return
    }
    // Never sweep on an incomplete hash list — an arr that timed out would make
    // every torrent it is still waiting to import look like an orphan.
    if (!data || didSweep.current || !data.arrQueueOk) return
    didSweep.current = true
    // The arrs report download IDs in upper case, qBittorrent in lower.
    const arrHashes = new Set((data.arrQueueHashes ?? []).map((h) => h.toLowerCase()))
    // Only torrents in a category an arr files under: Listenarr's 'audiobooks'
    // and anything added by hand aren't in any arr queue, but aren't orphans either.
    const arrCategories = new Set(data.arrCategories ?? [])
    const allQbitItems = [...(data.queue ?? []), ...(data.completed ?? [])]
    const seedingOrphans = allQbitItems.filter(
      (item) => item.client === 'qbittorrent' && item.status === 'seeding'
        && arrCategories.has(item.category) && !arrHashes.has(item.id.toLowerCase())
    )
    for (const item of seedingOrphans) {
      qbitMutateRef.current({ client: 'qbittorrent', hash: item.id, action: 'delete', deleteFiles: true })
    }
  }, [autoDelete, data])

  const nzbAction = useMutation({
    mutationFn: ({ client, ...body }: { client: NzbClient; id: string; action: string; history?: boolean }) =>
      api.post(`/downloads/${client}/action`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['downloads'] }),
  })

  const clearHistory = useMutation({
    mutationFn: () => api.post('/downloads/clear-history', {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['downloads'] }),
  })

  const slskdAction = useMutation({
    mutationFn: (id: string) => api.post('/downloads/slskd/action', { id, action: 'delete' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['downloads'] }),
  })

  const clearImport = useMutation({
    mutationFn: (body: { service: ArrService; ids: string[] }) =>
      api.post('/downloads/clear-import', body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['downloads'] }),
  })

  const { data: manualImportFiles, isLoading: manualImportLoading, error: manualImportError } = useQuery<{ files: ManualImportFile[] }>({
    queryKey: ['manual-import', manualImportItem?.service, manualImportItem?.downloadId],
    queryFn: async () =>
      (await api.get<{ files: ManualImportFile[] }>('/downloads/manual-import', {
        params: { service: manualImportItem!.service, downloadId: manualImportItem!.downloadId },
      })).data,
    enabled: !!manualImportItem?.downloadId,
  })

  const submitManualImport = useMutation({
    mutationFn: (body: { service: ArrService; files: ManualImportFile[] }) =>
      api.post('/downloads/manual-import', body),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['downloads'] })
      setManualImportItem(null)
      setSelectedFiles(new Set())
    },
  })

  // Pre-select every candidate file (minus ones with 0-tolerance rejections) once loaded
  useEffect(() => {
    if (!manualImportFiles) return
    setSelectedFiles(new Set(manualImportFiles.files.map((f) => f.id)))
  }, [manualImportFiles])

  const toggleQbitLimit = useMutation({
    mutationFn: (client: QbitClient) => api.post(`/downloads/${client}/toggle-limit`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['downloads'] }),
  })

  const setNzbLimit = useMutation({
    mutationFn: ({ client, limit }: { client: NzbClient; limit: number }) =>
      api.post(`/downloads/${client}/set-limit`, { limit }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['downloads'] }),
  })

  if (!hasQbit && !hasNzb && !hasSlskd) {
    return (
      <div className="p-6">
        <h1 className="text-2xl font-bold text-white mb-4">Downloads</h1>
        <p className="text-gray-500">Enable qBittorrent or NZBGet in Settings to see downloads.</p>
      </div>
    )
  }

  const allItems = data ? [...data.queue, ...data.completed] : []
  const categories = ['all', ...Array.from(new Set(allItems.map((i) => i.category).filter(Boolean))).sort()]
  const items = tab === 'queue' ? (data?.queue || []) : (data?.completed || [])

  const filtered = items.filter((item) => {
    if (clientFilter !== 'all' && item.client !== clientFilter) return false
    if (categoryFilter !== 'all' && item.category !== categoryFilter) return false
    return true
  })

  const handleAction = (item: DownloadItem, action: 'pause' | 'resume' | 'delete', deleteFiles = false) => {
    if (item.client === 'slskd') {
      if (action === 'delete') slskdAction.mutate(item.id)
    } else if (isQbit(item.client)) {
      qbitAction.mutate({ client: item.client, hash: item.id, action, deleteFiles })
    } else {
      nzbAction.mutate({ client: item.client, id: item.id, action, history: item.history })
    }
  }

  const nzbHistoryCount = (data?.completed || []).filter((i) => i.history).length

  const isPaused = (item: DownloadItem) => item.status.includes('paused')

  return (
    <div className="p-6 max-w-6xl">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap mb-6">
        <h1 className="text-2xl font-bold text-white">Downloads</h1>
        <div className="flex items-center gap-2 flex-wrap">
          {QBIT_CLIENTS.map(({ key, label, short }) => {
            const limit = data?.limits[key]
            if (!limit) return null
            const limited = limit.speedLimitMode === 1
            return (
              <button
                key={key}
                onClick={() => toggleQbitLimit.mutate(key)}
                disabled={toggleQbitLimit.isPending}
                title={limited ? `${label}: alt speed ON — click to remove limit` : `Click to enable ${label}'s alt speed limit`}
                className={`text-xs px-3 py-1.5 rounded border transition-colors ${
                  limited
                    ? 'bg-yellow-900/40 border-yellow-700 text-yellow-300 hover:bg-yellow-900/60'
                    : 'bg-gray-800 border-gray-700 text-gray-400 hover:text-white'
                }`}
              >
                {short} {limited ? 'Limited' : 'Full Speed'}
              </button>
            )
          })}
          {NZB_CLIENTS.map(({ key, label, short }) => {
            const limit = data?.limits[key]
            if (!limit) return null
            const nzbSpeedLimit = limit.speedLimit
            return (
              <button
                key={key}
                onClick={() => setNzbLimit.mutate({ client: key, limit: nzbSpeedLimit > 0 ? 0 : 1024 })}
                disabled={setNzbLimit.isPending}
                title={nzbSpeedLimit > 0 ? `${label} limited to ${nzbSpeedLimit} KB/s — click to remove` : `Click to limit ${label} to 1 MB/s`}
                className={`text-xs px-3 py-1.5 rounded border transition-colors ${
                  nzbSpeedLimit > 0
                    ? 'bg-yellow-900/40 border-yellow-700 text-yellow-300 hover:bg-yellow-900/60'
                    : 'bg-gray-800 border-gray-700 text-gray-400 hover:text-white'
                }`}
              >
                {short} {nzbSpeedLimit > 0 ? `Limited (${nzbSpeedLimit >= 1024 ? `${Math.round(nzbSpeedLimit / 1024)} MB/s` : `${nzbSpeedLimit} KB/s`})` : 'Full Speed'}
              </button>
            )
          })}
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 mb-4 border-b border-gray-800">
        {(['queue', 'completed'] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-4 py-2 text-sm font-medium transition-colors -mb-px border-b-2 ${
              tab === t
                ? 'border-blue-500 text-white'
                : 'border-transparent text-gray-500 hover:text-gray-300'
            }`}
          >
            {t === 'queue' ? 'Queue' : 'Completed'}
            {t === 'queue' && data && (
              <span className="ml-1.5 text-xs bg-gray-700 text-gray-300 px-1.5 py-0.5 rounded-full">
                {data.queue.length}
              </span>
            )}
          </button>
        ))}
        {tab === 'completed' && nzbHistoryCount > 0 && (
          <button
            onClick={() => setConfirmClearHistory(true)}
            disabled={clearHistory.isPending}
            title="Remove every finished, failed and deleted item from NZBGet's history"
            className="ml-auto mb-1 text-xs px-3 py-1.5 rounded border bg-gray-800 border-gray-700 text-gray-400 hover:text-white hover:border-red-700 transition-colors disabled:opacity-50"
          >
            {clearHistory.isPending ? 'Clearing…' : `Clear history (${nzbHistoryCount})`}
          </button>
        )}
      </div>
      {clearHistory.isError && (
        <p className="text-xs text-red-400 mb-3">Couldn't clear history. Check that NZBGet is reachable.</p>
      )}

      {/* Importing panel */}
      {data && data.importing.length > 0 && (
        <div className="mb-5 bg-violet-950/30 border border-violet-800/50 rounded-xl overflow-hidden">
          <div className="flex items-center gap-2 px-4 py-2.5 border-b border-violet-800/40">
            <span className="relative flex h-2.5 w-2.5 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-violet-400 opacity-75" />
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-violet-500" />
            </span>
            <span className="text-xs font-semibold text-violet-300 uppercase tracking-wide">
              Importing to Library
            </span>
            <div className="ml-auto flex items-center gap-3">
              {autoDelete && (
                <span className="text-xs text-orange-400/80" title="Auto-remove from qBittorrent after import is enabled">
                  ⚡ auto-remove on
                </span>
              )}
              <span className="text-xs text-violet-500">
                {data.importing.length} item{data.importing.length !== 1 ? 's' : ''}
              </span>
              {data.importing.length > 1 && (
                <button
                  onClick={() => {
                    for (const item of data.importing) {
                      clearImport.mutate({ service: item.service, ids: item.groupIds })
                    }
                  }}
                  disabled={clearImport.isPending}
                  title="Remove all of these from the Sonarr/Radarr/Lidarr queue and download client (use if the files already imported but are stuck)"
                  className="text-xs px-2 py-0.5 rounded shrink-0 bg-gray-800 hover:bg-red-800 text-gray-400 hover:text-white transition-colors disabled:opacity-50"
                >
                  Clear All
                </button>
              )}
            </div>
          </div>
          <div className="divide-y divide-violet-800/20">
            {data.importing.map((item) => {
              const key = `${item.service}-${item.id}`
              const startedAt = getImportStart(key)
              const elapsedSec = startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0
              // Estimated avg rate: size / elapsed (only meaningful after a few seconds)
              const avgRate = item.state === 'importing' && elapsedSec >= 3 && item.size > 0
                ? item.size / elapsedSec
                : null

              return (
                <div key={key} className="px-4 py-3 space-y-2">
                  {/* Top row: badge + titles + state pill */}
                  <div className="flex items-start gap-3">
                    <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium shrink-0 mt-0.5 ${
                      item.service === 'sonarr'
                        ? 'bg-blue-900/60 text-blue-300'
                        : item.service === 'lidarr'
                        ? 'bg-purple-900/60 text-purple-300'
                        : 'bg-yellow-900/60 text-yellow-300'
                    }`}>
                      {item.service === 'sonarr' ? 'TV' : item.service === 'lidarr' ? 'Music' : 'Movie'}
                    </span>
                    <div className="flex-1 min-w-0">
                      {item.mediaTitle && (
                        <div className="text-white text-sm font-medium truncate">{item.mediaTitle}</div>
                      )}
                      <div className={`truncate ${item.mediaTitle ? 'text-xs text-violet-300/60' : 'text-sm text-white'}`}>
                        {item.title}
                      </div>
                      {item.statusMessages.length > 0 && (
                        <div className={`text-xs mt-0.5 truncate ${item.state === 'importBlocked' ? 'text-red-400' : 'text-amber-400'}`}>
                          {item.statusMessages[0]}
                        </div>
                      )}
                    </div>
                    <span className={`text-xs px-2 py-0.5 rounded-full shrink-0 font-medium ${
                      item.state === 'importing'
                        ? 'bg-violet-700/60 text-violet-200'
                        : item.state === 'importBlocked'
                        ? 'bg-red-900/60 text-red-300'
                        : 'bg-gray-700/60 text-gray-400'
                    }`}>
                      {item.state === 'importing' ? 'Copying…' : item.state === 'importBlocked' ? 'Blocked' : 'Pending'}
                    </span>
                    {item.state === 'importBlocked' && item.service !== 'lidarr' && (
                      <button
                        onClick={() => setManualImportItem(item)}
                        title="Review the file(s) Radarr/Sonarr found and confirm the import"
                        className="text-xs px-2 py-0.5 rounded shrink-0 bg-blue-700 hover:bg-blue-600 text-white transition-colors"
                      >
                        Manual Import
                      </button>
                    )}
                    <button
                      onClick={() => clearImport.mutate({ service: item.service, ids: item.groupIds })}
                      disabled={clearImport.isPending}
                      title="Remove from the Sonarr/Radarr/Lidarr queue and download client (use if the file already imported but is stuck)"
                      className="text-xs px-2 py-0.5 rounded shrink-0 bg-gray-800 hover:bg-red-800 text-gray-400 hover:text-white transition-colors disabled:opacity-50"
                    >
                      Clear
                    </button>
                  </div>

                  {/* Progress bar */}
                  <div className="relative h-1.5 rounded-full overflow-hidden bg-gray-800">
                    {item.state === 'importing' ? (
                      // Indeterminate shimmer — we don't have byte-level copy progress from Sonarr/Radarr
                      <div className="absolute inset-0 rounded-full bg-gradient-to-r from-violet-600 via-violet-400 to-violet-600 bg-[length:200%_100%] animate-shimmer" />
                    ) : (
                      <div className="h-full w-0 bg-gray-700 rounded-full" />
                    )}
                  </div>

                  {/* Bottom row: size · elapsed · avg rate */}
                  {item.state === 'importing' && (
                    <div className="flex items-center gap-3 text-xs text-gray-500 tabular-nums">
                      {item.size > 0 && <span>{formatBytes(item.size)}</span>}
                      {elapsedSec > 0 && (
                        <span className="text-violet-400/70">
                          {elapsedSec < 60
                            ? `${elapsedSec}s`
                            : elapsedSec < 3600
                            ? `${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s`
                            : `${Math.floor(elapsedSec / 3600)}h ${Math.floor((elapsedSec % 3600) / 60)}m`}
                        </span>
                      )}
                      {avgRate !== null && (
                        <span className="text-green-400/80">≈ {formatSpeed(avgRate)}</span>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Filters + errors */}
      <div className="flex items-center gap-3 mb-4 flex-wrap">
        {listClients.length > 1 && (
          <div className="flex rounded-lg border border-gray-700 overflow-hidden text-xs">
            {(['all', ...listClients.map((c) => c.key)] as const).map((f) => (
              <button
                key={f}
                onClick={() => setClientFilter(f)}
                className={`px-3 py-1.5 transition-colors ${
                  clientFilter === f ? 'bg-blue-600 text-white' : 'bg-gray-900 text-gray-400 hover:text-white'
                }`}
              >
                {f === 'all' ? 'All' : isQbit(f) ? clientMeta(f).short : clientMeta(f).label}
              </button>
            ))}
          </div>
        )}
        {categories.length > 1 && (
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="bg-gray-900 border border-gray-700 text-gray-400 text-xs rounded-lg px-2.5 py-1.5 focus:outline-none focus:border-blue-500"
          >
            {categories.map((c) => (
              <option key={c} value={c}>{c === 'all' ? 'All categories' : c}</option>
            ))}
          </select>
        )}
        {[...QBIT_CLIENTS, ...NZB_CLIENTS, SLSKD].map(({ key, label }) => data?.errors[key] && (
          <span key={key} className="text-xs text-red-400">{label}: {data.errors[key]}</span>
        ))}
      </div>

      {/* Table */}
      {isLoading ? (
        <div className="space-y-2">
          {[...Array(6)].map((_, i) => (
            <div key={i} className="bg-gray-900 border border-gray-800 rounded-lg h-14 animate-pulse" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-20 text-gray-600 text-sm">
          {tab === 'queue' ? 'No active downloads' : 'No completed downloads'}
        </div>
      ) : (
        <div className="bg-gray-900 border border-gray-800 rounded-lg overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-800 text-xs text-gray-500 uppercase tracking-wider">
                <th className="text-left px-4 py-2.5 font-medium">Name</th>
                <th className="text-left px-4 py-2.5 font-medium hidden md:table-cell">Category</th>
                <th className="text-left px-4 py-2.5 font-medium hidden lg:table-cell">Size</th>
                {tab === 'queue' && <th className="text-left px-4 py-2.5 font-medium">Progress</th>}
                {tab === 'queue' && <th className="text-left px-4 py-2.5 font-medium hidden sm:table-cell">Speed</th>}
                {tab === 'queue' && <th className="text-left px-4 py-2.5 font-medium hidden sm:table-cell">ETA</th>}
                <th className="text-left px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 w-28" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800/50">
              {filtered.map((item) => (
                <tr
                  key={`${item.client}-${item.id}`}
                  className="hover:bg-gray-800/30 transition-colors group"
                >
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <ClientBadge client={item.client} />
                      <span className="text-white truncate max-w-xs" title={item.name}>{item.name}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-gray-500 text-xs hidden md:table-cell">
                    {item.category || '—'}
                  </td>
                  <td className="px-4 py-3 text-gray-400 text-xs tabular-nums hidden lg:table-cell">
                    {item.size > 0 ? formatBytes(item.size) : '—'}
                  </td>
                  {tab === 'queue' && (
                    <td className="px-4 py-3 min-w-[130px]">
                      <div className="flex items-center gap-2">
                        <div className="flex-1 bg-gray-800 rounded-full h-1.5 min-w-[80px]">
                          <div
                            className="bg-blue-500 h-1.5 rounded-full transition-all"
                            style={{ width: `${Math.round(item.progress * 100)}%` }}
                          />
                        </div>
                        <span className="text-xs text-gray-500 tabular-nums w-8 text-right shrink-0">
                          {Math.round(item.progress * 100)}%
                        </span>
                      </div>
                    </td>
                  )}
                  {tab === 'queue' && (
                    <td className="px-4 py-3 text-xs tabular-nums hidden sm:table-cell">
                      {item.dlSpeed > 0 && <div className="text-green-400">↓ {formatSpeed(item.dlSpeed)}</div>}
                      {item.upSpeed > 0 && <div className="text-blue-400">↑ {formatSpeed(item.upSpeed)}</div>}
                      {item.dlSpeed === 0 && item.upSpeed === 0 && <span className="text-gray-600">—</span>}
                    </td>
                  )}
                  {tab === 'queue' && (
                    <td className="px-4 py-3 text-xs text-gray-400 tabular-nums hidden sm:table-cell">
                      {formatEta(item.eta)}
                    </td>
                  )}
                  <td className="px-4 py-3">
                    <span className={`text-xs capitalize ${statusColor(item.status)}`}>{item.status}</span>
                    {item.client === 'slskd' && (
                      <span className="block text-[11px] text-gray-500 truncate max-w-[12rem]" title={item.rawState}>{item.rawState}</span>
                    )}
                    {item.dead && (
                      <span
                        className="block text-[11px] text-gray-500"
                        title={item.dead === 'no-metadata' ? 'No peers found for over 6 hours' : 'No seeders for over 24 hours'}
                      >
                        {item.dead === 'no-metadata' ? 'No peers' : 'No seeders'}
                        {data?.replaceDeadTorrents ? ' · will be replaced' : ''}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {tab === 'queue' && (
                      <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity justify-end">
                        {item.client !== 'slskd' && (
                          <button
                            onClick={() => handleAction(item, isPaused(item) ? 'resume' : 'pause')}
                            disabled={qbitAction.isPending || nzbAction.isPending}
                            className="text-xs px-2 py-1 rounded bg-gray-700 hover:bg-gray-600 text-gray-300 transition-colors disabled:opacity-50"
                          >
                            {isPaused(item) ? 'Resume' : 'Pause'}
                          </button>
                        )}
                        <button
                          onClick={() => setDeleteTarget(item)}
                          className="text-xs px-2 py-1 rounded bg-gray-700 hover:bg-red-700 text-gray-300 transition-colors"
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Clear history confirm modal */}
      {confirmClearHistory && (
        <div
          className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
          onClick={() => setConfirmClearHistory(false)}
        >
          <div
            className="bg-gray-900 border border-gray-700 rounded-xl p-6 max-w-md w-full mx-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-white font-semibold mb-1">Clear NZBGet history?</h3>
            <p className="text-gray-400 text-sm mb-5">
              Removes every finished, failed and deleted item from NZBGet's history list.
              Files already in your library stay where they are. Torrents aren't affected.
            </p>
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setConfirmClearHistory(false)}
                className="text-sm px-4 py-2 rounded bg-gray-800 text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => { clearHistory.mutate(); setConfirmClearHistory(false) }}
                className="text-sm px-4 py-2 rounded bg-red-800 hover:bg-red-700 text-white transition-colors"
              >
                Clear history
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirm modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            className="bg-gray-900 border border-gray-700 rounded-xl p-6 max-w-md w-full mx-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-white font-semibold mb-1">Delete download?</h3>
            <p className="text-gray-400 text-sm mb-5 break-words">{deleteTarget.name}</p>
            <div className="flex gap-2 justify-end flex-wrap">
              <button
                onClick={() => setDeleteTarget(null)}
                className="text-sm px-4 py-2 rounded bg-gray-800 text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => { handleAction(deleteTarget, 'delete', false); setDeleteTarget(null) }}
                className="text-sm px-4 py-2 rounded bg-red-800 hover:bg-red-700 text-white transition-colors"
              >
                Remove
              </button>
              {deleteTarget.canDeleteFiles && (
                <button
                  onClick={() => { handleAction(deleteTarget, 'delete', true); setDeleteTarget(null) }}
                  className="text-sm px-4 py-2 rounded bg-red-950 hover:bg-red-900 text-red-300 border border-red-800 transition-colors"
                >
                  Delete + Files
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Manual import modal */}
      {manualImportItem && (
        <div
          className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4"
          onClick={() => setManualImportItem(null)}
        >
          <div
            className="bg-gray-900 border border-gray-700 rounded-xl p-6 max-w-2xl w-full shadow-2xl max-h-[85vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 mb-1">
              <div className="min-w-0">
                <h3 className="text-white font-semibold truncate">Manual Import</h3>
                <p className="text-gray-500 text-sm truncate">
                  {manualImportItem.mediaTitle || manualImportItem.title}
                </p>
              </div>
              <button
                onClick={() => setManualImportItem(null)}
                className="text-gray-500 hover:text-white transition-colors shrink-0"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto mt-4 -mx-2 px-2">
              {manualImportLoading ? (
                <div className="space-y-2">
                  {[...Array(2)].map((_, i) => <div key={i} className="h-16 bg-gray-800/50 rounded-lg animate-pulse" />)}
                </div>
              ) : manualImportError ? (
                <p className="text-red-400 text-sm py-6 text-center">
                  {(manualImportError as Error).message || 'Failed to load candidate files'}
                </p>
              ) : !manualImportFiles?.files.length ? (
                <p className="text-gray-500 text-sm py-6 text-center">
                  No candidate files found — the download may have already been cleared or moved.
                </p>
              ) : (
                <div className="space-y-2">
                  {manualImportFiles.files.map((f) => {
                    const matched = manualImportItem.service === 'radarr' ? !!f.movieId : !!(f.seriesId && f.episodeIds.length > 0)
                    const checked = selectedFiles.has(f.id)
                    return (
                      <label
                        key={f.id}
                        className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 cursor-pointer transition-colors ${
                          checked ? 'bg-gray-800/60 border-gray-700' : 'bg-gray-900 border-gray-800'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => setSelectedFiles((prev) => {
                            const next = new Set(prev)
                            next.has(f.id) ? next.delete(f.id) : next.add(f.id)
                            return next
                          })}
                          className="mt-1 rounded border-gray-600 bg-gray-800 text-blue-500 cursor-pointer shrink-0"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="text-sm text-white truncate" title={f.name}>{f.name}</p>
                          <div className="flex items-center gap-2 flex-wrap mt-1">
                            <span className="text-xs px-1.5 py-0.5 rounded bg-blue-900/40 text-blue-300">{f.qualityName}</span>
                            {f.releaseGroup && (
                              <span className="text-xs px-1.5 py-0.5 rounded bg-gray-800 text-gray-400">{f.releaseGroup}</span>
                            )}
                            {f.size > 0 && <span className="text-xs text-gray-600">{formatBytes(f.size)}</span>}
                            {manualImportItem.service === 'sonarr' && f.episodeLabels.length > 0 && (
                              <span className="text-xs px-1.5 py-0.5 rounded bg-purple-900/40 text-purple-300">
                                {f.episodeLabels.join(', ')}
                              </span>
                            )}
                            {!matched && (
                              <span className="text-xs px-1.5 py-0.5 rounded bg-red-900/50 text-red-300">
                                No {manualImportItem.service === 'radarr' ? 'movie' : 'episode'} match
                              </span>
                            )}
                          </div>
                          {f.rejections.length > 0 && (
                            <div className="mt-1 space-y-0.5">
                              {f.rejections.map((r, i) => (
                                <p key={i} className="text-xs text-amber-400">⚠ {r}</p>
                              ))}
                            </div>
                          )}
                        </div>
                      </label>
                    )
                  })}
                </div>
              )}
            </div>

            {submitManualImport.isError && (
              <p className="text-xs text-red-400 mt-3">
                {(submitManualImport.error as Error)?.message || 'Import failed'}
              </p>
            )}

            <div className="flex gap-2 justify-end flex-wrap mt-4 pt-4 border-t border-gray-800">
              <button
                onClick={() => setManualImportItem(null)}
                className="text-sm px-4 py-2 rounded bg-gray-800 text-gray-400 hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  const files = (manualImportFiles?.files ?? []).filter((f) => selectedFiles.has(f.id))
                  if (files.length > 0) submitManualImport.mutate({ service: manualImportItem.service, files })
                }}
                disabled={submitManualImport.isPending || selectedFiles.size === 0}
                className="text-sm px-4 py-2 rounded bg-blue-700 hover:bg-blue-600 text-white transition-colors disabled:opacity-50"
              >
                {submitManualImport.isPending ? 'Importing…' : `Import ${selectedFiles.size || ''} file${selectedFiles.size === 1 ? '' : 's'}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
