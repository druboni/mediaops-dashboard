// Comics: Mylar3 (the PanelDrop build) for getting issues, Komga for reading them.
//
// PanelDrop's /api wants two things on every call: Mylar's shared API key
// (?apikey=) and a PanelDrop session token (?token=) from cmd=login. So the
// Settings card stores "apikey:username:password" in the service's apiKey
// field. With only the API key, MediaOps can still tell whether Mylar is up,
// but it can't read the wanted list or the download history.
//
// Komga's /actuator/health needs no login. Everything else (counts, recent
// books, the trash) needs a Komga API key (Komga → Account → API Keys).

import { dockerApiGet } from './routes/system.js'

async function fetchJson(url, options = {}, timeout = 10_000) {
  try {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) })
    const text = await res.text()
    let data = null
    try { data = JSON.parse(text) } catch { /* not JSON */ }
    if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}`, data }
    if (data === null) return { ok: false, error: 'Not an API response — check the URL' }
    return { ok: true, data }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

// ── Mylar / PanelDrop ───────────────────────────────────────────────────

/** "apikey:username:password". The API key is 32 hex characters, so it never holds a colon. */
export function parseMylarKey(raw) {
  const parts = String(raw || '').split(':')
  return { apiKey: parts[0] || '', username: parts[1] || '', password: parts.slice(2).join(':') }
}

// One session per Mylar URL + user, reused until PanelDrop says it's gone
// (sessions last 30 days). Logging in on every 30-second dashboard poll
// would fill PanelDrop's sessions table.
const sessions = new Map()

async function mylarRaw(url, apiKey, cmd, params = {}, timeout) {
  const qs = new URLSearchParams({ apikey: apiKey, cmd, ...params })
  return fetchJson(`${url}/api?${qs}`, {}, timeout)
}

const mylarError = (data) => (data && data.success === false ? data.error?.message || 'Request failed' : null)

async function mylarLogin(url, creds) {
  const r = await mylarRaw(url, creds.apiKey, 'login', { username: creds.username, password: creds.password })
  if (!r.ok) throw new Error(r.error)
  const err = mylarError(r.data)
  if (err) throw new Error(err === 'Incorrect username or password' ? 'PanelDrop login rejected — check the username and password' : err)
  if (r.data.data?.must_change_password) throw new Error('This PanelDrop account must set a new password first — log in to PanelDrop once')
  return r.data.data.token
}

/** Calls a PanelDrop command with a session, logging in again once if the session has expired. */
async function mylarCall(url, creds, cmd, params = {}, timeout) {
  const sessionKey = `${url}|${creds.username}`
  for (let attempt = 0; attempt < 2; attempt++) {
    let token = sessions.get(sessionKey)
    if (!token) {
      token = await mylarLogin(url, creds)
      sessions.set(sessionKey, token)
    }
    const r = await mylarRaw(url, creds.apiKey, cmd, { ...params, token }, timeout)
    if (!r.ok) throw new Error(r.error)
    if (r.data?.success === false && r.data.error?.code === 401) {
      sessions.delete(sessionKey)
      continue
    }
    const err = mylarError(r.data)
    if (err) throw new Error(err)
    return r.data
  }
  throw new Error('PanelDrop session could not be renewed')
}

/** For the Settings "Test" button. */
export async function testMylar(url, raw) {
  const creds = parseMylarKey(raw)
  if (!creds.apiKey) return { ok: false, error: 'Enter the Mylar API key (Mylar → Settings → Web Interface)' }
  if (!creds.username || !creds.password) {
    // No login: check the API key alone. A good key gets "Not logged in".
    const r = await mylarRaw(url, creds.apiKey, 'getVersion')
    if (!r.ok) return { ok: false, error: r.error }
    const err = mylarError(r.data)
    if (err === 'Not logged in') return { ok: true, note: 'API key OK. Add a PanelDrop login to see wanted issues and downloads.' }
    return err ? { ok: false, error: err } : { ok: true }
  }
  try {
    sessions.delete(`${url}|${creds.username}`)
    await mylarCall(url, creds, 'getVersion')
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err.message }
  }
}

/**
 * Dashboard health dot. /api answers every request with JSON, even one with
 * no API key, so a JSON reply means Mylar is running. The version is the
 * Mylar release from the container image label when MediaOps can see it.
 */
export async function getMylarHealth(url, imageVersionPromise) {
  const r = await fetchJson(`${url}/api?cmd=getVersion`)
  if (!r.ok) return { health: { ok: false, error: r.error } }
  const version = await imageVersionPromise.catch(() => null)
  return { health: { ok: true, ...(version ? { version } : {}) } }
}

// Mylar writes history times as local wall-clock time with no zone ("2026-12-03
// 08:08:06" in Mylar's TZ), while this container runs in UTC. Read Mylar's TZ
// from its container (same Docker host) and convert; without it, assume ours.
let mylarZone
async function getMylarZone() {
  if (mylarZone !== undefined) return mylarZone
  try {
    const c = await dockerApiGet(null, '/containers/mylar3/json')
    const tz = (c?.Config?.Env ?? []).find((e) => e.startsWith('TZ='))?.slice(3) || null
    if (tz) new Intl.DateTimeFormat('en-US', { timeZone: tz }) // throws on an unknown zone
    mylarZone = tz
  } catch {
    mylarZone = null
  }
  return mylarZone
}

function zoneOffsetMs(ts, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(ts).map((x) => [x.type, x.value]))
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ts / 1000) * 1000
}

/** "YYYY-MM-DD HH:MM:SS" in zone tz → epoch ms. */
export function localToEpoch(naive, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(naive || ''))
  if (!m) return NaN
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  if (!tz) return new Date(wall).getTime() + new Date(wall).getTimezoneOffset() * 60_000
  const first = wall - zoneOffsetMs(wall, tz)
  // Second pass gets the offset right on the days clocks change.
  return wall - zoneOffsetMs(first, tz)
}

// Mylar queues that should always be running. The others (DDL, JD2,
// AUTO-SNATCHER) report is_alive null when that feature is off.
const REQUIRED_QUEUES = ['SEARCH-QUEUE', 'POST-PROCESS-QUEUE', 'AUTO-COMPLETE-NZB']

const DAY = 86_400_000

async function getMylarStats(url, raw) {
  const creds = parseMylarKey(raw)
  if (!creds.username || !creds.password) return null
  try {
    const [index, wanted, history, activity, stranded, tz] = await Promise.all([
      mylarCall(url, creds, 'getIndex', {}, 20_000),
      mylarCall(url, creds, 'getWanted', {}, 20_000),
      mylarCall(url, creds, 'getHistory', {}, 20_000),
      mylarCall(url, creds, 'getActivity', {}, 20_000).catch(() => null),
      // Admin only; a viewer account just doesn't get this part.
      mylarCall(url, creds, 'getStrandedDownloads', {}, 20_000).catch(() => null),
      getMylarZone(),
    ])
    const series = Array.isArray(index?.data) ? index.data : []
    const wantedIssues = [...(wanted?.issues ?? []), ...(wanted?.annuals ?? [])]
    const hist = Array.isArray(history?.data) ? history.data : Array.isArray(history) ? history : []
    const when = (h) => localToEpoch(h.DateAdded, tz)
    const processed = hist.filter((h) => h.Status === 'Post-Processed')
    const now = Date.now()
    const queues = activity?.data?.queues ?? []
    const stoppedQueues = queues.filter((q) => REQUIRED_QUEUES.includes(q.name) && q.is_alive === false).map((q) => q.name)
    const strandedItems = stranded?.data?.items ?? null

    return {
      series: series.length,
      pausedSeries: series.filter((s) => s.status && s.status !== 'Active').length,
      wanted: wantedIssues.map((i) => ({
        series: i.SeriesName || i.ComicName,
        issue: i.Issue_Number,
        year: i.ComicYear || null,
        // Mylar writes 0000-00-00 when the date is unknown.
        date: [i.DigitalDate, i.ReleaseDate, i.IssueDate].find((d) => d && !d.startsWith('0000')) || null,
      })),
      grabbedDay: processed.filter((h) => now - when(h) < DAY).length,
      grabbedWeek: processed.filter((h) => now - when(h) < 7 * DAY).length,
      recent: processed.slice(0, 10).filter((h) => !Number.isNaN(when(h))).map((h) => ({ series: h.ComicName, issue: h.Issue_Number, date: new Date(when(h)).toISOString() })),
      // Snatched in the last 2 days but not post-processed since: still downloading or stuck.
      snatchedPending: (() => {
        const done = new Set(processed.map((h) => h.IssueID))
        const seen = new Set()
        return hist.filter((h) => {
          if (h.Status !== 'Snatched' || done.has(h.IssueID) || seen.has(h.IssueID) || now - when(h) > 2 * DAY) return false
          seen.add(h.IssueID)
          return true
        }).length
      })(),
      stoppedQueues,
      stranded: strandedItems ? strandedItems.length : null,
    }
  } catch (err) {
    return { error: err.message }
  }
}

// ── Komga ───────────────────────────────────────────────────────────────

export async function getKomgaHealth(url, key) {
  const r = await fetchJson(`${url}/actuator/health`)
  if (!r.ok) return { health: { ok: false, error: r.error } }
  if (r.data?.status !== 'UP') return { health: { ok: false, error: `Komga reports ${r.data?.status ?? 'unknown'}` } }
  let version = null
  if (key) {
    const info = await fetchJson(`${url}/actuator/info`, { headers: { 'X-API-Key': key } })
    version = info.ok ? info.data?.build?.version ?? null : null
  }
  if (!version) version = await komgaDocsVersion(url)
  return { health: { ok: true, ...(version ? { version } : {}) } }
}

// Without an API key, the version still shows in Komga's public OpenAPI
// document (/v3/api-docs, info.version). It's a few hundred KB, so fetch it
// at most every 6 hours, and again soon after a failure.
const docsVersions = new Map()
async function komgaDocsVersion(url) {
  const hit = docsVersions.get(url)
  if (hit && Date.now() < hit.until) return hit.version
  const r = await fetchJson(`${url}/v3/api-docs`, {}, 15_000)
  const version = r.ok && typeof r.data?.info?.version === 'string' ? r.data.info.version : null
  docsVersions.set(url, { version, until: Date.now() + (version ? 6 * 3_600_000 : 300_000) })
  return version
}

async function getKomgaStats(url, key) {
  if (!key) return null
  const h = { 'X-API-Key': key, 'Content-Type': 'application/json' }
  const count = async (path, condition) => {
    const r = condition
      ? await fetchJson(`${url}${path}?size=1`, { method: 'POST', headers: h, body: JSON.stringify({ condition }) })
      : await fetchJson(`${url}${path}?size=1`, { headers: h })
    return r.ok && typeof r.data?.totalElements === 'number' ? r.data.totalElements : null
  }
  const [libs, series, books, errored, unsupported, trash, latest] = await Promise.all([
    fetchJson(`${url}/api/v1/libraries`, { headers: h }),
    count('/api/v1/series'),
    count('/api/v1/books'),
    count('/api/v1/books/list', { mediaStatus: { operator: 'is', value: 'ERROR' } }),
    count('/api/v1/books/list', { mediaStatus: { operator: 'is', value: 'UNSUPPORTED' } }),
    count('/api/v1/books/list', { deleted: { operator: 'isTrue' } }),
    fetchJson(`${url}/api/v1/books/latest?size=10`, { headers: h }),
  ])
  if (!libs.ok) return { error: libs.status === 401 ? 'Komga API key rejected — make a new one in Komga → Account → API Keys' : libs.error }
  return {
    libraries: (libs.data ?? []).map((l) => ({ id: l.id, name: l.name, unavailable: !!l.unavailable })),
    series,
    books,
    broken: errored == null && unsupported == null ? null : (errored ?? 0) + (unsupported ?? 0),
    trash,
    recent: latest.ok ? (latest.data?.content ?? []).map((b) => ({
      series: b.seriesTitle,
      title: b.metadata?.title || b.name,
      number: b.metadata?.number ?? null,
      date: b.created,
    })) : [],
  }
}

/** The Dashboard's Comics section, or null when neither app is set up. */
export async function getComics(on, at) {
  const [mylar, komga] = await Promise.all([
    on('mylar') ? getMylarStats(at('mylar').url, at('mylar').key) : null,
    on('komga') ? getKomgaStats(at('komga').url, at('komga').key) : null,
  ])
  if (!mylar && !komga) return null
  return { mylar, komga, panelUrl: on('mylar') ? `${at('mylar').url}/panel/` : null, komgaUrl: on('komga') ? at('komga').url : null }
}
