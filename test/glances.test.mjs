import { test } from 'node:test'
import assert from 'node:assert/strict'
import { glancesApiVersion, glancesList, clearGlancesVersionCache } from '../server/glances.js'
import { mapDiskIo } from '../server/routes/system.js'

const fakeFetch = (served, calls = []) => async (url) => {
  calls.push(url)
  return { ok: served.some((v) => url.includes(`/api/${v}/`)) }
}

test('glancesList unwraps v5 lists and passes v3/v4 arrays through', () => {
  assert.deepEqual(glancesList([{ a: 1 }]), [{ a: 1 }])
  assert.deepEqual(glancesList({ _key: 'mnt_point', data: [{ a: 2 }] }), [{ a: 2 }])
  assert.deepEqual(glancesList(null), [])
})

test('version detection finds v5, caches it, and re-probes hosts that were down', async () => {
  clearGlancesVersionCache()
  const calls = []
  assert.equal(await glancesApiVersion('h', 1, { fetchImpl: fakeFetch(['5'], calls) }), '5')
  assert.equal(await glancesApiVersion('h', 1, { fetchImpl: fakeFetch(['5'], calls) }), '5')
  assert.equal(calls.length, 2) // /api/4 failed, /api/5 answered; second call was cached
  assert.equal(await glancesApiVersion('down', 1, { fetchImpl: fakeFetch([]) }), '4')
  assert.equal(await glancesApiVersion('down', 1, { fetchImpl: fakeFetch(['3']) }), '3')
})

test('v5 disk rates are used as-is', () => {
  const dio = [{ disk_name: 'sda', read_bytes: 2048, write_bytes: 4096, read_count: 3, write_count: 5 }]
  const fs = [{ device_name: '/dev/sda2', mnt_point: '/srv/media/comics' }]
  const [d] = mapDiskIo(dio, fs, '5')
  assert.deepEqual(d, { disk: 'sda', mounts: ['comics'], read: 2048, write: 4096, readOps: 3, writeOps: 5 })
  // v3 gives bytes since the last request, divided by time_since_update
  const [d3] = mapDiskIo([{ ...dio[0], time_since_update: 2 }], fs, '3')
  assert.equal(d3.read, 1024)
})
