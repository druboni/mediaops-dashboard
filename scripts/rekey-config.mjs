#!/usr/bin/env node
// Re-encrypt MediaOps's saved API keys for a new JWT_SECRET, so rotating the
// secret doesn't blank them. Stop MediaOps first (a running copy still holds
// the old key and would overwrite the files), then run, e.g. inside the image:
//
//   docker run --rm --entrypoint node -v /opt/mediaops/config:/app/config \
//     -v "$PWD/scripts/rekey-config.mjs:/rekey.mjs:ro" -e OLD_SECRET -e NEW_SECRET \
//     -e WRITE=1 mediaops-fresh-mediaops:latest /rekey.mjs /app/config/config.json /app/config/backups/*.json
//
// Without WRITE=1 it only reports what it would do. A file in which any value
// fails to decrypt with the old secret is left untouched, and the exit code is 2.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto'
import { readFileSync, writeFileSync, statSync, chmodSync, chownSync, renameSync } from 'fs'

const PREFIX = 'enc:v1:'
const key = (secret) => scryptSync(secret, 'mediaops-config-v1', 32)

export function decrypt(value, k) {
  const raw = Buffer.from(value.slice(PREFIX.length), 'base64')
  const d = createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12))
  d.setAuthTag(raw.subarray(12, 28))
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
}

export function encrypt(plain, k) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', k, iv)
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64')
}

// Re-encrypts every "enc:v1:" string in a parsed JSON value, in place.
export function rekey(data, oldSecret, newSecret) {
  const kOld = key(oldSecret), kNew = key(newSecret)
  let changed = 0, failed = 0
  const walk = (o) => {
    for (const k in o) {
      const v = o[k]
      if (typeof v === 'string' && v.startsWith(PREFIX)) {
        try { o[k] = encrypt(decrypt(v, kOld), kNew); changed++ } catch { failed++ }
      } else if (v && typeof v === 'object') walk(v)
    }
  }
  walk(data)
  return { changed, failed }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { OLD_SECRET, NEW_SECRET, WRITE } = process.env
  if (!OLD_SECRET || !NEW_SECRET) { console.error('Set OLD_SECRET and NEW_SECRET.'); process.exit(1) }
  let bad = 0
  for (const file of process.argv.slice(2)) {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const { changed, failed } = rekey(data, OLD_SECRET, NEW_SECRET)
    console.log(`${file}: ${changed} re-encrypted, ${failed} failed`)
    if (failed) { bad++; continue }
    if (WRITE === '1' && changed) {
      const st = statSync(file), tmp = file + '.rekey-tmp'
      writeFileSync(tmp, JSON.stringify(data, null, 2))
      chmodSync(tmp, st.mode); chownSync(tmp, st.uid, st.gid)
      renameSync(tmp, file)
    }
  }
  if (WRITE !== '1') console.log('Dry run: nothing written. Set WRITE=1 to apply.')
  process.exit(bad ? 2 : 0)
}
