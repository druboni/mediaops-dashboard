import { test } from 'node:test'
import assert from 'node:assert/strict'
import { encryptValue, decryptValue } from '../server/crypto.js'
import { deadReason } from '../server/deadTorrents.js'
import { badFilesIn } from '../server/badFiles.js'
import { parseQbitCreds } from '../server/qbitSession.js'

test('config secrets round-trip, and plain values pass through', () => {
  const enc = encryptValue('abc123')
  assert.match(enc, /^enc:v1:/)
  assert.notEqual(encryptValue('abc123'), enc, 'fresh IV each time')
  assert.equal(decryptValue(enc), 'abc123')
  assert.equal(decryptValue('plain-key'), 'plain-key')
  assert.equal(encryptValue(''), '')
})

test('a tampered secret decrypts to nothing instead of throwing', () => {
  const enc = encryptValue('abc123')
  const bad = enc.slice(0, -4) + (enc.endsWith('AAAA') ? 'BBBB' : 'AAAA')
  assert.equal(decryptValue(bad), '')
})

test('deadReason', () => {
  const H = 3600, now = 1_800_000_000_000, s = now / 1000
  assert.equal(deadReason({ state: 'metaDL', added_on: s - 7 * H }, now), 'no-metadata')
  assert.equal(deadReason({ state: 'metaDL', added_on: s - 5 * H }, now), null)
  assert.equal(deadReason({ state: 'stalledDL', added_on: s - 48 * H, last_activity: s - 30 * H }, now), 'no-seeders')
  assert.equal(deadReason({ state: 'stalledDL', added_on: s - 48 * H, last_activity: s - 2 * H }, now), null, 'got data recently')
  assert.equal(deadReason({ state: 'downloading', added_on: s - 99 * H }, now), null)
})

test('badFilesIn finds programs and archives, including split parts', () => {
  const files = ['Movie.mkv', 'Sample/sample.mkv', 'setup.EXE', 'Movie.part.rar', 'Movie.r00', 'x.7z.001', 'subs.srt', 'README']
  assert.deepEqual(badFilesIn(files), [
    { name: 'setup.EXE', kind: 'program' },
    { name: 'Movie.part.rar', kind: 'archive' },
    { name: 'Movie.r00', kind: 'archive' },
    { name: 'x.7z.001', kind: 'archive' },
  ])
  assert.deepEqual(badFilesIn([{ name: 'a.mkv' }]), [])
})

test('parseQbitCreds', () => {
  assert.deepEqual(parseQbitCreds('bob:pa:ss'), { username: 'bob', password: 'pa:ss' })
  assert.deepEqual(parseQbitCreds('secret'), { username: 'admin', password: 'secret' })
  assert.deepEqual(parseQbitCreds(undefined), { username: 'admin', password: '' })
})
