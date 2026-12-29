import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { randomUUID } from 'crypto'
import { getConfig } from './routes/config.js'
import { addLog } from './logBuffer.js'
import { sendAlert } from './notify.js'

// Scheduled tasks: things MediaOps does at a time you pick. The one type so far
// is a release check: search Radarr's indexers for a movie and send what was
// found to every notification channel. It only ever searches (GET /release, the
// interactive search list); it never grabs anything or changes the movie.
//
// Each task keeps its next run as an absolute time in schedule.json next to
// config.json, so a run that came due while MediaOps was restarting happens as
// soon as it's back. Times are entered in the task's own timezone, because the
// container's clock is UTC.

const __dirname = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = process.env.CONFIG_PATH ? dirname(process.env.CONFIG_PATH) : join(__dirname, '../config')
const STATE_PATH = join(CONFIG_DIR, 'schedule.json')

const TICK_MS = 30_000
const SEARCH_TIMEOUT_MS = 170_000
const RETRY_MS = 5 * 60_000
const MAX_ATTEMPTS = 3

const bad = (message, status = 400) => Object.assign(new Error(message), { status })

function load() {
  let raw
  try { raw = readFileSync(STATE_PATH, 'utf8') } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
  return JSON.parse(raw).tasks ?? []
}
function save(tasks) {
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(STATE_PATH, JSON.stringify({ tasks }, null, 2))
}
// Always re-reads first: a search takes minutes, and tasks can change meanwhile.
function update(id, fields) {
  const tasks = load()
  const task = tasks.find((t) => t.id === id)
  if (!task) return
  Object.assign(task, fields)
  save(tasks)
}

// How far ahead of UTC the timezone is at that moment, in ms.
function offsetAt(ms, timezone) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(ms).map((x) => [x.type, Number(x.value)])
  )
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}

/** "2027-01-02", "07:00", "America/New_York" → ms since the epoch. */
export function zonedTime(date, time, timezone) {
  const asUtc = Date.parse(`${date}T${time}:00Z`)
  const guess = asUtc - offsetAt(asUtc, timezone)
  return asUtc - offsetAt(guess, timezone)
}

/** The next time the clock in that timezone shows `time`, strictly after `now`. */
export function nextDaily(time, timezone, now = Date.now()) {
  const today = new Date(now + offsetAt(now, timezone))
  for (let day = 0; ; day++) {
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + day))
    const at = zonedTime(date.toISOString().slice(0, 10), time, timezone)
    if (at > now) return at
  }
}

async function radarr(path, timeout = 30_000) {
  const svc = (await getConfig()).services.radarr
  if (!svc?.enabled || !svc.url) throw bad('Radarr is not set up in Settings', 409)
  const res = await fetch(`${svc.url.replace(/\/$/, '')}/api/v3${path}`, {
    headers: { 'X-Api-Key': svc.apiKey },
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) throw bad(`Radarr answered HTTP ${res.status}`, 502)
  return res.json()
}

export async function listMovies() {
  return (await radarr('/movie'))
    .map((m) => ({ id: m.id, title: m.title, year: m.year, hasFile: !!m.hasFile }))
    .sort((a, b) => a.title.localeCompare(b.title))
}

const HARDCODED = /\b(HC|HARDSUBS?|HARDCODED|KORSUB)\b/i

/**
 * Sorts a Radarr release list into what's worth having. `clean` is WEB-DL or
 * Blu-ray, 1080p or better, that the movie's profile accepts and has no
 * burned-in subtitles. `best` is the top clean one, else the top accepted one.
 */
export function judgeReleases(releases) {
  const accepted = releases
    .filter((r) => !(r.rejections?.length) && !HARDCODED.test(r.title))
    .sort((a, b) => (b.qualityWeight ?? 0) - (a.qualityWeight ?? 0)
      || (b.customFormatScore ?? 0) - (a.customFormatScore ?? 0) || b.size - a.size)
  const clean = accepted.filter((r) => {
    const q = r.quality?.quality ?? {}
    return ['webdl', 'bluray'].includes(q.source) && q.resolution >= 1080
  })
  const top = clean[0] ?? accepted[0]
  return {
    total: releases.length,
    accepted: accepted.length,
    clean: clean.length,
    best: top ? {
      title: top.title, quality: top.quality?.quality?.name ?? 'Unknown', size: top.size,
      protocol: top.protocol, indexer: top.indexer, seeders: top.seeders ?? null,
    } : null,
  }
}

export function describe(r) {
  const best = r.best && `${r.best.title} (${r.best.quality}, ${(r.best.size / 1e9).toFixed(1)} GB, ${r.best.protocol}${r.best.protocol === 'torrent' && r.best.seeders != null ? `, ${r.best.seeders} seeders` : ''})`
  if (r.clean) return `${r.clean} clean WEB-DL or Blu-ray release${r.clean === 1 ? '' : 's'} found. Best: ${best}. Nothing was downloaded.`
  if (best) return `No clean WEB-DL or Blu-ray yet (${r.total} releases checked). Best for now: ${best}. Nothing was downloaded.`
  return `No clean WEB-DL or Blu-ray yet, and none of the ${r.total} releases found fit the movie's profile.`
}

export const listTasks = () => load().map((t) => ({ ...t, running: running.has(t.id) }))

export async function addTask({ movieId, repeat, date, time, timezone }, now = Date.now()) {
  if (!Number.isInteger(movieId)) throw bad('Pick a movie')
  if (repeat !== 'once' && repeat !== 'daily') throw bad('repeat must be once or daily')
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time ?? '')) throw bad('time must be HH:MM')
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone || 'invalid' }) } catch { throw bad('Unknown timezone') }
  let nextRun
  if (repeat === 'once') {
    if (!/^\d{4}-\d\d-\d\d$/.test(date ?? '') || Number.isNaN(Date.parse(date))) throw bad('date must be YYYY-MM-DD')
    nextRun = zonedTime(date, time, timezone)
    if (nextRun <= now) throw bad('That time has already passed')
  } else {
    nextRun = nextDaily(time, timezone, now)
  }
  const movie = await radarr(`/movie/${movieId}`)
  const task = {
    id: randomUUID(), type: 'movieReleaseCheck', movieId, title: `${movie.title} (${movie.year})`,
    repeat, time, timezone, nextRun, attempts: 0, createdAt: now, lastRun: null, lastResult: null,
  }
  save([...load(), task])
  addLog('info', `[schedule] added release check for ${task.title}, next run ${new Date(nextRun).toISOString()}`, { service: 'system' })
  return task
}

export function removeTask(id) {
  const tasks = load()
  const rest = tasks.filter((t) => t.id !== id)
  if (rest.length === tasks.length) return false
  save(rest)
  return true
}

const running = new Set()

/**
 * Runs one task and sends its result. A manual run leaves the schedule alone; a
 * scheduled one moves it on: a one-time task is done, a daily one goes on until
 * it finds a clean release. A failed search is retried before it's reported.
 */
export async function runTask(id, { manual = false, now = Date.now() } = {}) {
  const task = load().find((t) => t.id === id)
  if (!task) throw bad('No such task', 404)
  if (running.has(id)) throw bad('Already running', 409)
  running.add(id)
  const following = () => (task.repeat === 'daily' ? nextDaily(task.time, task.timezone, now) : null)
  try {
    let found
    try {
      const releases = await radarr(`/release?movieId=${task.movieId}`, SEARCH_TIMEOUT_MS)
      if (!Array.isArray(releases)) throw new Error('Radarr sent an unexpected answer')
      found = judgeReleases(releases)
    } catch (err) {
      const attempts = (task.attempts ?? 0) + 1
      const retry = !manual && attempts < MAX_ATTEMPTS
      const result = { ok: false, text: `The search failed: ${err.message}` }
      addLog('warn', `[schedule] ${task.title}: ${result.text}${retry ? ', trying again in 5 minutes' : ''}`, { service: 'system' })
      update(id, {
        lastRun: now, lastResult: result,
        ...(manual ? {} : retry ? { attempts, nextRun: now + RETRY_MS } : { attempts: 0, nextRun: following() }),
      })
      if (!manual && !retry) await sendAlert(`Release check failed: ${task.title}`, result.text)
      return result
    }
    const result = { ok: true, clean: found.clean, best: found.best, text: describe(found) }
    update(id, {
      lastRun: now, lastResult: result,
      ...(manual ? {} : { attempts: 0, nextRun: found.clean ? null : following() }),
    })
    addLog('info', `[schedule] ${task.title}: ${result.text}`, { service: 'system' })
    await sendAlert(`Release check: ${task.title}`, result.text, { color: found.clean ? 0x22c55e : 0x3b82f6 })
    return result
  } finally {
    running.delete(id)
  }
}

/** Runs everything that's due, one at a time so indexers aren't hit at once. */
export async function runDue(now = Date.now()) {
  for (const t of load()) {
    if (t.nextRun && t.nextRun <= now && !running.has(t.id)) await runTask(t.id, { now })
  }
}

export function startScheduler() {
  let busy = false
  setInterval(async () => {
    if (busy) return
    busy = true
    try { await runDue() } catch (err) {
      addLog('warn', `[schedule] failed: ${err.message}`, { service: 'system' })
    } finally { busy = false }
  }, TICK_MS)
}
