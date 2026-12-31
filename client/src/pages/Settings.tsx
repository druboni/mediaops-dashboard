import { useState, useEffect, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useConfig } from '../store/config'
import { useTheme, THEMES } from '../store/theme'
import api from '../services/api'
import type { Config, ServiceName, ServiceConfig, QuickLink, NotificationsConfig, ArrInstanceType, ArrInstance, MonitoredServer } from '../types'

interface ServiceMeta {
  label: string
  category: string
  placeholder: string
  keyLabel: string
  splitCreds?: boolean
  // API key plus a username/password, stored as "apikey:username:password" (Mylar/PanelDrop)
  keyAndCreds?: boolean
}

const SERVICE_META: Record<ServiceName, ServiceMeta> = {
  plex:        { label: 'Plex',         category: 'Media Server',     placeholder: 'http://192.168.1.x:32400', keyLabel: 'Token' },
  sonarr:      { label: 'Sonarr',       category: 'Media Management', placeholder: 'http://192.168.1.x:8989',  keyLabel: 'API Key' },
  radarr:      { label: 'Radarr',       category: 'Media Management', placeholder: 'http://192.168.1.x:7878',  keyLabel: 'API Key' },
  lidarr:      { label: 'Lidarr',       category: 'Media Management', placeholder: 'http://192.168.1.x:8686',  keyLabel: 'API Key' },
  bazarr:      { label: 'Bazarr',       category: 'Media Management', placeholder: 'http://192.168.1.x:6767',  keyLabel: 'API Key' },
  overseerr:   { label: 'Marquee',      category: 'Requests',         placeholder: 'http://192.168.1.x:5067',  keyLabel: 'API Key' },
  prowlarr:    { label: 'Prowlarr',     category: 'Indexers',         placeholder: 'http://192.168.1.x:9696',  keyLabel: 'API Key' },
  jackett:     { label: 'Jackett',      category: 'Indexers',         placeholder: 'http://192.168.1.x:9117',  keyLabel: 'API Key' },
  qbittorrent: { label: 'qBittorrent',  category: 'Download Clients', placeholder: 'http://192.168.1.x:8080',  keyLabel: 'Username', splitCreds: true },
  nzbget:      { label: 'NZBGet',       category: 'Download Clients', placeholder: 'http://192.168.1.x:6789',  keyLabel: 'Username', splitCreds: true },
  nzbgetMusic: { label: 'NZBGet (Music)', category: 'Download Clients', placeholder: 'http://192.168.1.x:6790', keyLabel: 'Username', splitCreds: true },
  qbittorrentMam: { label: 'qBittorrent (MAM)', category: 'Download Clients', placeholder: 'http://192.168.1.x:8081', keyLabel: 'Username', splitCreds: true },
  listenarr:   { label: 'Listenarr',    category: 'Audiobooks',       placeholder: 'http://192.168.1.x:8686',  keyLabel: 'API Key' },
  listenarrMam: { label: 'Listenarr (MAM)', category: 'Audiobooks',   placeholder: 'http://192.168.1.x:8688',  keyLabel: 'API Key' },
  audiobookshelf: { label: 'Audiobookshelf', category: 'Audiobooks',  placeholder: 'http://192.168.1.x:13378', keyLabel: 'API Key (optional)' },
  audiobookRequester: { label: 'Audiobook Requester', category: 'Audiobooks', placeholder: 'http://192.168.1.x:5066', keyLabel: 'Dashboard API Key (lets MediaOps manage requests)' },
  audiobookshelfDemo: { label: 'Audiobookshelf (Demo)', category: 'Audiobooks', placeholder: 'https://demo.example.com', keyLabel: 'API Key (not needed)' },
  homeshelfWeb: { label: 'Homeshelf Web', category: 'Audiobooks', placeholder: 'http://192.168.1.x:5067', keyLabel: 'API Key (not needed)' },
  plexampRequester: { label: 'Plexamp Requester', category: 'Requests', placeholder: 'http://192.168.1.x:5065', keyLabel: 'Dashboard API Key (lets MediaOps manage requests)' },
  slskd:       { label: 'slskd (Soulseek)', category: 'Download Clients', placeholder: 'http://192.168.1.x:5030', keyLabel: 'API Key' },
  soularr:     { label: 'Soularr',      category: 'Download Clients', placeholder: 'http://192.168.1.x:8265',  keyLabel: 'API Key (not needed)' },
  mylar:       { label: 'Mylar (PanelDrop)', category: 'Comics',   placeholder: 'http://192.168.1.x:8090',  keyLabel: 'Mylar API Key', keyAndCreds: true },
  komga:       { label: 'Komga',        category: 'Comics',           placeholder: 'http://192.168.1.x:25600', keyLabel: 'API Key (optional: counts, recent books, trash)' },
  wizarr:      { label: 'Wizarr',       category: 'Utilities',        placeholder: 'http://192.168.1.x:5690',  keyLabel: 'API Key (optional, shows the version)' },
  huntarr:     { label: 'Huntarr',      category: 'Utilities',        placeholder: 'http://192.168.1.x:9705',  keyLabel: 'API Key' },
  requestrr:   { label: 'Requestrr',    category: 'Utilities',        placeholder: 'http://192.168.1.x:4545',  keyLabel: 'API Key' },
  tautulli:    { label: 'Tautulli',     category: 'Media Server',     placeholder: 'http://192.168.1.x:8181',  keyLabel: 'API Key' },
}

const CATEGORY_ORDER = [
  'Media Server',
  'Media Management',
  'Requests',
  'Download Clients',
  'Audiobooks',
  'Comics',
  'Indexers',
  'Utilities',
]

const SERVICE_NAMES = Object.keys(SERVICE_META) as ServiceName[]

const EMPTY_SERVICES: Config['services'] = Object.fromEntries(
  SERVICE_NAMES.map((s) => [s, { enabled: false, url: '', apiKey: '' }])
) as Config['services']

type TestStatus = 'idle' | 'testing' | 'ok' | 'error'

interface BadFileEntry {
  time: number
  release: string
  service: string
  kinds: string[]
  files: string[]
  fileCount: number
  result: 'removed' | 'failed'
  error?: string
}

/** Releases removed for containing programs or archives (server/badFiles.js), newest first. */
function BadFileLog() {
  const [open, setOpen] = useState(false)
  const { data, isLoading } = useQuery({
    queryKey: ['bad-files'],
    queryFn: () => api.get<BadFileEntry[]>('/downloads/bad-files').then((r) => r.data),
    enabled: open,
  })
  return (
    <div className="mt-3 border-t border-gray-800 pt-3">
      <button type="button" onClick={() => setOpen((o) => !o)} className="text-xs text-gray-400 hover:text-white">
        {open ? 'Hide' : 'Show'} removal log
      </button>
      {open && (
        <div className="mt-2 max-h-80 overflow-y-auto space-y-2">
          {isLoading && <p className="text-xs text-gray-500">Loading…</p>}
          {data && !data.length && <p className="text-xs text-gray-500">Nothing removed yet.</p>}
          {data?.map((e, i) => (
            <div key={i} className="rounded bg-gray-950 border border-gray-800 px-3 py-2 text-xs">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="text-white font-medium break-all">{e.release}</span>
                <span className="text-gray-500 shrink-0">{new Date(e.time).toLocaleString()}</span>
              </div>
              <p className={e.result === 'removed' ? 'text-gray-400' : 'text-amber-400'}>
                {e.result === 'removed' ? 'Removed and blocklisted' : `Couldn't remove (${e.error})`} via {e.service} ·{' '}
                {e.kinds.map((k) => (k === 'program' ? 'program' : 'archive')).join(' + ')}
              </p>
              <p className="text-gray-500 break-all">
                {e.files.join(', ')}{e.fileCount > e.files.length ? ` and ${e.fileCount - e.files.length} more` : ''}
              </p>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

interface FileCheckState {
  enabled: boolean
  configured: boolean
  log: { time: number; label: string; status: 'ok' | 'suspect' | 'bad' | 'unsure'; problems: string[]; color?: { kind: string | null; problems: string[]; notes: string[] } }[]
}

const FILE_CHECK_LABEL = {
  ok: ['Good', 'text-green-400'],
  suspect: ['May be broken', 'text-amber-400'],
  bad: ['Broken', 'text-red-400'],
  unsure: ["Couldn't tell", 'text-gray-400'],
} as const

/** Checks that imported movies and episodes are whole and playable (server/fileCheck.js). Saves by itself. */
function FileCheckCard() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const { data } = useQuery({
    queryKey: ['file-check'],
    queryFn: () => api.get<FileCheckState>('/encode/file-check').then((r) => r.data),
  })
  const toggle = (enabled: boolean) =>
    api.post('/encode/file-check', { enabled }).finally(() => queryClient.invalidateQueries({ queryKey: ['file-check'] }))
  return (
    <div className="mt-3 bg-gray-900 border border-gray-800 rounded-lg p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="flex-1 min-w-0">
          <p className="text-sm text-white font-medium mb-0.5">Check new files</p>
          <p className="text-xs text-gray-500 leading-relaxed">
            After Sonarr or Radarr import a movie or episode, make sure it isn't cut off, has picture and sound, plays at
            several points, is about the right length, and has color labels that won't look wrong on some devices. A problem
            sends an alert to your notification channels. Nothing is deleted or replaced. Applies right away.
          </p>
          {data && !data.configured && (
            <p className="text-xs text-yellow-400 mt-1">Needs a server with Encode set up under Monitored Servers.</p>
          )}
        </div>
        <div className="shrink-0 mt-0.5">
          <Toggle enabled={data?.enabled ?? true} onChange={toggle} />
        </div>
      </div>
      <div className="mt-3 border-t border-gray-800 pt-3">
        <button type="button" onClick={() => setOpen((o) => !o)} className="text-xs text-gray-400 hover:text-white">
          {open ? 'Hide' : 'Show'} checked files
        </button>
        {open && (
          <div className="mt-2 max-h-80 overflow-y-auto space-y-2">
            {data && !data.log.length && <p className="text-xs text-gray-500">Nothing checked yet.</p>}
            {data?.log.map((e, i) => (
              <div key={i} className="rounded bg-gray-950 border border-gray-800 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-white font-medium break-all">{e.label}</span>
                  <span className="text-gray-500 shrink-0">{new Date(e.time).toLocaleString()}</span>
                </div>
                <p className={FILE_CHECK_LABEL[e.status][1]}>
                  {FILE_CHECK_LABEL[e.status][0]}{e.problems.length > 0 && `: ${e.problems.join('; ')}`}
                </p>
                {e.color && e.color.problems.length > 0 && (
                  <p className="text-amber-400">Colors may look wrong: {e.color.problems.join('; ')}</p>
                )}
                {e.color && e.color.problems.length === 0 && e.color.notes.length > 0 && (
                  <p className="text-gray-500">Color note: {e.color.notes.join('; ')}</p>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

export default function Settings() {
  const { config, updateConfig } = useConfig()
  const { theme, setTheme } = useTheme()
  const [services, setServices] = useState<Config['services']>(EMPTY_SERVICES)
  const [testStatus, setTestStatus] = useState<Partial<Record<ServiceName, TestStatus>>>({})
  const [testError, setTestError] = useState<Partial<Record<ServiceName, string>>>({})
  const [showKey, setShowKey] = useState<Partial<Record<ServiceName, boolean>>>({})
  const [links, setLinks] = useState<QuickLink[]>([])
  const [newLink, setNewLink] = useState<{ label: string; url: string }>({ label: '', url: '' })
  const [additionalInstances, setAdditionalInstances] = useState<Record<ArrInstanceType, ArrInstance[]>>({
    sonarr: [], radarr: [], lidarr: [],
  })
  const [monitoredServers, setMonitoredServers] = useState<MonitoredServer[]>([])
  const [autoDeleteAfterImport, setAutoDeleteAfterImport] = useState(false)
  const [replaceDeadTorrents, setReplaceDeadTorrents] = useState(true)
  const [removeBadFiles, setRemoveBadFiles] = useState(true)
  const [checkContainerUpdates, setCheckContainerUpdates] = useState(true)
  const [shareCalendar, setShareCalendar] = useState(false)
  const [copied, setCopied] = useState<'link' | 'token' | null>(null)
  const [regenerating, setRegenerating] = useState<'link' | 'token' | null>(null)
  const [showToken, setShowToken] = useState(false)
  const shareInputRef = useRef<HTMLInputElement>(null)
  const tokenInputRef = useRef<HTMLInputElement>(null)
  const queryClient = useQueryClient()
  const [notifications, setNotifications] = useState<NotificationsConfig>({
    discordWebhookUrl: '', mediaAddedEnabled: false, issueReportedEnabled: false, webhookSecret: '',
    ntfyEnabled: false, ntfyUrl: '',
    pushoverEnabled: false, pushoverUserKey: '', pushoverApiToken: '',
    telegramEnabled: false, telegramBotToken: '', telegramChatId: '',
  })
  const [discordTestStatus, setDiscordTestStatus] = useState<TestStatus>('idle')
  const [discordTestError, setDiscordTestError] = useState('')
  const [channelTest, setChannelTest] = useState<Record<'ntfy' | 'pushover' | 'telegram', { status: TestStatus; error: string }>>({
    ntfy: { status: 'idle', error: '' },
    pushover: { status: 'idle', error: '' },
    telegram: { status: 'idle', error: '' },
  })
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  const [restoreMsg, setRestoreMsg] = useState<{ type: 'ok' | 'error'; text: string } | null>(null)
  const [autoBackups, setAutoBackups] = useState<{ name: string; size: number; createdAt: string }[]>([])

  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [passwordMsg, setPasswordMsg] = useState<{ type: 'ok' | 'error'; text: string } | null>(null)

  useEffect(() => {
    if (config?.services) setServices(config.services)
    if (config?.links) setLinks(config.links)
    if (typeof config?.autoDeleteAfterImport === 'boolean')
      setAutoDeleteAfterImport(config.autoDeleteAfterImport)
    if (typeof config?.replaceDeadTorrents === 'boolean')
      setReplaceDeadTorrents(config.replaceDeadTorrents)
    if (typeof config?.removeBadFiles === 'boolean')
      setRemoveBadFiles(config.removeBadFiles)
    if (typeof config?.checkContainerUpdates === 'boolean')
      setCheckContainerUpdates(config.checkContainerUpdates)
    if (config?.notifications) setNotifications(config.notifications)
    if (config?.additionalInstances) setAdditionalInstances(config.additionalInstances)
    if (config?.monitoredServers) setMonitoredServers(config.monitoredServers)
    if (typeof config?.publicCalendar?.enabled === 'boolean') setShareCalendar(config.publicCalendar.enabled)
  }, [config])

  useEffect(() => {
    api.get('/config/backups').then((res) => setAutoBackups(res.data)).catch(() => {})
  }, [])

  const updateService = (name: ServiceName, field: keyof ServiceConfig, value: string | boolean) => {
    setServices((prev) => ({ ...prev, [name]: { ...prev[name], [field]: value } }))
    setTestStatus((prev) => ({ ...prev, [name]: 'idle' }))
  }

  const testConnection = async (name: ServiceName) => {
    setTestStatus((prev) => ({ ...prev, [name]: 'testing' }))
    setTestError((prev) => ({ ...prev, [name]: '' }))
    try {
      const svc = services[name]
      const res = await api.post(`/services/${name}/test`, { url: svc.url, apiKey: svc.apiKey })
      setTestStatus((prev) => ({ ...prev, [name]: 'ok' }))
      // A pass can come with advice (Mylar: key fine, but no login for the stats).
      if (res.data?.note) setTestError((prev) => ({ ...prev, [name]: res.data.note }))
    } catch (err: unknown) {
      setTestStatus((prev) => ({ ...prev, [name]: 'error' }))
      const msg =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      setTestError((prev) => ({ ...prev, [name]: msg || 'Connection failed' }))
    }
  }

  const shareUrl = config?.publicCalendar?.secret
    ? `${window.location.origin}/share/calendar/${config.publicCalendar.secret}`
    : ''

  // navigator.clipboard only exists on secure origins (https or localhost), and
  // MediaOps is usually reached over plain http on the LAN — so fall back to
  // selecting the text, which at least leaves Ctrl+C one keypress away.
  const copyText = async (which: 'link' | 'token', text: string, input: HTMLInputElement | null) => {
    const done = () => { setCopied(which); setTimeout(() => setCopied(null), 2000) }
    try {
      await navigator.clipboard.writeText(text)
      done()
    } catch {
      // A password-type input can't be copied from, so briefly reveal it.
      if (input) { input.type = 'text'; input.select() }
      try { if (document.execCommand('copy')) done() } catch { /* selection left for a manual copy */ }
      if (input && which === 'token' && !showToken) input.type = 'password'
    }
  }

  const regenerate = async (which: 'link' | 'token') => {
    const warning = which === 'link'
      ? 'Generate a new link? Anyone using the current link will lose access.'
      : 'Generate a new token? The calendar container stops working until you put the new token in its .env and restart it.'
    if (!window.confirm(warning)) return
    setRegenerating(which)
    try {
      const res = await api.post<{ publicCalendar: NonNullable<Config['publicCalendar']> }>(
        '/config/public-calendar/regenerate', null, { params: { kind: which } }
      )
      queryClient.setQueryData<Config>(['config'], (prev) =>
        prev ? { ...prev, publicCalendar: res.data.publicCalendar } : prev
      )
    } finally {
      setRegenerating(null)
    }
  }

  const handleSave = async () => {
    setSaving(true)
    setSaved(false)
    try {
      await updateConfig({
        ...config!, services, links, autoDeleteAfterImport, replaceDeadTorrents, removeBadFiles, checkContainerUpdates, notifications, additionalInstances, monitoredServers,
        // Only `enabled` is honoured server-side; the secret is never taken from here.
        publicCalendar: {
          secret: config?.publicCalendar?.secret ?? '',
          feedToken: config?.publicCalendar?.feedToken ?? '',
          enabled: shareCalendar,
        },
      })
      setSaved(true)
      setTimeout(() => setSaved(false), 3000)
    } finally {
      setSaving(false)
    }
  }

  const testDiscordWebhook = async () => {
    setDiscordTestStatus('testing')
    setDiscordTestError('')
    try {
      await api.post('/config/notifications/test-discord', { discordWebhookUrl: notifications.discordWebhookUrl })
      setDiscordTestStatus('ok')
    } catch (err: unknown) {
      setDiscordTestStatus('error')
      const msg =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      setDiscordTestError(msg || 'Failed to send test notification')
    }
  }

  const testChannel = async (channel: 'ntfy' | 'pushover' | 'telegram', payload: Record<string, string>) => {
    setChannelTest((p) => ({ ...p, [channel]: { status: 'testing', error: '' } }))
    try {
      await api.post(`/config/notifications/test-${channel}`, payload)
      setChannelTest((p) => ({ ...p, [channel]: { status: 'ok', error: '' } }))
    } catch (err: unknown) {
      const msg =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      setChannelTest((p) => ({ ...p, [channel]: { status: 'error', error: msg || 'Failed to send test notification' } }))
    }
  }

  const handleBackup = async () => {
    const res = await api.get('/config/backup', { responseType: 'blob' })
    const url = URL.createObjectURL(res.data as Blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `mediaops-config-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleRestore = async (file: File) => {
    setRestoreMsg(null)
    try {
      const text = await file.text()
      const parsed = JSON.parse(text)
      await api.post('/config/restore', parsed)
      setRestoreMsg({ type: 'ok', text: 'Config restored — reloading…' })
      setTimeout(() => window.location.reload(), 1200)
    } catch (err: unknown) {
      const msg =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      setRestoreMsg({ type: 'error', text: msg || 'Invalid backup file' })
    }
  }

  const handlePasswordChange = async () => {
    setPasswordMsg(null)
    if (newPassword !== confirmPassword) {
      setPasswordMsg({ type: 'error', text: 'Passwords do not match' })
      return
    }
    if (newPassword.length < 8) {
      setPasswordMsg({ type: 'error', text: 'Password must be at least 8 characters' })
      return
    }
    try {
      await api.put('/config/password', { currentPassword, newPassword })
      setPasswordMsg({ type: 'ok', text: 'Password changed successfully' })
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
    } catch (err: unknown) {
      const msg =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      setPasswordMsg({ type: 'error', text: msg || 'Failed to change password' })
    }
  }

  const noServicesEnabled = !config || Object.values(services).every((s) => !s.enabled)

  const grouped = CATEGORY_ORDER.reduce<Record<string, ServiceName[]>>((acc, cat) => {
    acc[cat] = SERVICE_NAMES.filter((n) => SERVICE_META[n].category === cat)
    return acc
  }, {})

  return (
    <div className="p-6 max-w-3xl">
      <div className="flex items-center justify-between mb-6">
        <h1 className="text-2xl font-bold text-white">Settings</h1>
        <button
          onClick={handleSave}
          disabled={saving}
          className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors"
        >
          {saving ? 'Saving...' : saved ? 'Saved!' : 'Save Changes'}
        </button>
      </div>

      {noServicesEnabled && (
        <div className="bg-blue-950 border border-blue-800 rounded-lg p-4 mb-6 text-blue-300 text-sm">
          Welcome — enable and configure at least one service to get started.
        </div>
      )}

      <section className="mb-8">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">
          Appearance
        </h2>
        <div className="flex flex-wrap gap-3">
          {THEMES.map((t) => (
            <button
              key={t.id}
              onClick={() => setTheme(t.id)}
              className={`flex items-center gap-3 px-4 py-3 rounded-lg border transition-all text-sm font-medium ${
                theme === t.id
                  ? 'border-blue-600 bg-blue-900/30 text-white'
                  : 'border-gray-700 bg-gray-900 text-gray-400 hover:text-white hover:border-gray-600'
              }`}
            >
              <span
                className="w-4 h-4 rounded-full shrink-0"
                style={{
                  backgroundColor: t.accent,
                  boxShadow: theme === t.id ? `0 0 8px ${t.accent}` : 'none',
                }}
              />
              {t.label}
              {theme === t.id && <span className="text-xs text-blue-400 ml-1">active</span>}
            </button>
          ))}
        </div>
      </section>

      <div className="space-y-8">
        {CATEGORY_ORDER.map((category) => (
          <section key={category}>
            <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">
              {category}
            </h2>
            <div className="space-y-3">
              {grouped[category].map((name) => (
                <ServiceCard
                  key={name}
                  name={name}
                  meta={SERVICE_META[name]}
                  config={services[name]}
                  status={testStatus[name] || 'idle'}
                  error={testError[name] || ''}
                  keyVisible={showKey[name] || false}
                  onToggle={(v) => updateService(name, 'enabled', v)}
                  onUrl={(v) => updateService(name, 'url', v)}
                  onApiKey={(v) => updateService(name, 'apiKey', v)}
                  onTest={() => testConnection(name)}
                  onToggleKey={() => setShowKey((prev) => ({ ...prev, [name]: !prev[name] }))}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      {/* Additional Instances */}
      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Additional Instances</h2>
        <p className="text-xs text-gray-600 mb-4">
          Secondary Sonarr/Radarr/Lidarr instances (e.g. a separate 4K library) — managed from the
          Sonarr / Radarr / Lidarr page, alongside your primary instance above.
        </p>
        <div className="space-y-6">
          {(['sonarr', 'radarr', 'lidarr'] as ArrInstanceType[]).map((type) => (
            <InstanceTypeBlock
              key={type}
              type={type}
              instances={additionalInstances[type]}
              onChange={(next) => setAdditionalInstances((p) => ({ ...p, [type]: next }))}
            />
          ))}
        </div>
      </section>

      {/* Monitored Servers */}
      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Monitored Servers</h2>
        <p className="text-xs text-gray-600 mb-4">
          Hosts to show live CPU/RAM/disk/network stats for on the System page. Each one needs{' '}
          <a href="https://nicolargo.github.io/glances/" target="_blank" rel="noopener noreferrer" className="text-blue-400 hover:underline">
            Glances
          </a>{' '}
          running in web mode (<code className="text-gray-400">glances -w</code>) — Windows, Linux, and macOS all
          work. GPU stats show up automatically via Glances' own GPU plugin if it detects one; the optional GPU
          port field is only for a separate custom endpoint if you want richer stats (VRAM in MB, power draw)
          than Glances reports on its own. The optional speedtest port enables a "Speed Test" button on the
          System page for that server — run{' '}
          <code className="text-gray-400">scripts/speedtest-sidecar.py</code> (from this repo) on the server
          itself and point this at that port, since testing a server's real internet speed has to happen from
          that server, not from wherever MediaOps runs. To list, restart and read logs of another server's Docker
          containers, run <code className="text-gray-400">scripts/docker-sidecar.py</code> there and set its Docker
          port and token (this machine's own containers always show up).
        </p>
        <MonitoredServersBlock servers={monitoredServers} onChange={setMonitoredServers} />
        <div className="mt-3 bg-gray-900 border border-gray-800 rounded-lg p-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex-1 min-w-0">
              <p className="text-sm text-white font-medium mb-0.5">Check for container updates</p>
              <p className="text-xs text-gray-500 leading-relaxed">
                Once a day, every container on the System page is compared with the newest image. Outdated ones are marked there,
                and you get one notification when something new is waiting. Nothing is updated by itself.
              </p>
            </div>
            <div className="shrink-0 mt-0.5">
              <Toggle enabled={checkContainerUpdates} onChange={setCheckContainerUpdates} />
            </div>
          </div>
        </div>
      </section>

      {/* Downloads */}
      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Downloads</h2>
        <p className="text-xs text-gray-600 mb-4">Behaviour after a download is imported into the library</p>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 flex items-start justify-between gap-4">
          <div className="flex-1 min-w-0">
            <p className="text-sm text-white font-medium mb-0.5">Auto-remove from qBittorrent after import</p>
            <p className="text-xs text-gray-500 leading-relaxed">
              When Sonarr or Radarr finishes importing a torrent, automatically delete it from qBittorrent
              along with its source files. Safe with all import modes — hard-links preserve the library
              copy, and copies/moves leave the file in place.
            </p>
          </div>
          <div className="shrink-0 mt-0.5">
            <Toggle enabled={autoDeleteAfterImport} onChange={setAutoDeleteAfterImport} />
          </div>
        </div>
        <div className="mt-3 bg-gray-900 border border-gray-800 rounded-lg p-4 flex items-start justify-between gap-4">
          <div className="flex-1 min-w-0">
            <p className="text-sm text-white font-medium mb-0.5">Replace dead torrents</p>
            <p className="text-xs text-gray-500 leading-relaxed">
              Every 30 minutes, torrents nobody is sharing (no peers after 6 hours, or no seeders for 24 hours) are
              removed through Sonarr, Radarr or Lidarr and blocklisted, so they search for a different release. Main
              qBittorrent only; MAM torrents are never touched.
            </p>
          </div>
          <div className="shrink-0 mt-0.5">
            <Toggle enabled={replaceDeadTorrents} onChange={setReplaceDeadTorrents} />
          </div>
        </div>
        <div className="mt-3 bg-gray-900 border border-gray-800 rounded-lg p-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex-1 min-w-0">
              <p className="text-sm text-white font-medium mb-0.5">Remove bad releases</p>
              <p className="text-xs text-gray-500 leading-relaxed">
                Every 5 minutes, any torrent with a program (.exe, .msi, .bat, .scr, .lnk and similar) or an archive (.7z, .zip,
                .rar and similar) inside is removed through Sonarr, Radarr or Lidarr with its files and blocklisted, so they search
                for a different release. These are fake or unimportable releases. It checks the file list, so they go before they
                finish downloading. Main qBittorrent only, *arr downloads only; MAM torrents and anything added by hand are never touched.
              </p>
            </div>
            <div className="shrink-0 mt-0.5">
              <Toggle enabled={removeBadFiles} onChange={setRemoveBadFiles} />
            </div>
          </div>
          <BadFileLog />
        </div>
        <FileCheckCard />
      </section>

      {/* Sharing */}
      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Sharing</h2>
        <p className="text-xs text-gray-600 mb-4">Let people see what's coming up without giving them the dashboard</p>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex-1 min-w-0">
              <p className="text-sm text-white font-medium mb-0.5">Public calendar</p>
              <p className="text-xs text-gray-500 leading-relaxed">
                A read-only page showing upcoming episodes and movie releases — nothing else, no sign-in, no way
                into the rest of MediaOps. Turning this off immediately disables both the link and the container below.
              </p>
            </div>
            <div className="shrink-0 mt-0.5">
              <Toggle enabled={shareCalendar} onChange={setShareCalendar} />
            </div>
          </div>

          {shareCalendar && !config?.publicCalendar?.enabled && (
            <p className="text-xs text-yellow-400">Save Changes to turn sharing on.</p>
          )}

          {shareCalendar && shareUrl && (
            <>
              {/* Link for people on this network */}
              <div className="pt-3 border-t border-gray-800">
                <p className="text-xs text-gray-300 font-medium mb-1">Link for your network</p>
                <p className="text-xs text-gray-500 mb-2">For people who can already reach this server, like your household.</p>
                <div className="flex gap-2">
                  <input
                    ref={shareInputRef}
                    readOnly
                    value={shareUrl}
                    onFocus={(e) => e.target.select()}
                    className="input flex-1 text-xs font-mono"
                  />
                  <button
                    onClick={() => copyText('link', shareUrl, shareInputRef.current)}
                    className="bg-gray-700 hover:bg-gray-600 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                  >
                    {copied === 'link' ? 'Copied!' : 'Copy'}
                  </button>
                  <button
                    onClick={() => regenerate('link')}
                    disabled={regenerating !== null}
                    className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 px-3 py-2 rounded-lg text-sm transition-colors whitespace-nowrap disabled:opacity-50"
                    title="Replace the link — the old one stops working"
                  >
                    {regenerating === 'link' ? 'Working…' : 'New link'}
                  </button>
                </div>
              </div>

              {/* Token for the standalone container */}
              <div className="pt-3 border-t border-gray-800">
                <p className="text-xs text-gray-300 font-medium mb-1">Calendar container token</p>
                <p className="text-xs text-gray-500 mb-2 leading-relaxed">
                  For sharing beyond your network. The <code className="text-gray-400">calendar-share</code> container
                  serves just this page and reads from MediaOps with this token, so your reverse proxy only ever
                  points at the container — never at MediaOps. Put it in the container's{' '}
                  <code className="text-gray-400">.env</code> as <code className="text-gray-400">CALENDAR_TOKEN=</code>.
                </p>
                <div className="flex gap-2">
                  <input
                    ref={tokenInputRef}
                    readOnly
                    type={showToken ? 'text' : 'password'}
                    value={config?.publicCalendar?.feedToken ?? ''}
                    onFocus={(e) => e.target.select()}
                    className="input flex-1 text-xs font-mono"
                  />
                  <button
                    onClick={() => setShowToken((v) => !v)}
                    className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 px-3 py-2 rounded-lg text-sm transition-colors whitespace-nowrap"
                  >
                    {showToken ? 'Hide' : 'Show'}
                  </button>
                  <button
                    onClick={() => copyText('token', config?.publicCalendar?.feedToken ?? '', tokenInputRef.current)}
                    className="bg-gray-700 hover:bg-gray-600 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                  >
                    {copied === 'token' ? 'Copied!' : 'Copy'}
                  </button>
                  <button
                    onClick={() => regenerate('token')}
                    disabled={regenerating !== null}
                    className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 px-3 py-2 rounded-lg text-sm transition-colors whitespace-nowrap disabled:opacity-50"
                    title="Replace the token — the container stops working until it's updated"
                  >
                    {regenerating === 'token' ? 'Working…' : 'New token'}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </section>

      {/* Notifications */}
      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Notifications</h2>
        <p className="text-xs text-gray-600 mb-4">Notify Discord, ntfy, Pushover, and/or Telegram whenever Sonarr or Radarr imports new media</p>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-white font-medium mb-0.5">Notify on new imports</p>
              <p className="text-xs text-gray-500">Fires from Sonarr/Radarr's own webhook — works independently of Plex</p>
            </div>
            <Toggle
              enabled={notifications.mediaAddedEnabled}
              onChange={(v) => setNotifications((p) => ({ ...p, mediaAddedEnabled: v }))}
            />
          </div>

          {notifications.mediaAddedEnabled && (
            <>
              <div className="flex gap-2">
                <input
                  type="url"
                  placeholder="https://discord.com/api/webhooks/..."
                  value={notifications.discordWebhookUrl}
                  onChange={(e) => setNotifications((p) => ({ ...p, discordWebhookUrl: e.target.value }))}
                  className="input flex-1"
                />
                <button
                  onClick={testDiscordWebhook}
                  disabled={discordTestStatus === 'testing' || !notifications.discordWebhookUrl}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                >
                  {discordTestStatus === 'testing' ? 'Testing…' : 'Test'}
                </button>
              </div>
              {discordTestStatus === 'ok' && (
                <p className="text-green-400 text-xs">Test message sent — check your Discord channel</p>
              )}
              {discordTestStatus === 'error' && (
                <p className="text-red-400 text-xs">{discordTestError}</p>
              )}

              {notifications.webhookSecret && (
                <div>
                  <p className="text-xs text-gray-500 mb-1">
                    Add this as a Webhook connection in both Sonarr and Radarr
                    (Settings → Connect → + → Webhook, trigger "On Import"):
                  </p>
                  <code className="block text-xs bg-black/40 border border-gray-800 rounded px-2 py-1.5 text-gray-300 break-all">
                    {window.location.origin}/api/webhooks/media/{notifications.webhookSecret}
                  </code>
                </div>
              )}
            </>
          )}
        </div>

        {/* Marquee issue reports */}
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 space-y-3 mt-3">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-sm text-white font-medium mb-0.5">Notify on reported issues</p>
              <p className="text-xs text-gray-500">
                Fires when someone reports a problem in Marquee — new issues, comments, and resolutions
              </p>
            </div>
            <Toggle
              enabled={notifications.issueReportedEnabled}
              onChange={(v) => setNotifications((p) => ({ ...p, issueReportedEnabled: v }))}
            />
          </div>

          {notifications.issueReportedEnabled && notifications.webhookSecret && (
            <div>
              <p className="text-xs text-gray-500 mb-1">
                Add this as the webhook in Marquee (Settings → Notifications → Webhook)
                (Settings → Notifications → Webhook), with the Issue triggers enabled:
              </p>
              <code className="block text-xs bg-black/40 border border-gray-800 rounded px-2 py-1.5 text-gray-300 break-all">
                {window.location.origin}/api/webhooks/issue/{notifications.webhookSecret}
              </code>
              <p className="text-xs text-gray-600 mt-1">
                Leave Marquee's default JSON payload as-is. Open issues also appear on the Dashboard and in
                the media detail panel without this — the webhook is only for push notifications.
              </p>
            </div>
          )}
        </div>

        {(notifications.mediaAddedEnabled || notifications.issueReportedEnabled) && (
        <>
        {/* ntfy */}
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 space-y-3 mt-3">
          <div className="flex items-center justify-between">
            <p className="text-sm text-white font-medium">ntfy</p>
            <Toggle
              enabled={notifications.ntfyEnabled}
              onChange={(v) => setNotifications((p) => ({ ...p, ntfyEnabled: v }))}
            />
          </div>
          {notifications.ntfyEnabled && (
            <>
              <div className="flex gap-2">
                <input
                  type="url"
                  placeholder="https://ntfy.sh/your-topic"
                  value={notifications.ntfyUrl}
                  onChange={(e) => setNotifications((p) => ({ ...p, ntfyUrl: e.target.value }))}
                  className="input flex-1"
                />
                <button
                  onClick={() => testChannel('ntfy', { ntfyUrl: notifications.ntfyUrl })}
                  disabled={channelTest.ntfy.status === 'testing' || !notifications.ntfyUrl}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                >
                  {channelTest.ntfy.status === 'testing' ? 'Testing…' : 'Test'}
                </button>
              </div>
              {channelTest.ntfy.status === 'ok' && <p className="text-green-400 text-xs">Test notification sent</p>}
              {channelTest.ntfy.status === 'error' && <p className="text-red-400 text-xs">{channelTest.ntfy.error}</p>}
            </>
          )}
        </div>

        {/* Pushover */}
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 space-y-3 mt-3">
          <div className="flex items-center justify-between">
            <p className="text-sm text-white font-medium">Pushover</p>
            <Toggle
              enabled={notifications.pushoverEnabled}
              onChange={(v) => setNotifications((p) => ({ ...p, pushoverEnabled: v }))}
            />
          </div>
          {notifications.pushoverEnabled && (
            <>
              <input
                type="text"
                placeholder="User key"
                value={notifications.pushoverUserKey}
                onChange={(e) => setNotifications((p) => ({ ...p, pushoverUserKey: e.target.value }))}
                className="input w-full"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Application API token"
                  value={notifications.pushoverApiToken}
                  onChange={(e) => setNotifications((p) => ({ ...p, pushoverApiToken: e.target.value }))}
                  className="input flex-1"
                />
                <button
                  onClick={() => testChannel('pushover', {
                    pushoverUserKey: notifications.pushoverUserKey,
                    pushoverApiToken: notifications.pushoverApiToken,
                  })}
                  disabled={channelTest.pushover.status === 'testing' || !notifications.pushoverUserKey || !notifications.pushoverApiToken}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                >
                  {channelTest.pushover.status === 'testing' ? 'Testing…' : 'Test'}
                </button>
              </div>
              {channelTest.pushover.status === 'ok' && <p className="text-green-400 text-xs">Test notification sent</p>}
              {channelTest.pushover.status === 'error' && <p className="text-red-400 text-xs">{channelTest.pushover.error}</p>}
            </>
          )}
        </div>

        {/* Telegram */}
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 space-y-3 mt-3">
          <div className="flex items-center justify-between">
            <p className="text-sm text-white font-medium">Telegram</p>
            <Toggle
              enabled={notifications.telegramEnabled}
              onChange={(v) => setNotifications((p) => ({ ...p, telegramEnabled: v }))}
            />
          </div>
          {notifications.telegramEnabled && (
            <>
              <input
                type="text"
                placeholder="Bot token (from @BotFather)"
                value={notifications.telegramBotToken}
                onChange={(e) => setNotifications((p) => ({ ...p, telegramBotToken: e.target.value }))}
                className="input w-full"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Chat ID"
                  value={notifications.telegramChatId}
                  onChange={(e) => setNotifications((p) => ({ ...p, telegramChatId: e.target.value }))}
                  className="input flex-1"
                />
                <button
                  onClick={() => testChannel('telegram', {
                    telegramBotToken: notifications.telegramBotToken,
                    telegramChatId: notifications.telegramChatId,
                  })}
                  disabled={channelTest.telegram.status === 'testing' || !notifications.telegramBotToken || !notifications.telegramChatId}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                >
                  {channelTest.telegram.status === 'testing' ? 'Testing…' : 'Test'}
                </button>
              </div>
              {channelTest.telegram.status === 'ok' && <p className="text-green-400 text-xs">Test notification sent</p>}
              {channelTest.telegram.status === 'error' && <p className="text-red-400 text-xs">{channelTest.telegram.error}</p>}
            </>
          )}
        </div>
        </>
        )}
      </section>

      {/* Quick Links */}
      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Quick Links</h2>
        <p className="text-xs text-gray-600 mb-4">Bookmarks that appear in the sidebar under "Links"</p>
        <div className="space-y-2 mb-3">
          {links.map((link, i) => (
            <div key={i} className="flex items-center gap-2 bg-gray-900 border border-gray-800 rounded-lg px-3 py-2">
              <span className="text-sm text-white flex-1 truncate">{link.label}</span>
              <span className="text-xs text-gray-600 truncate max-w-[200px]">{link.url}</span>
              <button
                onClick={() => setLinks((prev) => prev.filter((_, j) => j !== i))}
                className="text-gray-600 hover:text-red-400 transition-colors shrink-0"
              >
                ✕
              </button>
            </div>
          ))}
          {links.length === 0 && (
            <p className="text-xs text-gray-600 py-2">No links yet</p>
          )}
        </div>
        <div className="flex gap-2 items-end">
          <div className="flex-1 space-y-2">
            <input
              type="text"
              placeholder="Label (e.g. Plex)"
              value={newLink.label}
              onChange={(e) => setNewLink((p) => ({ ...p, label: e.target.value }))}
              className="input w-full"
            />
            <input
              type="url"
              placeholder="URL (e.g. http://192.168.1.x:32400)"
              value={newLink.url}
              onChange={(e) => setNewLink((p) => ({ ...p, url: e.target.value }))}
              className="input w-full"
            />
          </div>
          <button
            onClick={() => {
              if (!newLink.label || !newLink.url) return
              setLinks((prev) => [...prev, { label: newLink.label, url: newLink.url }])
              setNewLink({ label: '', url: '' })
            }}
            disabled={!newLink.label || !newLink.url}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap h-fit"
          >
            Add
          </button>
        </div>
      </section>

      {/* Backup & Restore */}
      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-1">Backup &amp; Restore</h2>
        <p className="text-xs text-gray-600 mb-4">Export or import the full config (service URLs, API keys, links, settings)</p>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 flex items-center gap-3 flex-wrap">
          <button
            onClick={handleBackup}
            className="bg-gray-700 hover:bg-gray-600 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors"
          >
            Download Backup
          </button>
          <label className="bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-300 hover:text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors cursor-pointer">
            Restore from File…
            <input
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) handleRestore(f)
                e.target.value = ''
              }}
            />
          </label>
          {restoreMsg && (
            <p className={`text-xs ${restoreMsg.type === 'ok' ? 'text-green-400' : 'text-red-400'}`}>
              {restoreMsg.text}
            </p>
          )}
          <p className="text-xs text-gray-600 w-full">
            ⚠ The backup contains API keys in plain text — store it somewhere safe. Restoring overwrites the current config.
          </p>
        </div>

        {autoBackups.length > 0 && (
          <div className="mt-3 bg-gray-900 border border-gray-800 rounded-lg p-4">
            <p className="text-xs text-gray-500 mb-2">
              Automatic weekly backups (kept on disk, last {autoBackups.length})
            </p>
            <div className="space-y-1">
              {autoBackups.map((b) => (
                <div key={b.name} className="flex items-center justify-between text-xs text-gray-500">
                  <span className="font-mono truncate">{b.name}</span>
                  <span className="shrink-0 ml-3">
                    {(b.size / 1024).toFixed(0)} KB · {new Date(b.createdAt).toLocaleDateString()}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="mt-10 pt-8 border-t border-gray-800">
        <h2 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-4">
          Change Password
        </h2>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-4 max-w-sm space-y-3">
          <input
            type="password"
            placeholder="Current password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            className="input w-full"
          />
          <input
            type="password"
            placeholder="New password (min 8 chars)"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className="input w-full"
          />
          <input
            type="password"
            placeholder="Confirm new password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            className="input w-full"
          />
          {passwordMsg && (
            <p className={`text-xs ${passwordMsg.type === 'ok' ? 'text-green-400' : 'text-red-400'}`}>
              {passwordMsg.text}
            </p>
          )}
          <button
            onClick={handlePasswordChange}
            className="bg-gray-700 hover:bg-gray-600 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors"
          >
            Change Password
          </button>
        </div>
      </section>
    </div>
  )
}

interface ServiceCardProps {
  name: ServiceName
  meta: ServiceMeta
  config: ServiceConfig
  status: TestStatus
  error: string
  keyVisible: boolean
  onToggle: (v: boolean) => void
  onUrl: (v: string) => void
  onApiKey: (v: string) => void
  onTest: () => void
  onToggleKey: () => void
}

function ServiceCard({
  meta, config, status, error, keyVisible,
  onToggle, onUrl, onApiKey, onTest, onToggleKey,
}: ServiceCardProps) {
  // For split-creds services (qBit, NZBGet), parse stored "user:password" into two fields
  const parsedUsername = meta.splitCreds ? (config.apiKey || '').split(':')[0] : ''
  const parsedPassword = meta.splitCreds ? (config.apiKey || '').split(':').slice(1).join(':') : ''

  const handleUsername = (u: string) => {
    onApiKey(u + ':' + parsedPassword)
  }
  const handlePassword = (p: string) => {
    onApiKey(parsedUsername + ':' + p)
  }

  // For key-and-login services (Mylar/PanelDrop): "apikey:username:password"
  const kc = (config.apiKey || '').split(':')
  const kcKey = kc[0] || ''
  const kcUser = kc[1] || ''
  const kcPass = kc.slice(2).join(':')
  const setKc = (k: string, u: string, p: string) => onApiKey(u || p ? `${k}:${u}:${p}` : k)

  return (
    <div
      className={`bg-gray-900 border rounded-lg p-4 transition-all ${
        config.enabled ? 'border-gray-700' : 'border-gray-800 opacity-60'
      }`}
    >
      <div className="flex items-center justify-between mb-3">
        <span className="text-white font-medium">{meta.label}</span>
        <Toggle enabled={config.enabled} onChange={onToggle} />
      </div>

      {config.enabled && (
        <div className="space-y-2">
          <input
            type="url"
            placeholder={meta.placeholder}
            value={config.url}
            onChange={(e) => onUrl(e.target.value)}
            className="input w-full"
          />

          {meta.keyAndCreds ? (
            <>
              <div className="flex gap-2">
                <div className="relative flex-1">
                  <input
                    type={keyVisible ? 'text' : 'password'}
                    placeholder={meta.keyLabel}
                    value={kcKey}
                    onChange={(e) => setKc(e.target.value.replace(/:/g, '').trim(), kcUser, kcPass)}
                    className="input w-full pr-12"
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    onClick={onToggleKey}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500 hover:text-gray-300"
                  >
                    {keyVisible ? 'hide' : 'show'}
                  </button>
                </div>
                <button
                  onClick={onTest}
                  disabled={status === 'testing' || !config.url}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                >
                  {status === 'testing' ? 'Testing…' : 'Test'}
                </button>
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="PanelDrop username"
                  value={kcUser}
                  onChange={(e) => setKc(kcKey, e.target.value.replace(/:/g, ''), kcPass)}
                  className="input flex-1 min-w-0"
                  autoComplete="off"
                />
                <input
                  type={keyVisible ? 'text' : 'password'}
                  placeholder="PanelDrop password"
                  value={kcPass}
                  onChange={(e) => setKc(kcKey, kcUser, e.target.value)}
                  className="input flex-1 min-w-0"
                  autoComplete="new-password"
                />
              </div>
              <p className="text-[11px] text-gray-600">An admin login also shows downloads stuck after finishing. Without a login, only up/down is checked.</p>
            </>
          ) : meta.splitCreds ? (
            <>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Username"
                  value={parsedUsername}
                  onChange={(e) => handleUsername(e.target.value)}
                  className="input flex-1"
                  autoComplete="off"
                />
                <div className="relative flex-1">
                  <input
                    type={keyVisible ? 'text' : 'password'}
                    placeholder="Password"
                    value={parsedPassword}
                    onChange={(e) => handlePassword(e.target.value)}
                    className="input w-full pr-12"
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    onClick={onToggleKey}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500 hover:text-gray-300"
                  >
                    {keyVisible ? 'hide' : 'show'}
                  </button>
                </div>
                <button
                  onClick={onTest}
                  disabled={status === 'testing' || !config.url}
                  className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
                >
                  {status === 'testing' ? 'Testing…' : 'Test'}
                </button>
              </div>
            </>
          ) : (
            <div className="flex gap-2">
              <div className="relative flex-1">
                <input
                  type={keyVisible ? 'text' : 'password'}
                  placeholder={meta.keyLabel}
                  value={config.apiKey}
                  onChange={(e) => onApiKey(e.target.value)}
                  className="input w-full pr-12"
                />
                <button
                  type="button"
                  onClick={onToggleKey}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-gray-500 hover:text-gray-300"
                >
                  {keyVisible ? 'hide' : 'show'}
                </button>
              </div>
              <button
                onClick={onTest}
                disabled={status === 'testing' || !config.url}
                className="bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
              >
                {status === 'testing' ? 'Testing…' : 'Test'}
              </button>
            </div>
          )}

          {status === 'ok' && (
            <p className="text-green-400 text-xs">Connected successfully{error && <span className="text-gray-400"> — {error}</span>}</p>
          )}
          {status === 'error' && (
            <p className="text-red-400 text-xs">{error}</p>
          )}
        </div>
      )}
    </div>
  )
}

function Toggle({ enabled, onChange }: { enabled: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={enabled}
      onClick={() => onChange(!enabled)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
        enabled ? 'bg-blue-600' : 'bg-gray-700'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
          enabled ? 'translate-x-4' : 'translate-x-1'
        }`}
      />
    </button>
  )
}

const INSTANCE_TYPE_LABEL: Record<ArrInstanceType, string> = { sonarr: 'Sonarr', radarr: 'Radarr', lidarr: 'Lidarr' }

function InstanceTypeBlock({
  type, instances, onChange,
}: {
  type: ArrInstanceType
  instances: ArrInstance[]
  onChange: (next: ArrInstance[]) => void
}) {
  const [draft, setDraft] = useState<{ name: string; url: string; apiKey: string }>({ name: '', url: '', apiKey: '' })
  const [testStatus, setTestStatus] = useState<Partial<Record<string, TestStatus>>>({})
  const [testError, setTestError] = useState<Partial<Record<string, string>>>({})

  const test = async (id: string, url: string, apiKey: string) => {
    setTestStatus((p) => ({ ...p, [id]: 'testing' }))
    setTestError((p) => ({ ...p, [id]: '' }))
    try {
      await api.post(`/services/${type}/test`, { url, apiKey })
      setTestStatus((p) => ({ ...p, [id]: 'ok' }))
    } catch (err: unknown) {
      setTestStatus((p) => ({ ...p, [id]: 'error' }))
      const msg =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      setTestError((p) => ({ ...p, [id]: msg || 'Connection failed' }))
    }
  }

  const add = () => {
    if (!draft.name.trim() || !draft.url.trim()) return
    const id = crypto.randomUUID()
    onChange([...instances, { id, name: draft.name.trim(), url: draft.url.trim(), apiKey: draft.apiKey.trim() }])
    setDraft({ name: '', url: '', apiKey: '' })
  }

  return (
    <div>
      <p className="text-sm text-white font-medium mb-2">{INSTANCE_TYPE_LABEL[type]}</p>
      <div className="space-y-2 mb-3">
        {instances.map((inst) => (
          <div key={inst.id} className="bg-gray-900 border border-gray-800 rounded-lg px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="text-sm text-white shrink-0">{inst.name}</span>
              <span className="text-xs text-gray-600 truncate flex-1">{inst.url}</span>
              {testStatus[inst.id] === 'ok' && <span className="text-green-400 text-xs shrink-0">✓ Connected</span>}
              <button
                onClick={() => test(inst.id, inst.url, inst.apiKey)}
                disabled={testStatus[inst.id] === 'testing'}
                className="text-xs px-2 py-1 rounded bg-gray-800 hover:bg-gray-700 text-gray-400 hover:text-white transition-colors disabled:opacity-50 shrink-0"
              >
                {testStatus[inst.id] === 'testing' ? '…' : 'Test'}
              </button>
              <button
                onClick={() => onChange(instances.filter((i) => i.id !== inst.id))}
                className="text-gray-600 hover:text-red-400 transition-colors shrink-0"
              >
                ✕
              </button>
            </div>
            {testStatus[inst.id] === 'error' && (
              <p className="text-red-400 text-xs mt-1">{testError[inst.id]}</p>
            )}
          </div>
        ))}
        {instances.length === 0 && (
          <p className="text-xs text-gray-600 py-1">No additional {INSTANCE_TYPE_LABEL[type]} instances</p>
        )}
      </div>
      <div className="flex gap-2 items-end">
        <input
          type="text"
          placeholder="Name (e.g. Sonarr 4K)"
          value={draft.name}
          onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
          className="input w-40"
        />
        <input
          type="url"
          placeholder="URL"
          value={draft.url}
          onChange={(e) => setDraft((p) => ({ ...p, url: e.target.value }))}
          className="input flex-1"
        />
        <input
          type="password"
          placeholder="API Key"
          value={draft.apiKey}
          onChange={(e) => setDraft((p) => ({ ...p, apiKey: e.target.value }))}
          className="input w-40"
        />
        <button
          onClick={add}
          disabled={!draft.name.trim() || !draft.url.trim()}
          className="bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
        >
          + Add
        </button>
      </div>
    </div>
  )
}

function MonitoredServersBlock({
  servers, onChange,
}: {
  servers: MonitoredServer[]
  onChange: (next: MonitoredServer[]) => void
}) {
  const [draft, setDraft] = useState<{ name: string; host: string; glancesPort: string; gpuPort: string; speedtestPort: string }>({
    name: '', host: '', glancesPort: '', gpuPort: '', speedtestPort: '',
  })

  const [dockerEdit, setDockerEdit] = useState<{ id: string; port: string; token: string } | null>(null)
  const [encodeEdit, setEncodeEdit] = useState<{ id: string; port: string; token: string; from: string; to: string } | null>(null)

  const add = () => {
    if (!draft.name.trim() || !draft.host.trim()) return
    const id = crypto.randomUUID()
    onChange([...servers, {
      id,
      name: draft.name.trim(),
      host: draft.host.trim(),
      glancesPort: draft.glancesPort ? Number(draft.glancesPort) : undefined,
      gpuPort: draft.gpuPort ? Number(draft.gpuPort) : undefined,
      speedtestPort: draft.speedtestPort ? Number(draft.speedtestPort) : undefined,
    }])
    setDraft({ name: '', host: '', glancesPort: '', gpuPort: '', speedtestPort: '' })
  }

  return (
    <div>
      <div className="space-y-2 mb-3">
        {servers.map((s) => (
          <div key={s.id} className="bg-gray-900 border border-gray-800 rounded-lg px-3 py-2 flex items-center gap-2">
            <span className="text-sm text-white shrink-0">{s.name}</span>
            <span className="text-xs text-gray-600 truncate flex-1 font-mono">
              {s.host}:{s.glancesPort ?? 61208}{s.gpuPort ? ` · GPU :${s.gpuPort}` : ''}{s.speedtestPort ? ` · Speedtest :${s.speedtestPort}` : ''}
              {s.dockerPort && s.dockerToken ? ` · Docker :${s.dockerPort}` : ''}
              {s.encodePort && s.encodeToken ? ` · Encode :${s.encodePort}` : ''}
            </span>
            <button
              onClick={() => setDockerEdit(dockerEdit?.id === s.id ? null : { id: s.id, port: s.dockerPort ? String(s.dockerPort) : '8767', token: s.dockerToken ?? '' })}
              className="text-xs text-gray-500 hover:text-white transition-colors shrink-0"
              title="Docker sidecar for this server's containers"
            >
              Docker
            </button>
            <button
              onClick={() => setEncodeEdit(encodeEdit?.id === s.id ? null : {
                id: s.id,
                port: s.encodePort ? String(s.encodePort) : '8768',
                token: s.encodeToken ?? '',
                from: s.encodePathFrom ?? '/data/media',
                to: s.encodePathTo ?? '/mnt/plex',
              })}
              className="text-xs text-gray-500 hover:text-white transition-colors shrink-0"
              title="GPU re-encode sidecar (Reclaim → Re-encode)"
            >
              Encode
            </button>
            <button
              onClick={() => onChange(servers.filter((x) => x.id !== s.id))}
              className="text-gray-600 hover:text-red-400 transition-colors shrink-0"
            >
              ✕
            </button>
          </div>
        ))}
        {dockerEdit && (
          <div className="bg-gray-900 border border-gray-800 rounded-lg px-3 py-2 flex gap-2 items-center flex-wrap">
            <span className="text-xs text-gray-500 shrink-0">
              Docker sidecar on {servers.find((x) => x.id === dockerEdit.id)?.name}
            </span>
            <input
              type="number"
              placeholder="Port (8767)"
              value={dockerEdit.port}
              onChange={(e) => setDockerEdit({ ...dockerEdit, port: e.target.value })}
              className="input w-28"
            />
            <input
              type="password"
              autoComplete="off"
              placeholder="Token (DOCKER_SIDECAR_TOKEN)"
              value={dockerEdit.token}
              onChange={(e) => setDockerEdit({ ...dockerEdit, token: e.target.value })}
              className="input flex-1 min-w-[12rem]"
            />
            <button
              onClick={() => {
                const port = dockerEdit.port ? Number(dockerEdit.port) : undefined
                const token = dockerEdit.token.trim() || undefined
                onChange(servers.map((x) => x.id === dockerEdit.id
                  ? { ...x, dockerPort: token ? port : undefined, dockerToken: token }
                  : x))
                setDockerEdit(null)
              }}
              className="bg-blue-600 hover:bg-blue-500 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors"
            >
              Set
            </button>
            <span className="text-[11px] text-gray-600 basis-full">Clear the token to stop showing this server's containers. Save settings afterwards.</span>
          </div>
        )}
        {encodeEdit && (
          <div className="bg-gray-900 border border-gray-800 rounded-lg px-3 py-2 flex gap-2 items-center flex-wrap">
            <span className="text-xs text-gray-500 shrink-0">
              Encode sidecar on {servers.find((x) => x.id === encodeEdit.id)?.name}
            </span>
            <input
              type="number"
              placeholder="Port (8768)"
              value={encodeEdit.port}
              onChange={(e) => setEncodeEdit({ ...encodeEdit, port: e.target.value })}
              className="input w-28"
            />
            <input
              type="password"
              autoComplete="off"
              placeholder="Token (ENCODE_SIDECAR_TOKEN)"
              value={encodeEdit.token}
              onChange={(e) => setEncodeEdit({ ...encodeEdit, token: e.target.value })}
              className="input flex-1 min-w-[12rem]"
            />
            <span className="text-[11px] text-gray-500 basis-full">
              Path mapping: Radarr/Sonarr path prefix → the same folder on this server
            </span>
            <input
              type="text"
              placeholder="/data/media"
              value={encodeEdit.from}
              onChange={(e) => setEncodeEdit({ ...encodeEdit, from: e.target.value })}
              className="input w-40 font-mono text-xs"
            />
            <span className="text-gray-600 text-xs">→</span>
            <input
              type="text"
              placeholder="/mnt/plex"
              value={encodeEdit.to}
              onChange={(e) => setEncodeEdit({ ...encodeEdit, to: e.target.value })}
              className="input w-40 font-mono text-xs"
            />
            <button
              onClick={() => {
                const port = encodeEdit.port ? Number(encodeEdit.port) : undefined
                const token = encodeEdit.token.trim() || undefined
                onChange(servers.map((x) => x.id === encodeEdit.id
                  ? {
                      ...x,
                      encodePort: token ? port : undefined,
                      encodeToken: token,
                      encodePathFrom: token ? encodeEdit.from.trim() || undefined : undefined,
                      encodePathTo: token ? encodeEdit.to.trim() || undefined : undefined,
                    }
                  : x))
                setEncodeEdit(null)
              }}
              className="bg-blue-600 hover:bg-blue-500 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors"
            >
              Set
            </button>
            <span className="text-[11px] text-gray-600 basis-full">Clear the token to turn re-encoding off. Save settings afterwards.</span>
          </div>
        )}
        {servers.length === 0 && (
          <p className="text-xs text-gray-600 py-1">No servers configured — the System page will be empty until you add one</p>
        )}
      </div>
      <div className="flex gap-2 items-end flex-wrap">
        <input
          type="text"
          placeholder="Name (e.g. Media Server)"
          value={draft.name}
          onChange={(e) => setDraft((p) => ({ ...p, name: e.target.value }))}
          className="input w-40"
        />
        <input
          type="text"
          placeholder="Host (e.g. 192.168.1.50)"
          value={draft.host}
          onChange={(e) => setDraft((p) => ({ ...p, host: e.target.value }))}
          className="input flex-1 min-w-[10rem]"
        />
        <input
          type="number"
          placeholder="Glances port (61208)"
          value={draft.glancesPort}
          onChange={(e) => setDraft((p) => ({ ...p, glancesPort: e.target.value }))}
          className="input w-36"
        />
        <input
          type="number"
          placeholder="GPU port (optional)"
          value={draft.gpuPort}
          onChange={(e) => setDraft((p) => ({ ...p, gpuPort: e.target.value }))}
          className="input w-36"
        />
        <input
          type="number"
          placeholder="Speedtest port (optional)"
          value={draft.speedtestPort}
          onChange={(e) => setDraft((p) => ({ ...p, speedtestPort: e.target.value }))}
          className="input w-40"
        />
        <button
          onClick={add}
          disabled={!draft.name.trim() || !draft.host.trim()}
          className="bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white px-3 py-2 rounded-lg text-sm font-medium transition-colors whitespace-nowrap"
        >
          + Add
        </button>
      </div>
    </div>
  )
}
