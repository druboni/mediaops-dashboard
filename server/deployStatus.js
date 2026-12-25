import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { addLog } from './logBuffer.js'

// scripts/deploy/autodeploy-mediaops.sh writes the outcome of each automatic
// deploy to deploy-status.json in the config folder. A successful deploy
// restarts this process before the file is written, so it's polled rather than
// read once: each new outcome goes into the log (Logs page) exactly once.

const __dirname = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = process.env.CONFIG_PATH ? dirname(process.env.CONFIG_PATH) : join(__dirname, '../config')
const STATUS_PATH = join(CONFIG_DIR, 'deploy-status.json')
// On startup, an outcome this recent is still news (it's usually the deploy that started us).
const FRESH_MS = 15 * 60_000

let lastAt = null

export function readDeployStatus() {
  try { return JSON.parse(readFileSync(STATUS_PATH, 'utf8')) } catch { return null }
}

export function checkDeployStatus(now = Date.now()) {
  const s = readDeployStatus()
  if (!s?.at || s.at === lastAt) return null
  const first = lastAt === null
  lastAt = s.at
  if (first && now - s.at > FRESH_MS) return null
  const level = s.result === 'deployed' ? 'info' : 'warn'
  addLog(level, `[deploy] ${s.message}`, { service: 'system' })
  return s
}

export function startDeployStatusWatch() {
  setTimeout(checkDeployStatus, 5_000)
  setInterval(checkDeployStatus, 60_000)
}
