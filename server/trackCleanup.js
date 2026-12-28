import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { getConfig } from './routes/config.js'
import { addLog } from './logBuffer.js'
import { reclaimTargets } from './routes/media.js'
import { CODES } from './routes/language.js'
import { encoderServer, sidecar, mapPath, arrRescan, plexScan } from './encode.js'
import { fileCheckEnabled, checkImport } from './fileCheck.js'

// Language clean-up on import. Sonarr/Radarr already post every import to
// /api/webhooks/media/:secret; each imported file is queued here and sent to the
// encode sidecar's POST /tracks, which remuxes it keeping English audio plus the
// title's original language (so anime and foreign films keep theirs) and English
// subtitles, with English audio as the default. Nothing is re-encoded. After a
// change the *arr and Plex rescan the file.
//
// A title whose original language isn't in CODES is left alone rather than risk
// stripping the only audio it has. The file check (server/fileCheck.js) runs first
// on the same queue, and a file it finds broken isn't cleaned: a remux would write
// a fresh header and hide the damage. On/off lives in track-cleanup.json next to
// config.json (on by default), so saving Settings can't reset it.

const __dirname = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = process.env.CONFIG_PATH ? dirname(process.env.CONFIG_PATH) : join(__dirname, '../config')
const SETTINGS_PATH = join(CONFIG_DIR, 'track-cleanup.json')

// Let the *arr finish its own post-import work (rename, mediainfo) first.
const START_DELAY_MS = 20_000
const REMUX_TIMEOUT_MS = 60 * 60_000
const KEEP_RECENT = 30

const trim = (u) => String(u || '').replace(/\/$/, '')

export function trackCleanupEnabled() {
  try { return JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')).enabled !== false } catch { return true }
}

export function setTrackCleanup(enabled) {
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true })
  writeFileSync(SETTINGS_PATH, JSON.stringify({ enabled: !!enabled }, null, 2))
}

/** Audio languages to keep for a title: English plus its original language; null = unknown, leave the file alone. */
export function keepCodes(originalLanguage) {
  const name = originalLanguage?.name ?? originalLanguage
  if (!name || name === 'English') return [...CODES.English]
  const codes = CODES[name]
  return codes ? [...new Set([...CODES.English, ...codes])] : null
}

/** The files a Sonarr/Radarr "Download" webhook imported → [{ kind, arrId, arrPath, label }]. */
export function importedFiles(body) {
  if (body?.eventType !== 'Download') return []
  const join2 = (dir, rel) => (dir && rel ? `${trim(dir)}/${rel}` : null)
  if (body.movie) {
    const f = body.movieFile ?? {}
    const arrPath = f.path || join2(body.movie.folderPath, f.relativePath)
    const label = `${body.movie.title ?? 'Movie'}${body.movie.year ? ` (${body.movie.year})` : ''}`
    return arrPath ? [{ kind: 'movie', arrId: body.movie.id, arrPath, label }] : []
  }
  if (body.series) {
    const files = body.episodeFiles?.length ? body.episodeFiles : body.episodeFile ? [body.episodeFile] : []
    return files
      .map((f) => ({ f, arrPath: f.path || join2(body.series.path, f.relativePath) }))
      .filter((x) => x.arrPath)
      .map(({ arrPath }) => ({ kind: 'series', arrId: body.series.id, arrPath, label: `${body.series.title ?? 'Show'} · ${arrPath.split('/').pop()}` }))
  }
  return []
}

const queue = []
const recent = []
let working = false

export function recentTrackCleanups() {
  return [...recent].reverse()
}

function remember(entry) {
  recent.push({ ...entry, at: Date.now() })
  if (recent.length > KEEP_RECENT) recent.shift()
}

/** Queue a webhook's imported files for the file check and the language clean-up. */
export function queueImport(body) {
  if (!trackCleanupEnabled() && !fileCheckEnabled()) return
  const files = importedFiles(body)
  if (!files.length) return
  setTimeout(() => {
    for (const f of files) if (!queue.some((q) => q.arrPath === f.arrPath)) queue.push(f)
    drain()
  }, START_DELAY_MS)
}

/** The instance that owns this title, and the title (for its original language). */
async function findTitle(config, item) {
  for (const target of reclaimTargets(config).filter((t) => t.kind === item.kind)) {
    const res = await fetch(`${trim(target.svc.url)}/api/v3/${item.kind === 'movie' ? 'movie' : 'series'}/${item.arrId}`, {
      headers: { 'X-Api-Key': target.svc.apiKey }, signal: AbortSignal.timeout(15000),
    }).catch(() => null)
    if (!res?.ok) continue
    const title = await res.json()
    if (title.path && (item.arrPath === title.path || item.arrPath.startsWith(`${trim(title.path)}/`))) return { target, title }
  }
  return null
}

async function handleOne(item) {
  const config = await getConfig()
  const server = encoderServer(config)
  if (!server) return
  const found = await findTitle(config, item)
  if (fileCheckEnabled()) {
    const verdict = await checkImport(item, server, found?.title.runtime)
    if (verdict === 'bad') return
  }
  if (!trackCleanupEnabled()) return
  if (!found) throw new Error('not found in Sonarr/Radarr')
  const audio = keepCodes(found.title.originalLanguage)
  if (!audio) {
    addLog('info', `[tracks] ${item.label}: original language ${found.title.originalLanguage?.name ?? '?'} unknown, left alone`, { service: 'system' })
    remember({ label: item.label, status: 'skipped', reason: 'unknown original language' })
    return
  }
  const path = mapPath(item.arrPath, server)
  const r = await sidecar(server, '/tracks', { method: 'POST', body: { path, audio, subs: [...CODES.English] }, timeout: REMUX_TIMEOUT_MS })
  if (r?.status !== 'done') {
    remember({ label: item.label, status: 'skipped', reason: r?.reason ?? 'no change' })
    return
  }
  const gone = [...r.removed.audio.map((l) => `${l} audio`), ...r.removed.subs.map((l) => `${l} subs`)]
  const counts = Object.entries(gone.reduce((a, g) => ((a[g] = (a[g] ?? 0) + 1), a), {})).map(([g, n]) => (n > 1 ? `${n}× ${g}` : g))
  addLog('info', `[tracks] ${item.label}: removed ${counts.join(', ') || 'nothing'}; ${r.defaultAudio} audio is the default`, { service: 'system' })
  remember({ label: item.label, status: 'done', removed: counts, saved: (r.origSize ?? 0) - (r.newSize ?? 0) })
  try {
    await arrRescan(config, { proxyBase: found.target.proxyBase, arrId: item.arrId })
    await plexScan(config, path)
  } catch (err) {
    addLog('warn', `[tracks] rescan after ${item.label} failed: ${err.message}`, { service: 'system' })
  }
}

async function drain() {
  if (working) return
  working = true
  try {
    while (queue.length) {
      const item = queue.shift()
      try {
        await handleOne(item)
      } catch (err) {
        addLog('warn', `[tracks] ${item.label}: ${err.message}`, { service: 'system' })
        remember({ label: item.label, status: 'failed', reason: err.message })
      }
    }
  } finally {
    working = false
  }
}
