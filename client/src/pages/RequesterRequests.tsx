import { useState } from 'react'
import { useQuery, useMutation, useQueryClient, useIsMutating } from '@tanstack/react-query'
import { useConfig } from '../store/config'
import api from '../services/api'

// Music Requests (Plexamp Requester) and Audiobook Requests (Audiobook
// Requester): every request with where it's at, and the same fixes the apps'
// own admin pages offer. Calls go through /api/requesters/<app>/…, which
// forwards a fixed list of request actions with the app's dashboard key.

type App = 'music' | 'audiobooks'

interface Stage { key: string; label: string; percent?: number; eta?: string | null }

interface Req {
  id: number
  username: string
  status: 'pending' | 'approved' | 'processing' | 'available' | 'declined' | 'failed' | 'removed'
  message: string | null
  createdAt: string
  updatedAt: string
  decidedBy: string | null
  commentCount: number
  stage: Stage | null
  // music
  artistName?: string
  artistImage?: string | null
  mode?: 'all' | 'albums'
  albums?: { mbid: string; title: string; cover?: string | null }[]
  qualityName?: string | null
  progress?: number
  issue?: { summary: string; album: string | null } | null
  // audiobooks
  title?: string
  authors?: string[]
  series?: string | null
  seriesNumber?: string | null
  cover?: string | null
  instance?: string
  note?: string | null
}

interface QueueIssue {
  id: number
  title: string
  artistName: string | null
  albumTitle: string | null
  cover: string | null
  quality: string | null
  downloadClient: string | null
  indexer: string | null
  size: number | null
  added: string | null
  state: string
  severity: 'warning' | 'error'
  summary: string
  canForceImport: boolean
  errorMessage: string | null
  headlines: string[]
  groups: { text: string; files: string[] }[]
  requests?: { id: number; username: string }[]
}

interface IssuesResponse { queue: QueueIssue[]; health: { type: string; source: string; message: string }[]; error: string | null }

interface ForceImportPlan {
  ok: boolean
  release: { title: string; disambiguation: string; format: string; trackCount: number } | null
  files: { name: string; disc: number; track: number; title: string; fits: boolean }[]
  unmatched: string[]
}

const CONFIG: Record<App, { service: 'plexampRequester' | 'audiobookRequester'; title: string; appName: string }> = {
  music: { service: 'plexampRequester', title: 'Music Requests', appName: 'Plexamp Requester' },
  audiobooks: { service: 'audiobookRequester', title: 'Audiobook Requests', appName: 'Audiobook Requester' },
}

type Tab = 'attention' | 'pending' | 'active' | 'available' | 'declined' | 'all' | 'downloads'

const STATUS: Record<Req['status'], { label: string; cls: string }> = {
  pending: { label: 'Pending', cls: 'bg-yellow-900/50 text-yellow-300' },
  approved: { label: 'Approved', cls: 'bg-blue-900/50 text-blue-300' },
  processing: { label: 'In progress', cls: 'bg-blue-900/50 text-blue-300' },
  available: { label: 'Available', cls: 'bg-green-900/50 text-green-300' },
  declined: { label: 'Declined', cls: 'bg-gray-800 text-gray-400' },
  failed: { label: 'Failed', cls: 'bg-red-900/50 text-red-300' },
  removed: { label: 'Removed', cls: 'bg-gray-800 text-gray-500' },
}

const STAGE_CLS: Record<string, string> = {
  stuck: 'text-red-400',
  missing: 'text-orange-400',
  searching: 'text-yellow-400',
  downloading: 'text-blue-400',
  importing: 'text-teal-400',
}

// The requesters store SQLite UTC times without a zone ("2026-12-02 05:45:10").
const asDate = (s: string) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z')

function timeAgo(s: string) {
  const m = Math.max(0, Math.floor((Date.now() - asDate(s).getTime()) / 60000))
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

const size = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`)

const errorText = (e: unknown) =>
  (e as { response?: { data?: { error?: string } } })?.response?.data?.error || (e as Error)?.message || 'Something went wrong'

const needsAttention = (r: Req) =>
  r.status === 'failed' || r.status === 'pending' || r.stage?.key === 'stuck' || r.stage?.key === 'missing'

function titleOf(app: App, r: Req) {
  if (app === 'music') {
    const what = r.mode === 'all' ? 'Entire discography'
      : r.albums?.length === 1 ? r.albums[0].title : `${r.albums?.length ?? 0} albums`
    return { main: r.artistName ?? 'Unknown', sub: what }
  }
  const series = r.series ? ` · ${r.series}${r.seriesNumber ? ` #${r.seriesNumber}` : ''}` : ''
  return { main: r.title ?? 'Unknown', sub: (r.authors?.join(', ') || 'Unknown author') + series }
}

const coverOf = (app: App, r: Req) => (app === 'music' ? r.albums?.[0]?.cover || r.artistImage : r.cover) || null

export default function RequesterRequests({ app }: { app: App }) {
  const cfg = CONFIG[app]
  const { enabledServices } = useConfig()
  const enabled = enabledServices.includes(cfg.service)
  const qc = useQueryClient()
  const [tab, setTab] = useState<Tab>('attention')
  const [selected, setSelected] = useState<number | null>(null)
  const [search, setSearch] = useState('')

  const base = `/requesters/${app}`
  const requests = useQuery<Req[]>({
    queryKey: ['requester', app, 'requests'],
    queryFn: async () => (await api.get(`${base}/requests`)).data,
    enabled,
    refetchInterval: 30_000,
  })
  const issues = useQuery<IssuesResponse>({
    queryKey: ['requester', app, 'issues'],
    queryFn: async () => (await api.get(`${base}/issues`)).data,
    enabled: enabled && app === 'music',
    refetchInterval: 60_000,
  })

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['requester', app] })
    qc.invalidateQueries({ queryKey: ['dashboard'] })
  }

  if (!enabled) {
    return (
      <div className="p-6">
        <h1 className="text-2xl font-bold text-white mb-4">{cfg.title}</h1>
        <p className="text-sm text-gray-400">Turn on {cfg.appName} in Settings and paste its dashboard API key to manage requests here.</p>
      </div>
    )
  }

  const all = requests.data ?? []
  const q = search.trim().toLowerCase()
  const matches = (r: Req) => {
    if (!q) return true
    const t = titleOf(app, r)
    return `${t.main} ${t.sub} ${r.username} ${r.albums?.map((a) => a.title).join(' ') ?? ''}`.toLowerCase().includes(q)
  }
  const byTab: Record<Exclude<Tab, 'downloads'>, (r: Req) => boolean> = {
    attention: needsAttention,
    pending: (r) => r.status === 'pending',
    active: (r) => r.status === 'approved' || r.status === 'processing',
    available: (r) => r.status === 'available',
    declined: (r) => r.status === 'declined' || r.status === 'removed',
    all: () => true,
  }
  const count = (t: Exclude<Tab, 'downloads'>) => all.filter(byTab[t]).length
  const rows = tab === 'downloads' ? [] : all.filter(byTab[tab]).filter(matches)
    .sort((a, b) => tab === 'attention' ? rank(a) - rank(b) || a.createdAt.localeCompare(b.createdAt) : 0)
  const current = all.find((r) => r.id === selected) ?? null
  const stuckDownloads = issues.data?.queue.length ?? 0

  const tabs: { key: Tab; label: string; n?: number; hot?: boolean }[] = [
    { key: 'attention', label: 'Needs attention', n: count('attention'), hot: true },
    { key: 'pending', label: 'Pending', n: count('pending') },
    { key: 'active', label: 'In progress', n: count('active') },
    { key: 'available', label: 'Available', n: count('available') },
    { key: 'declined', label: app === 'audiobooks' ? 'Declined / removed' : 'Declined', n: count('declined') },
    { key: 'all', label: 'All', n: all.length },
    ...(app === 'music' ? [{ key: 'downloads' as Tab, label: 'Stuck downloads', n: stuckDownloads, hot: true }] : []),
  ]

  return (
    <div className={`p-4 sm:p-6 transition-all duration-200 ${current ? 'sm:pr-[436px]' : ''}`}>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <h1 className="text-2xl font-bold text-white">{cfg.title}</h1>
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={app === 'music' ? 'Artist, album or user' : 'Title, author or user'}
            className="text-sm bg-gray-900 border border-gray-700 rounded px-3 py-1.5 text-white placeholder-gray-600 w-48 sm:w-64"
          />
          {app === 'music' && <SearchAllAgain base={base} count={all.filter((r) => r.status === 'processing').length} onChanged={refresh} />}
          <button onClick={refresh} className="text-xs px-3 py-1.5 rounded bg-gray-800 text-gray-300 hover:text-white border border-gray-700">Refresh</button>
        </div>
      </div>

      <div className="flex items-center gap-1 mb-5 border-b border-gray-800 overflow-x-auto">
        {tabs.map(({ key, label, n, hot }) => (
          <button
            key={key}
            onClick={() => { setTab(key); setSelected(null) }}
            className={`px-3 sm:px-4 py-2 text-sm font-medium whitespace-nowrap -mb-px border-b-2 transition-colors ${
              tab === key ? 'border-blue-500 text-white' : 'border-transparent text-gray-500 hover:text-gray-300'
            }`}
          >
            {label}
            {!!n && (
              <span className={`ml-1.5 text-xs px-1.5 py-0.5 rounded-full ${hot ? 'bg-amber-700 text-amber-100' : 'bg-gray-700 text-gray-300'}`}>{n}</span>
            )}
          </button>
        ))}
      </div>

      {requests.error && <ErrorNote text={errorText(requests.error)} />}

      {tab === 'downloads' ? (
        <StuckDownloads base={base} data={issues.data} loading={issues.isLoading} error={issues.error} onChanged={refresh} />
      ) : requests.isLoading ? (
        <p className="text-sm text-gray-500">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-500 py-10 text-center">
          {tab === 'attention' ? 'Nothing needs attention.' : 'No requests here.'}
        </p>
      ) : (
        <div className="bg-gray-900 border border-gray-800 rounded-lg overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-800 text-xs text-gray-500 uppercase tracking-wider">
                <th className="text-left px-4 py-2.5 font-medium">Request</th>
                <th className="text-left px-4 py-2.5 font-medium hidden sm:table-cell">Where it's at</th>
                <th className="text-left px-4 py-2.5 font-medium hidden md:table-cell">Requested by</th>
                <th className="text-left px-4 py-2.5 font-medium hidden sm:table-cell">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800/50">
              {rows.map((r) => {
                const t = titleOf(app, r)
                const img = coverOf(app, r)
                return (
                  <tr
                    key={r.id}
                    onClick={() => setSelected(r.id)}
                    className={`cursor-pointer transition-colors ${selected === r.id ? 'bg-blue-900/20' : 'hover:bg-gray-800/40'}`}
                  >
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-3 min-w-0">
                        {img ? <img src={img} alt="" loading="lazy" className="w-9 h-9 rounded object-cover shrink-0 bg-gray-800" />
                          : <div className="w-9 h-9 rounded bg-gray-800 shrink-0" />}
                        <div className="min-w-0">
                          <p className="text-white truncate">{t.main}</p>
                          <p className="text-xs text-gray-500 truncate">{t.sub}</p>
                          <div className="sm:hidden mt-1"><Where r={r} /></div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-2.5 hidden sm:table-cell"><Where r={r} /></td>
                    <td className="px-4 py-2.5 text-xs text-gray-400 hidden md:table-cell">{r.username}</td>
                    <td className="px-4 py-2.5 text-xs text-gray-500 hidden sm:table-cell whitespace-nowrap">{timeAgo(r.createdAt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {current && <DetailPanel app={app} base={base} r={current} onClose={() => setSelected(null)} onChanged={refresh} />}
    </div>
  )
}

// "Search again" for every request in progress, one at a time so Lidarr isn't
// flooded. The requester skips albums that are complete or already downloading.
function SearchAllAgain({ base, count, onChanged }: { base: string; count: number; onChanged: () => void }) {
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const key = ['requester', 'music', 'search-all']
  // Keeps the button off if you leave the page mid-run and come back.
  const running = useIsMutating({ mutationKey: key }) > 0
  const run = useMutation({
    mutationKey: key,
    mutationFn: async () => {
      // Asked for separately: the full list stops at the newest 200 requests.
      const active = (await api.get<Req[]>(`${base}/requests`, { params: { filter: 'active' } })).data
        .filter((r) => r.status === 'processing')
      let albums = 0
      const failed: string[] = []
      for (const [i, r] of active.entries()) {
        setProgress({ done: i, total: active.length })
        try {
          albums += (await api.post<{ searched: number }>(`${base}/requests/${r.id}/search`, {})).data.searched
        } catch (e) {
          failed.push(`${r.artistName ?? 'Unknown'} (${errorText(e)})`)
        }
      }
      return { albums, requests: active.length, failed }
    },
    onSettled: () => { setProgress(null); onChanged() },
  })
  const d = run.data

  return (
    <>
      <button
        disabled={running || !count}
        onClick={() => run.mutate()}
        title="Search again for every request in progress. Albums already in the library or downloading are skipped."
        className="text-xs px-3 py-1.5 rounded bg-blue-700 hover:bg-blue-600 text-white transition-colors disabled:opacity-50"
      >
        {running ? (progress ? `Searching ${progress.done + 1} of ${progress.total}…` : 'Searching…') : `Search all again${count ? ` (${count})` : ''}`}
      </button>
      {!running && (run.error || d) && (
        <p className={`order-last w-0 min-w-full text-xs sm:text-right ${run.error || d?.failed.length ? 'text-red-400' : 'text-green-400'}`}>
          {run.error ? errorText(run.error) : d && (
            <>
              {d.albums ? `Searching for ${d.albums} album${d.albums === 1 ? '' : 's'} across ${d.requests} request${d.requests === 1 ? '' : 's'}.` : 'No missing albums to search for.'}
              {d.failed.length > 0 && ` Couldn't search: ${d.failed.join(', ')}`}
            </>
          )}
        </p>
      )}
    </>
  )
}

const rank = (r: Req) => (r.status === 'failed' ? 0 : r.stage?.key === 'stuck' ? 1 : r.status === 'pending' ? 2 : 3)

function Where({ r }: { r: Req }) {
  const s = STATUS[r.status]
  return (
    <div className="flex flex-col gap-0.5 min-w-0">
      <div className="flex items-center gap-2 flex-wrap">
        <span className={`text-[11px] px-1.5 py-0.5 rounded font-medium ${s.cls}`}>{s.label}</span>
        {r.stage && (
          <span className={`text-xs ${STAGE_CLS[r.stage.key] ?? 'text-gray-400'}`}>
            {r.stage.label}{r.stage.percent != null && r.stage.key === 'downloading' ? ` · ${r.stage.percent}%` : ''}
          </span>
        )}
      </div>
      {(r.issue?.summary || (r.status === 'failed' && r.message)) && (
        <span className="text-xs text-red-300/90 sm:truncate max-w-[28rem]">
          {r.issue ? `${r.issue.album ? `${r.issue.album}: ` : ''}${r.issue.summary}` : r.message}
        </span>
      )}
    </div>
  )
}

function ErrorNote({ text }: { text: string }) {
  return <div className="mb-4 rounded border border-red-800/60 bg-red-900/20 px-4 py-2.5 text-sm text-red-300">{text}</div>
}

function DetailPanel({ app, base, r, onClose, onChanged }: { app: App; base: string; r: Req; onClose: () => void; onChanged: () => void }) {
  const [declining, setDeclining] = useState(false)
  const [reason, setReason] = useState('')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [comment, setComment] = useState('')
  const [done, setDone] = useState<string | null>(null)
  const t = titleOf(app, r)
  const img = coverOf(app, r)

  const act = useMutation({
    mutationFn: async ({ path, method = 'post', body }: { path: string; method?: 'post' | 'delete'; body?: unknown; msg: string }) =>
      method === 'delete' ? (await api.delete(`${base}${path}`)).data : (await api.post(`${base}${path}`, body ?? {})).data,
    onSuccess: (_d, v) => {
      setDone(v.msg); setDeclining(false); setConfirmDelete(false); onChanged()
      if (v.method === 'delete') onClose()
    },
  })
  const comments = useQuery<{ id: number; body: string; username: string; createdAt: string }[]>({
    queryKey: ['requester', app, 'comments', r.id],
    queryFn: async () => (await api.get(`${base}/requests/${r.id}/comments`)).data,
  })
  const addComment = useMutation({
    mutationFn: async () => (await api.post(`${base}/requests/${r.id}/comments`, { body: comment })).data,
    onSuccess: () => { setComment(''); comments.refetch(); onChanged() },
  })

  const btn = 'text-xs px-3 py-1.5 rounded transition-colors disabled:opacity-50'
  const busy = act.isPending

  return (
    <div className="fixed right-0 top-0 h-screen w-full sm:w-[420px] bg-gray-900 border-l border-gray-800 flex flex-col z-40 shadow-2xl">
      <div className="flex items-center justify-between px-5 py-4 border-b border-gray-800 shrink-0">
        <span className="text-sm font-semibold text-white truncate">{t.main}</span>
        <button onClick={onClose} className="text-gray-500 hover:text-white ml-2">✕</button>
      </div>

      <div className="overflow-y-auto flex-1 px-5 py-4 space-y-5">
        <div className="flex gap-4">
          {img && <img src={img} alt="" className="w-24 h-24 rounded object-cover bg-gray-800 shrink-0" />}
          <div className="min-w-0 space-y-1">
            <p className="text-white font-medium">{t.main}</p>
            <p className="text-xs text-gray-400">{t.sub}</p>
            <Where r={r} />
          </div>
        </div>

        <dl className="space-y-1.5 text-xs">
          <Row k="Requested by" v={r.username} />
          <Row k="Requested" v={`${timeAgo(r.createdAt)} (${asDate(r.createdAt).toLocaleString()})`} />
          {r.decidedBy && <Row k="Decided by" v={r.decidedBy} />}
          {app === 'music' && r.qualityName && <Row k="Quality" v={r.qualityName} />}
          {app === 'music' && r.status === 'processing' && r.progress != null && <Row k="Albums in" v={`${r.progress}%`} />}
          {app === 'audiobooks' && r.instance && <Row k="Listenarr" v={r.instance === 'fallback' ? 'Fallback (public indexers)' : 'Main (MAM)'} />}
          <Row k="Last change" v={timeAgo(r.updatedAt)} />
        </dl>

        {(r.message || r.note) && (
          <div className="rounded border border-gray-800 bg-gray-950/50 px-3 py-2 text-xs text-gray-300 space-y-1">
            {r.message && <p>{r.message}</p>}
            {r.note && <p className="text-gray-400">{r.note}</p>}
          </div>
        )}

        {app === 'music' && r.mode === 'albums' && !!r.albums?.length && (
          <div>
            <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Albums</p>
            <ul className="space-y-1">
              {r.albums.map((a) => <li key={a.mbid} className="text-xs text-gray-300 truncate">{a.title}</li>)}
            </ul>
          </div>
        )}

        <div>
          <p className="text-xs font-semibold text-gray-400 uppercase tracking-wide mb-2">Comments</p>
          {comments.data?.length ? (
            <ul className="space-y-2 mb-2">
              {comments.data.map((c) => (
                <li key={c.id} className="text-xs">
                  <span className="text-gray-300 font-medium">{c.username}</span>
                  <span className="text-gray-600"> · {timeAgo(c.createdAt)}</span>
                  <p className="text-gray-400 whitespace-pre-wrap">{c.body}</p>
                </li>
              ))}
            </ul>
          ) : <p className="text-xs text-gray-600 mb-2">None yet.</p>}
          <div className="flex gap-2">
            <input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Add a comment (the requester sees it)"
              className="flex-1 text-xs bg-gray-950 border border-gray-700 rounded px-2 py-1.5 text-white placeholder-gray-600" />
            <button disabled={!comment.trim() || addComment.isPending} onClick={() => addComment.mutate()} className={`${btn} bg-gray-800 text-gray-300 hover:text-white border border-gray-700`}>Post</button>
          </div>
        </div>
      </div>

      <div className="px-5 py-4 border-t border-gray-800 shrink-0 space-y-2">
        {done && <p className="text-xs text-green-400">{done}</p>}
        {act.error && <p className="text-xs text-red-400">{errorText(act.error)}</p>}
        {declining ? (
          <div className="space-y-2">
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional, the requester sees it)"
              className="w-full text-xs bg-gray-950 border border-gray-700 rounded px-2 py-1.5 text-white placeholder-gray-600" />
            <div className="flex gap-2">
              <button onClick={() => setDeclining(false)} className={`${btn} flex-1 bg-gray-800 text-gray-400`}>Cancel</button>
              <button disabled={busy} onClick={() => act.mutate({ path: `/requests/${r.id}/decline`, body: { reason }, msg: 'Declined.' })} className={`${btn} flex-1 bg-red-800 hover:bg-red-700 text-white`}>Decline</button>
            </div>
          </div>
        ) : confirmDelete ? (
          <div className="space-y-2">
            <p className="text-xs text-gray-400">Delete this request? Only the request record goes; anything already downloaded stays.</p>
            <div className="flex gap-2">
              <button onClick={() => setConfirmDelete(false)} className={`${btn} flex-1 bg-gray-800 text-gray-400`}>Cancel</button>
              <button disabled={busy} onClick={() => act.mutate({ path: `/requests/${r.id}`, method: 'delete', msg: 'Deleted.' })} className={`${btn} flex-1 bg-red-800 hover:bg-red-700 text-white`}>Delete</button>
            </div>
          </div>
        ) : (
          <div className="flex gap-2 flex-wrap">
            {r.status === 'pending' && (
              <>
                <button disabled={busy} onClick={() => act.mutate({ path: `/requests/${r.id}/approve`, msg: 'Approved; it\'s on its way.' })} className={`${btn} flex-1 bg-green-700 hover:bg-green-600 text-white`}>Approve</button>
                <button disabled={busy} onClick={() => setDeclining(true)} className={`${btn} flex-1 bg-gray-700 hover:bg-red-700 text-white`}>Decline</button>
              </>
            )}
            {r.status === 'failed' && (
              <button disabled={busy} onClick={() => act.mutate({ path: `/requests/${r.id}/retry`, msg: 'Sent again.' })} className={`${btn} flex-1 bg-blue-700 hover:bg-blue-600 text-white`}>Retry</button>
            )}
            {r.status === 'processing' && (
              <button disabled={busy} onClick={() => act.mutate({ path: `/requests/${r.id}/search`, msg: 'Searching again.' })} className={`${btn} flex-1 bg-blue-700 hover:bg-blue-600 text-white`}>Search again</button>
            )}
            <button disabled={busy} onClick={() => setConfirmDelete(true)} className={`${btn} bg-gray-800 text-gray-400 hover:text-red-400 border border-gray-700`}>Delete</button>
          </div>
        )}
        <p className="text-[11px] text-gray-600">Actions show in {CONFIG[app].appName}'s activity log as MediaOps.</p>
      </div>
    </div>
  )
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-gray-500">{k}</dt>
      <dd className="text-gray-300 text-right">{v}</dd>
    </div>
  )
}

// ── Stuck downloads (music only): Lidarr queue items that need a hand ─────────

function StuckDownloads({ base, data, loading, error, onChanged }: {
  base: string; data?: IssuesResponse; loading: boolean; error: unknown; onChanged: () => void
}) {
  if (loading) return <p className="text-sm text-gray-500">Asking Lidarr…</p>
  if (error) return <ErrorNote text={errorText(error)} />
  if (!data) return null
  return (
    <div className="space-y-3">
      {data.error && <ErrorNote text={data.error} />}
      {data.health.map((h, i) => (
        <div key={i} className={`rounded border px-4 py-2 text-xs ${h.type === 'error' ? 'border-red-800/60 bg-red-900/20 text-red-300' : 'border-amber-800/60 bg-amber-900/20 text-amber-300'}`}>
          Lidarr: {h.message}
        </div>
      ))}
      {data.queue.length === 0 ? (
        <p className="text-sm text-gray-500 py-10 text-center">No stuck downloads.</p>
      ) : data.queue.map((q) => <StuckItem key={q.id} base={base} q={q} onChanged={onChanged} />)}
    </div>
  )
}

function StuckItem({ base, q, onChanged }: { base: string; q: QueueIssue; onChanged: () => void }) {
  const [blocklist, setBlocklist] = useState(true)
  const [showFiles, setShowFiles] = useState(false)
  const [importing, setImporting] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [result, setResult] = useState<string | null>(null)
  const remove = useMutation({
    mutationFn: async (search: boolean) => (await api.post(`${base}/issues/queue/${q.id}/remove`, { blocklist, search })).data,
    onSuccess: (_d, search) => { setResult(search ? 'Removed; Lidarr is searching for another release.' : 'Removed.'); onChanged() },
  })
  const files = q.groups.reduce((n, g) => n + g.files.length, 0)
  const btn = 'text-xs px-3 py-1.5 rounded transition-colors disabled:opacity-50'

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg p-4">
      <div className="flex gap-3">
        {q.cover ? <img src={q.cover} alt="" className="w-14 h-14 rounded object-cover bg-gray-800 shrink-0" /> : <div className="w-14 h-14 rounded bg-gray-800 shrink-0" />}
        <div className="min-w-0 flex-1">
          <p className="text-white font-medium">{q.artistName} — {q.albumTitle}</p>
          <p className="text-[11px] text-gray-500 font-mono break-all">{q.title}</p>
          <p className="text-[11px] text-gray-500 mt-1">
            {[q.quality, q.downloadClient, q.indexer, q.size ? size(q.size) : null, q.added ? `grabbed ${timeAgo(q.added)}` : null].filter(Boolean).join(' · ')}
            {q.requests?.length ? ` · requested by ${q.requests.map((r) => r.username).join(', ')}` : ''}
          </p>
          <div className={`mt-2 rounded border px-3 py-2 text-xs ${q.severity === 'error' ? 'border-red-800/60 bg-red-900/20 text-red-300' : 'border-amber-800/60 bg-amber-900/20 text-amber-300'}`}>
            <p className="font-semibold">{q.summary}</p>
            {q.headlines.map((h) => <p key={h} className="opacity-90">{h}</p>)}
            {q.errorMessage && <p className="opacity-90">{q.errorMessage}</p>}
            {q.groups.map((g) => <p key={g.text} className="opacity-90">{g.text} ({g.files.length} file{g.files.length === 1 ? '' : 's'})</p>)}
            {files > 0 && (
              <button onClick={() => setShowFiles((s) => !s)} className="mt-1 underline opacity-80 hover:opacity-100">{showFiles ? 'Hide files' : `Show ${files} files`}</button>
            )}
            {showFiles && (
              <ul className="mt-1 max-h-48 overflow-y-auto font-mono text-[11px] opacity-80">
                {q.groups.flatMap((g) => g.files.map((f) => <li key={g.text + f} className="break-all">{f}</li>))}
              </ul>
            )}
          </div>
        </div>
      </div>
      {result ? <p className="mt-3 text-xs text-green-400">{result}</p> : (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-gray-800 pt-3">
          {q.canForceImport && (
            <button disabled={remove.isPending} onClick={() => setImporting(true)} className={`${btn} bg-green-700 hover:bg-green-600 text-white`}>Force import…</button>
          )}
          <button disabled={remove.isPending} onClick={() => remove.mutate(true)} className={`${btn} bg-blue-700 hover:bg-blue-600 text-white`}>Remove &amp; search again</button>
          {confirmRemove ? (
            <>
              <span className="text-xs text-gray-400">Remove without searching?</span>
              <button disabled={remove.isPending} onClick={() => remove.mutate(false)} className={`${btn} bg-red-800 hover:bg-red-700 text-white`}>Remove</button>
              <button onClick={() => setConfirmRemove(false)} className={`${btn} bg-gray-800 text-gray-400`}>Cancel</button>
            </>
          ) : (
            <button disabled={remove.isPending} onClick={() => setConfirmRemove(true)} className={`${btn} bg-gray-800 text-gray-400 hover:text-white border border-gray-700`}>Remove only</button>
          )}
          <label className="ml-auto flex items-center gap-2 text-xs text-gray-400" title="Stops Lidarr grabbing this exact release again">
            <input type="checkbox" checked={blocklist} onChange={(e) => setBlocklist(e.target.checked)} className="rounded border-gray-600 bg-gray-800" />
            Blocklist this release
          </label>
          {remove.error && <p className="w-full text-xs text-red-400">{errorText(remove.error)}</p>}
          <p className="w-full text-[11px] text-gray-600">Removing also deletes the download from {q.downloadClient || 'the download client'}.</p>
        </div>
      )}
      {importing && (
        <ForceImport base={base} q={q} onClose={() => setImporting(false)}
          onDone={(n) => { setImporting(false); setResult(`Importing ${n} tracks into the library. This can take a minute.`); onChanged() }} />
      )}
    </div>
  )
}

function ForceImport({ base, q, onClose, onDone }: { base: string; q: QueueIssue; onClose: () => void; onDone: (n: number) => void }) {
  const plan = useQuery<ForceImportPlan>({
    queryKey: ['requester', 'force-import', q.id],
    queryFn: async () => (await api.get(`${base}/issues/queue/${q.id}/import`)).data,
    staleTime: 0, gcTime: 0, retry: false,
  })
  const run = useMutation({
    mutationFn: async () => (await api.post(`${base}/issues/queue/${q.id}/import`, {})).data as ForceImportPlan,
    onSuccess: (p) => onDone(p.files.length),
  })
  const p = plan.data
  const discs = new Set(p?.files.map((f) => f.disc)).size
  const misfits = p?.files.filter((f) => !f.fits).length ?? 0

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="w-full max-w-2xl max-h-[85vh] flex flex-col bg-gray-900 border border-gray-700 rounded-lg" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-3 border-b border-gray-800">
          <p className="text-sm font-semibold text-white">Force import</p>
          <p className="text-xs text-gray-500">{q.artistName} — {q.albumTitle}</p>
        </div>
        <div className="overflow-y-auto px-5 py-3 text-sm">
          {plan.isLoading ? <p className="text-gray-400 py-6 text-center">Asking Lidarr what's in the download…</p>
            : plan.error ? <ErrorNote text={errorText(plan.error)} />
            : p && (
              <>
                <p className={`mb-3 text-xs ${p.ok && !misfits ? 'text-gray-300' : 'text-amber-300'}`}>
                  {!p.ok ? `${p.unmatched.length} file(s) couldn't be matched to a track, so this one needs Lidarr's own manual import screen.`
                    : misfits ? `Every file fits a track number, but ${misfits} file name(s) don't match the song they'd be filed as (marked ⚠). This may be a different release; check before importing.`
                    : 'Every file matched a track by its number and song title.'}
                </p>
                {p.release && (
                  <p className="mb-2 text-xs text-gray-500">Edition: {p.release.title}{p.release.disambiguation ? ` (${p.release.disambiguation})` : ''} · {p.release.format || 'unknown format'} · {p.release.trackCount} tracks</p>
                )}
                <table className="w-full text-xs">
                  <tbody className="divide-y divide-gray-800">
                    {p.files.map((f) => (
                      <tr key={f.name} className={f.fits ? 'text-gray-300' : 'text-amber-300'}>
                        <td className="py-1 pr-2 text-gray-500 tabular-nums">{discs > 1 ? `${f.disc}.${f.track}` : f.track}</td>
                        <td className="py-1 pr-2">{f.fits ? '' : '⚠ '}{f.title}</td>
                        <td className="py-1 font-mono text-[11px] text-gray-500 break-all">{f.name}</td>
                      </tr>
                    ))}
                    {p.unmatched.map((n) => (
                      <tr key={n} className="text-amber-300"><td className="py-1 pr-2">?</td><td className="py-1 pr-2">No match</td><td className="py-1 font-mono text-[11px] break-all">{n}</td></tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
        </div>
        <div className="px-5 py-3 border-t border-gray-800 flex items-center gap-2">
          {run.error && <span className="mr-auto text-xs text-red-400">{errorText(run.error)}</span>}
          <button onClick={onClose} className="ml-auto text-xs px-3 py-1.5 rounded bg-gray-800 text-gray-300">Cancel</button>
          <button disabled={!p?.ok || run.isPending} onClick={() => run.mutate()} className="text-xs px-3 py-1.5 rounded bg-green-700 hover:bg-green-600 text-white disabled:opacity-50">
            {run.isPending ? 'Importing…' : `Import${p?.ok ? ` ${p.files.length} tracks` : ''}`}
          </button>
        </div>
      </div>
    </div>
  )
}
