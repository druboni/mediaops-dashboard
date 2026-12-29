import { Link, useLocation } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import api from '../services/api'
import { useConfig } from '../store/config'
import { useAuth } from '../store/auth'
import type { ServiceName, QuickLink } from '../types'
import {
  Activity, BarChart3, CalendarClock, CalendarDays, Captions, Clapperboard, Crosshair, Download, ExternalLink, Film,
  Headphones, History, Inbox, LayoutDashboard, Library, ListMusic, LogOut, Music, Radar, Recycle,
  ScrollText, Search, Server, Settings, SlidersHorizontal, Target, Tv, type LucideIcon,
} from 'lucide-react'

declare const __APP_VERSION__: string

type BadgeKey = 'activeDownloads' | 'pendingRequests' | 'openIssues' | 'failingIndexers' | 'musicAttention' | 'audiobookAttention'

interface NavItem {
  label: string
  path: string
  service?: ServiceName
  anyOf?: ServiceName[]
  /** Count badges this nav entry can carry — lets you tell from any page
   * whether something's actively happening without opening it. Each is only
   * shown once its count is above zero. */
  badges?: BadgeKey[]
}

interface NavSection {
  label: string
  items: NavItem[]
}

// One icon per page, keyed by route.
const ICONS: Record<string, LucideIcon> = {
  '/': LayoutDashboard,
  '/calendar': CalendarDays,
  '/movies': Film,
  '/tv': Tv,
  '/music': Music,
  '/plex': Library,
  '/subtitles': Captions,
  '/requests': Inbox,
  '/requests/music': ListMusic,
  '/requests/audiobooks': Headphones,
  '/downloads': Download,
  '/indexers': Radar,
  '/arr-manage': SlidersHorizontal,
  '/wanted': Target,
  '/scheduled': CalendarClock,
  '/reclaim': Recycle,
  '/history': History,
  '/stats': BarChart3,
  '/hunt': Crosshair,
  '/activity': Activity,
  '/search': Search,
  '/system': Server,
  '/settings': Settings,
  '/logs': ScrollText,
}

type RequesterStats = { counts?: { pending?: number; failed?: number }; stages?: { stuck?: number; missing?: number } }

// Requests that need you: pending, failed, stuck (and, for audiobooks, not found
// yet). The same set as the page's "Needs attention" tab; plain searching isn't counted.
function requesterAttention(r: RequesterStats | { error: string } | null | undefined) {
  if (!r || 'error' in r) return 0
  return (r.counts?.pending ?? 0) + (r.counts?.failed ?? 0) + (r.stages?.stuck ?? 0) + (r.stages?.missing ?? 0)
}

const NAV_SECTIONS: NavSection[] = [
  {
    label: 'Media',
    items: [
      { label: 'Calendar',     path: '/calendar',   anyOf: ['sonarr', 'radarr'] },
      { label: 'Movies',       path: '/movies',     service: 'radarr' },
      { label: 'TV Shows',     path: '/tv',         service: 'sonarr' },
      { label: 'Music',        path: '/music',      service: 'lidarr' },
      { label: 'Plex Library', path: '/plex',       service: 'plex' },
      { label: 'Subtitles',    path: '/subtitles',  service: 'bazarr' },
    ],
  },
  {
    label: 'Requests',
    items: [
      { label: 'Requests', path: '/requests', service: 'overseerr', badges: ['pendingRequests', 'openIssues'] },
      { label: 'Music Requests', path: '/requests/music', service: 'plexampRequester', badges: ['musicAttention'] },
      { label: 'Audiobook Requests', path: '/requests/audiobooks', service: 'audiobookRequester', badges: ['audiobookAttention'] },
    ],
  },
  {
    label: 'Downloads',
    items: [
      { label: 'Downloads', path: '/downloads', anyOf: ['qbittorrent', 'qbittorrentMam', 'nzbget', 'nzbgetMusic'], badges: ['activeDownloads'] },
    ],
  },
  {
    label: 'Indexers',
    items: [
      { label: 'Indexers', path: '/indexers', anyOf: ['prowlarr', 'jackett'], badges: ['failingIndexers'] },
    ],
  },
  {
    label: 'Utilities',
    items: [
      { label: 'Sonarr / Radarr / Lidarr', path: '/arr-manage', anyOf: ['sonarr', 'radarr', 'lidarr'] },
      { label: 'Wanted',    path: '/wanted',   anyOf: ['radarr', 'sonarr'] },
      { label: 'Scheduled', path: '/scheduled', service: 'radarr' },
      { label: 'Reclaim',   path: '/reclaim',  anyOf: ['radarr', 'sonarr'] },
      { label: 'History',   path: '/history',  anyOf: ['radarr', 'sonarr', 'lidarr'] },
      { label: 'Stats',     path: '/stats',    service: 'tautulli' },
      { label: 'Hunt',      path: '/hunt',     service: 'huntarr' },
      { label: 'Activity',  path: '/activity', anyOf: ['sonarr', 'radarr', 'lidarr', 'bazarr'] },
    ],
  },
]

interface SidebarProps {
  open: boolean
  onClose: () => void
}

export default function Sidebar({ open, onClose }: SidebarProps) {
  const { enabledServices, config } = useConfig()
  const { logout } = useAuth()
  const location = useLocation()

  const isVisible = (item: NavItem) => {
    if (item.service) return enabledServices.includes(item.service)
    if (item.anyOf) return item.anyOf.some((s) => enabledServices.includes(s))
    return true
  }

  const isActive = (path: string) => location.pathname === path

  // Reuses the same 'dashboard' query key the Dashboard page itself polls —
  // when that page is open, this just reads its cache; when it isn't, this
  // query key still exists on every page (the sidebar is mounted everywhere),
  // so navigating around the app keeps the counts current without the sidebar
  // running its own continuous poll on top of the page's.
  const { data: dashboard } = useQuery<{
    stats?: { pendingRequests: number | null; openIssues: number | null }
    musicRequests?: RequesterStats | { error: string } | null
    audiobooks?: { requests?: RequesterStats | { error: string } | null } | null
    downloads?: {
      qbittorrent: { active: number } | null
      qbittorrentMam?: { active: number } | null
      nzbget: { active: number } | null
      nzbgetMusic: { active: number } | null
    }
  }>({
    queryKey: ['dashboard'],
    queryFn: async () => (await api.get('/dashboard')).data,
    enabled: (['overseerr', 'qbittorrent', 'qbittorrentMam', 'nzbget', 'nzbgetMusic', 'plexampRequester', 'audiobookRequester'] as const).some((s) => enabledServices.includes(s)),
    staleTime: 30_000,
  })

  // Indexer failures aren't on the dashboard payload — they live on /api/health,
  // which Dashboard.tsx also queries under the same key, so this is the same
  // reuse-the-cache trick as above rather than a second independent poll.
  const { data: health } = useQuery<{ indexerStatus: unknown[] }>({
    queryKey: ['health'],
    queryFn: async () => (await api.get('/health')).data,
    enabled: enabledServices.includes('prowlarr'),
    staleTime: 60_000,
  })

  const badgeCounts: Record<BadgeKey, number> = {
    activeDownloads: (dashboard?.downloads?.qbittorrent?.active ?? 0) + (dashboard?.downloads?.nzbget?.active ?? 0)
      + (dashboard?.downloads?.nzbgetMusic?.active ?? 0) + (dashboard?.downloads?.qbittorrentMam?.active ?? 0),
    pendingRequests: dashboard?.stats?.pendingRequests ?? 0,
    openIssues: dashboard?.stats?.openIssues ?? 0,
    failingIndexers: health?.indexerStatus?.length ?? 0,
    musicAttention: requesterAttention(dashboard?.musicRequests),
    audiobookAttention: requesterAttention(dashboard?.audiobooks?.requests),
  }

  const BADGE_TONE: Record<BadgeKey, 'red' | 'amber' | 'blue'> = {
    activeDownloads: 'blue',   // informational — things are moving, not a problem
    pendingRequests: 'amber',  // needs a decision from you
    openIssues: 'red',         // someone reported something broken
    failingIndexers: 'red',    // an indexer stopped working
    musicAttention: 'amber',   // pending, failed or stuck music requests
    audiobookAttention: 'amber',
  }

  const BADGE_LABEL: Record<BadgeKey, string> = {
    activeDownloads: 'active download',
    pendingRequests: 'pending request',
    openIssues: 'open issue',
    failingIndexers: 'failing indexer',
    musicAttention: 'request needing attention',
    audiobookAttention: 'request needing attention',
  }

  const badgesFor = (item: NavItem): Badge[] =>
    (item.badges ?? [])
      .map((key) => ({ key, value: badgeCounts[key] }))
      .filter((b) => b.value > 0)
      .map((b) => ({
        value: b.value,
        tone: BADGE_TONE[b.key],
        title: `${b.value} ${BADGE_LABEL[b.key]}${b.value === 1 ? '' : 's'}`,
      }))

  const links: QuickLink[] = config?.links ?? []

  return (
    <aside
      className={`
        app-sidebar w-60 bg-gray-900 border-r border-gray-800 flex flex-col h-screen fixed left-0 top-0 z-50
        transition-transform duration-200 ease-in-out
        ${open ? 'translate-x-0' : '-translate-x-full'}
        lg:translate-x-0
      `}
    >
      <div className="px-4 pt-5 pb-4">
        <div className="flex items-center gap-2.5">
          <span className="app-logo grid place-items-center w-8 h-8 rounded-lg bg-blue-600 text-white shrink-0">
            <Clapperboard className="w-[18px] h-[18px]" strokeWidth={2} />
          </span>
          <div className="min-w-0">
            <div className="flex items-baseline gap-1.5">
              <span className="text-white font-semibold text-[15px] tracking-tight">MediaOps</span>
              <span className="text-gray-500 text-[10px] tabular-nums">v{__APP_VERSION__}</span>
            </div>
            <p className="text-gray-500 text-[11px] leading-tight">developed by Brian</p>
          </div>
        </div>

        <Link
          to="/search"
          onClick={onClose}
          className={`app-search mt-4 flex items-center gap-2 w-full rounded-lg border px-3 py-2 text-sm transition-colors ${
            isActive('/search')
              ? 'border-blue-500/60 bg-gray-800 text-white'
              : 'border-gray-800 bg-gray-950/60 text-gray-500 hover:text-gray-300 hover:border-gray-700'
          }`}
        >
          <Search className="w-4 h-4 shrink-0" />
          <span>Search…</span>
        </Link>
      </div>

      <nav className="flex-1 overflow-y-auto pb-3">
        <NavLink path="/" label="Dashboard" active={isActive('/')} onNavigate={onClose} />

        {NAV_SECTIONS.map((section) => {
          const visible = section.items.filter(isVisible)
          if (!visible.length) return null
          return (
            <div key={section.label} className="mt-3">
              <p className="px-5 pb-1 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">
                {section.label}
              </p>
              {visible.map((item) => (
                <NavLink
                  key={item.path}
                  path={item.path}
                  label={item.label}
                  active={isActive(item.path)}
                  badges={badgesFor(item)}
                  onNavigate={onClose}
                />
              ))}
            </div>
          )
        })}

        {/* Custom quick links */}
        {links.length > 0 && (
          <div className="mt-3">
            <p className="px-5 pb-1 text-[11px] font-semibold text-gray-500 uppercase tracking-wider">Links</p>
            {links.map((link) => (
              <a
                key={link.url}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={onClose}
                className="mx-2 flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm text-gray-400 hover:text-white hover:bg-gray-800 transition-colors"
              >
                <ExternalLink className="w-4 h-4 shrink-0 opacity-70" />
                <span className="truncate">{link.label}</span>
              </a>
            ))}
          </div>
        )}
      </nav>

      <div className="border-t border-gray-800 px-3 py-2.5 flex items-center gap-1">
        <IconLink path="/system"   label="System"   Icon={Server}     active={isActive('/system')}   onNavigate={onClose} />
        <IconLink path="/settings" label="Settings" Icon={Settings}   active={isActive('/settings')} onNavigate={onClose} />
        <IconLink path="/logs"     label="Logs"     Icon={ScrollText} active={isActive('/logs')}     onNavigate={onClose} />
        <button
          onClick={logout}
          title="Sign out"
          aria-label="Sign out"
          className="ml-auto grid place-items-center w-9 h-9 rounded-lg text-gray-400 hover:text-white hover:bg-gray-800 transition-colors"
        >
          <LogOut className="w-[18px] h-[18px]" />
        </button>
      </div>
    </aside>
  )
}

interface Badge {
  value: number
  tone: 'red' | 'amber' | 'blue'
  title: string
}

const BADGE_TONE_CLASS: Record<Badge['tone'], string> = {
  red: 'bg-red-900/70 text-red-300',
  amber: 'bg-amber-900/60 text-amber-300',
  blue: 'bg-blue-900/60 text-blue-300',
}

function NavLink({
  path, label, active, badges, onNavigate,
}: {
  path: string
  label: string
  active: boolean
  badges?: Badge[]
  onNavigate: () => void
}) {
  const Icon = ICONS[path]
  return (
    <Link
      to={path}
      onClick={onNavigate}
      className={`mx-2 flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-sm transition-colors ${
        active ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white hover:bg-gray-800'
      }`}
    >
      {Icon && <Icon className="nav-icon w-4 h-4 shrink-0" strokeWidth={active ? 2.2 : 1.8} />}
      <span className="truncate flex-1">{label}</span>
      {badges && badges.length > 0 && (
        <span className="flex items-center gap-1 shrink-0">
          {badges.map((b, i) => (
            <span
              key={i}
              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full tabular-nums ${BADGE_TONE_CLASS[b.tone]}`}
              title={b.title}
            >
              {b.value}
            </span>
          ))}
        </span>
      )}
    </Link>
  )
}

/** Compact icon button for the footer row (System, Settings, Logs). */
function IconLink({
  path, label, Icon, active, onNavigate,
}: {
  path: string
  label: string
  Icon: LucideIcon
  active: boolean
  onNavigate: () => void
}) {
  return (
    <Link
      to={path}
      onClick={onNavigate}
      title={label}
      aria-label={label}
      className={`grid place-items-center w-9 h-9 rounded-lg transition-colors ${
        active ? 'bg-gray-800 text-white ring-1 ring-inset ring-blue-500/50' : 'text-gray-400 hover:text-white hover:bg-gray-800'
      }`}
    >
      <Icon className="w-[18px] h-[18px]" />
    </Link>
  )
}
