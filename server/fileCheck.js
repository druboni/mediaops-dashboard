import { appendFileSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { addLog } from './logBuffer.js'
import { sidecar, mapPath } from './encode.js'
import { sendAlert } from './notify.js'

// File check on import. Every movie or episode Sonarr/Radarr import goes to the
// encode sidecar's POST /check, which looks for a cut-off file and decodes frames at
// several points. A broken or suspicious file sends one alert to every notification
// channel and is written to file-checks.jsonl next to config.json. The file itself is
// never changed, deleted or replaced here.
//
// Runs from the import queue in trackCleanup.js. On/off lives in file-check.json (on
// by default), so saving Settings can't reset it.

const __dirname = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = process.env.CONFIG_PATH ? dirname(process.env.CONFIG_PATH) : join(__dirname, '../config')
const SETTINGS_PATH = join(CONFIG_DIR, 'file-check.json')
const LOG_PATH = join(CONFIG_DIR, 'file-checks.jsonl')

const CHECK_TIMEOUT_MS = 10 * 60_000
// Shorter than this share of the listed runtime is probably a sample or the wrong video.
const MIN_RUNTIME_SHARE = 0.5

export function fileCheckEnabled() {
  try { return JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')).enabled !== false } catch { return true }
}

export function setFileCheck(enabled) {
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(SETTINGS_PATH, JSON.stringify({ enabled: !!enabled }, null, 2))
}

/** Every checked import, newest first. */
export function fileCheckLog(limit = 100) {
  try {
    return readFileSync(LOG_PATH, 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return null } })
      .filter(Boolean).reverse().slice(0, limit)
  } catch {
    return []
  }
}

function record(entry) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true })
    appendFileSync(LOG_PATH, JSON.stringify(entry) + '\n')
  } catch (err) {
    addLog('warn', `[fileCheck] couldn't write ${LOG_PATH}: ${err.message}`, { service: 'system' })
  }
}

/** The sidecar's answer plus the length test (runtime in minutes, from the *arr; 0 or missing = unknown). */
export function judge(result, runtime) {
  const status = ['ok', 'suspect', 'bad'].includes(result?.status) ? result.status : 'unsure'
  const problems = [...(result?.problems ?? [])]
  if (status !== 'bad' && result?.duration && runtime >= 10 && result.duration < runtime * 60 * MIN_RUNTIME_SHARE) {
    return { status: 'suspect', problems: [...problems, `it runs ${Math.round(result.duration / 60)} min, but should be about ${runtime}`] }
  }
  return { status, problems }
}

/** Check one imported file; alerts if it's broken or suspicious. Never throws. */
export async function checkImport(item, server, runtime) {
  let verdict
  try {
    const path = mapPath(item.arrPath, server)
    verdict = judge(await sidecar(server, '/check', { method: 'POST', body: { path }, timeout: CHECK_TIMEOUT_MS }), runtime)
  } catch (err) {
    verdict = { status: 'unsure', problems: [`the check didn't run: ${err.message}`] }
  }
  const { status, problems } = verdict
  record({ time: Date.now(), label: item.label, kind: item.kind, path: item.arrPath, status, problems })
  const why = problems.join('; ')
  if (status === 'ok') {
    addLog('info', `[fileCheck] ${item.label}: file is good`, { service: 'system' })
  } else if (status === 'unsure') {
    addLog('warn', `[fileCheck] ${item.label}: couldn't tell (${why})`, { service: 'system' })
  } else {
    addLog('warn', `[fileCheck] ${item.label}: ${status === 'bad' ? 'broken file' : 'may be broken'}: ${why}`, { service: 'system' })
    const title = status === 'bad' ? 'Broken download' : 'Download may be broken'
    await sendAlert(title, `${item.label}\n${why}`, { color: status === 'bad' ? 0xef4444 : 0xf59e0b })
      .catch((err) => addLog('warn', `[fileCheck] alert failed: ${err.message}`, { service: 'system' }))
  }
  return status
}
