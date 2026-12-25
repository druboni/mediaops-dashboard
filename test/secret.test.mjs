import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkSecret } from '../server/secret.js'
import { rekey, encrypt, decrypt } from '../scripts/rekey-config.mjs'
import { scryptSync } from 'crypto'

test('production refuses missing, default and short secrets', () => {
  for (const v of [undefined, '', 'change-me-in-production', 'dev-secret-change-in-production', 'short'])
    assert.throws(() => checkSecret(v, 'production'))
  assert.equal(checkSecret('a'.repeat(64), 'production'), 'a'.repeat(64))
})

test('development falls back to the dev secret', () => {
  assert.equal(checkSecret(undefined, 'development'), 'dev-secret-change-in-production')
})

test('rekey moves values to the new key and leaves plain values alone', () => {
  const k = (s) => scryptSync(s, 'mediaops-config-v1', 32)
  const data = { plain: 'x', services: { sonarr: { apiKey: encrypt('abc', k('old-secret')) } }, list: [{ t: encrypt('def', k('old-secret')) }] }
  assert.deepEqual(rekey(data, 'old-secret', 'new-secret'), { changed: 2, failed: 0 })
  assert.equal(decrypt(data.services.sonarr.apiKey, k('new-secret')), 'abc')
  assert.equal(decrypt(data.list[0].t, k('new-secret')), 'def')
  assert.equal(data.plain, 'x')
  assert.deepEqual(rekey(data, 'wrong', 'new-secret'), { changed: 0, failed: 2 })
})
