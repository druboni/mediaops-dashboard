import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { judge, colorOf, checkImport, fileCheckEnabled, setFileCheck, fileCheckLog } from '../server/fileCheck.js'

test('judge: passes the sidecar result through', () => {
  assert.deepEqual(judge({ status: 'ok', problems: [], duration: 6000 }, 100), { status: 'ok', problems: [] })
  assert.equal(judge({ status: 'bad', problems: ['cut off'], duration: null }, 100).status, 'bad')
  assert.equal(judge(null, 100).status, 'unsure')
})

test('judge: far shorter than listed is suspect, unknown runtime is not', () => {
  const r = judge({ status: 'ok', problems: [], duration: 120 }, 100)
  assert.deepEqual(r, { status: 'suspect', problems: ['it runs 2 min, but should be about 100'] })
  for (const runtime of [undefined, 0, 5]) assert.equal(judge({ status: 'ok', problems: [], duration: 120 }, runtime).status, 'ok')
  assert.equal(judge({ status: 'ok', problems: [], duration: 3100 }, 100).status, 'ok')
})

test('checkImport: asks the sidecar with the mapped path and logs the verdict', async () => {
  let asked
  const srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c }).on('end', () => {
      asked = [req.url, JSON.parse(b)]
      res.end(JSON.stringify({ status: 'bad', problems: ['cut off: only 15% of the file is there'], duration: null }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const server = { host: '127.0.0.1', encodePort: srv.address().port, encodeToken: 't' }
  const item = { kind: 'movie', arrPath: '/data/media/movies/A/a.mkv', label: 'A (1994)' }
  try {
    assert.equal(await checkImport(item, server, 142), 'bad')
  } finally {
    srv.close()
    srv.closeAllConnections()
  }
  assert.deepEqual(asked, ['/check', { path: '/mnt/plex/movies/A/a.mkv' }])
  assert.equal(fileCheckLog()[0].status, 'bad')
  // The encoder being away is not the file's fault.
  assert.equal(await checkImport(item, server, 142), 'unsure')
  assert.equal(fileCheckLog()[0].status, 'unsure')
})

test('checkImport: a color problem is logged but the file still counts as good', async () => {
  const color = { kind: 'Dolby Vision', problems: ['no regular HDR'], notes: [] }
  const srv = http.createServer((req, res) => {
    req.resume().on('end', () => res.end(JSON.stringify({ status: 'ok', problems: [], duration: 6000, color })))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const server = { host: '127.0.0.1', encodePort: srv.address().port, encodeToken: 't' }
  try {
    assert.equal(await checkImport({ kind: 'movie', arrPath: '/data/media/movies/B/b.mkv', label: 'B' }, server, 100), 'ok')
  } finally {
    srv.close()
    srv.closeAllConnections()
  }
  assert.deepEqual(fileCheckLog()[0].color, color)
})

test('colorOf: an older sidecar gives no color answer', () => {
  assert.equal(colorOf({ status: 'ok' }), null)
  assert.equal(colorOf(null), null)
})

test('the switch defaults to on and remembers off', () => {
  assert.equal(fileCheckEnabled(), true)
  setFileCheck(false)
  assert.equal(fileCheckEnabled(), false)
  setFileCheck(true)
})
