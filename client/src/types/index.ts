export type ServiceName =
  | 'plex'
  | 'sonarr'
  | 'radarr'
  | 'lidarr'
  | 'bazarr'
  | 'overseerr'
  | 'prowlarr'
  | 'jackett'
  | 'qbittorrent'
  | 'nzbget'
  | 'nzbgetMusic'
  | 'qbittorrentMam'
  | 'listenarr'
  | 'listenarrMam'
  | 'audiobookshelf'
  | 'audiobookRequester'
  | 'audiobookshelfDemo'
  | 'homeshelfWeb'
  | 'plexampRequester'
  | 'wizarr'
  | 'mylar'
  | 'komga'
  | 'slskd'
  | 'soularr'
  | 'huntarr'
  | 'requestrr'
  | 'tautulli'

export interface ServiceConfig {
  enabled: boolean
  url: string
  apiKey: string
}

export interface QuickLink {
  label: string
  url: string
}

export interface NotificationsConfig {
  discordWebhookUrl: string
  mediaAddedEnabled: boolean
  issueReportedEnabled: boolean
  webhookSecret: string
  ntfyEnabled: boolean
  ntfyUrl: string
  pushoverEnabled: boolean
  pushoverUserKey: string
  pushoverApiToken: string
  telegramEnabled: boolean
  telegramBotToken: string
  telegramChatId: string
}

export type ArrInstanceType = 'sonarr' | 'radarr' | 'lidarr'

export interface ArrInstance {
  id: string
  name: string
  url: string
  apiKey: string
}

export interface MonitoredServer {
  id: string
  name: string
  host: string
  glancesPort?: number
  gpuPort?: number
  speedtestPort?: number
  dockerPort?: number
  dockerToken?: string
  // scripts/encode-sidecar.py: GPU re-encode from Reclaim. The path mapping turns
  // a Radarr/Sonarr path (/data/media/...) into the encode server's (/mnt/plex/...).
  encodePort?: number
  encodeToken?: string
  encodePathFrom?: string
  encodePathTo?: string
}

export interface SpeedtestResult {
  download: number
  upload: number
  ping: number
  server?: string
  isp?: string
}

export interface PublicCalendarConfig {
  /** Master switch — off disables both the link and the container token. */
  enabled: boolean
  /** In the /share/calendar/<secret> link. Server-generated; only changed via regenerate. */
  secret: string
  /** Sent by the standalone calendar container. Server-generated; only changed via regenerate. */
  feedToken: string
}

export interface Config {
  services: Record<ServiceName, ServiceConfig>
  links?: QuickLink[]
  adminPasswordHash?: string
  autoDeleteAfterImport?: boolean
  replaceDeadTorrents?: boolean
  removeBadFiles?: boolean
  checkContainerUpdates?: boolean
  notifications?: NotificationsConfig
  additionalInstances?: Record<ArrInstanceType, ArrInstance[]>
  monitoredServers?: MonitoredServer[]
  publicCalendar?: PublicCalendarConfig
}
