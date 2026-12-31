import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mapPath, fileWarnings, hdrKind, encoderServer, filesFor } from '../server/encode.js'
import { mockFetch } from './helpers.mjs'

const server = { host: 'gpu', encodePort: 8768, encodeToken: 't' }

test('mapPath maps the arr path onto the encode server', () => {
  assert.equal(mapPath('/data/media/movies/A (2020)/a.mkv', server), '/mnt/plex/movies/A (2020)/a.mkv')
  assert.equal(mapPath('/srv/tv/x.mkv', { ...server, encodePathFrom: '/srv/', encodePathTo: '/pool' }), '/pool/tv/x.mkv')
})

test('mapPath refuses paths outside the mapping, including look-alike prefixes', () => {
  assert.throws(() => mapPath('/data/mediaX/a.mkv', server), /isn't under/)
  assert.throws(() => mapPath('/elsewhere/a.mkv', server), /isn't under/)
})

test('fileWarnings flags HEVC and 4K', () => {
  assert.deepEqual(fileWarnings({ videoCodec: 'x264', resolution: '1920x1080' }, 'WEBDL-1080p'), [])
  assert.deepEqual(fileWarnings({ videoCodec: 'x265' }), ['already HEVC'])
  assert.deepEqual(fileWarnings({ videoCodec: 'AV1' }), ['already AV1'])
  assert.deepEqual(fileWarnings({ resolution: '3840x2160' }), ['4K'])
  assert.deepEqual(fileWarnings({}, 'Bluray-2160p'), ['4K'])
})

test('hdrKind names every kind of HDR and leaves SDR alone', () => {
  assert.equal(hdrKind({ videoDynamicRange: 'HDR', videoDynamicRangeType: 'DV HDR10' }), 'DV HDR10')
  assert.equal(hdrKind({ videoDynamicRange: 'HDR', videoDynamicRangeType: '' }), 'HDR')
  assert.equal(hdrKind({ videoDynamicRange: '', videoDynamicRangeType: '' }), null)
  assert.equal(hdrKind(undefined), null)
})

test('encoderServer picks the first server with a port and token', () => {
  const config = { monitoredServers: [{ name: 'a' }, { name: 'b', encodePort: 1 }, { name: 'c', encodePort: 2, encodeToken: 'x' }] }
  assert.equal(encoderServer(config).name, 'c')
  assert.equal(encoderServer({}), null)
})

const target = (kind) => ({ kind, name: kind === 'movie' ? 'Radarr' : 'Sonarr', svc: { url: 'http://arr/', apiKey: 'k' } })

test('filesFor: a movie gives its one file, mapped, with warnings', async (t) => {
  const m = mockFetch([[ 'GET', /^\/api\/v3\/movie\/7$/, {
    title: 'Heat', year: 1995,
    movieFile: { path: '/data/media/movies/Heat (1995)/Heat.mkv', size: 30e9, mediaInfo: { videoCodec: 'x264' }, quality: { quality: { name: 'Remux-1080p' } } },
  }]])
  t.after(m.restore)
  const files = await filesFor({ arrId: 7 }, target('movie'), server)
  assert.equal(files.length, 1)
  assert.equal(files[0].path, '/mnt/plex/movies/Heat (1995)/Heat.mkv')
  assert.equal(files[0].label, 'Heat (1995)')
  assert.equal(files[0].kind, 'movie')
  assert.equal(m.calls[0].headers['X-Api-Key'], 'k')
})

test('queue skips HDR files and queues the rest', async () => {
  const { queueable } = await import('../server/routes/encode.js')
  assert.deepEqual(queueable([{ label: 'a', hdr: null }, { label: 'b', hdr: 'HDR10' }]), { files: [{ label: 'a', hdr: null }], skippedHdr: 1 })
})

test('filesFor: a movie with no file gives nothing', async (t) => {
  const m = mockFetch([[ 'GET', /movie\/7/, { title: 'Heat', movieFile: null }]])
  t.after(m.restore)
  assert.deepEqual(await filesFor({ arrId: 7 }, target('movie'), server), [])
})

test('filesFor: a season gives only that season, in order', async (t) => {
  const ep = (id, s, name) => ({ id, seasonNumber: s, path: `/data/media/tv/Show/Season ${s}/${name}`, relativePath: `Season ${s}/${name}`, size: 1 })
  const m = mockFetch([
    ['GET', /^\/api\/v3\/series\/3$/, { title: 'Show' }],
    ['GET', /episodefile\?seriesId=3/, [ep(1, 2, 'S02E02.mkv'), ep(2, 1, 'S01E01.mkv'), ep(3, 2, 'S02E01.mkv')]],
  ])
  t.after(m.restore)
  const season2 = await filesFor({ arrId: 3, seasonNumber: 2 }, target('tv'), server)
  assert.deepEqual(season2.map((f) => f.label), ['Show · S02E01.mkv', 'Show · S02E02.mkv'])
  assert.deepEqual(season2.map((f) => f.episodeFileId), [3, 1])
  const all = await filesFor({ arrId: 3, seasonNumber: null }, target('tv'), server)
  assert.equal(all.length, 3)
  assert.equal(all[0].label, 'Show · S01E01.mkv')
})

test('filesFor: an arr error is reported, not swallowed', async (t) => {
  const m = mockFetch([[ 'GET', /movie/, { __status: 503 }]])
  t.after(m.restore)
  await assert.rejects(filesFor({ arrId: 7 }, target('movie'), server), /Radarr HTTP 503/)
})

test('long sidecar calls reach the real sidecar with their body', async (t) => {
  const { spawn } = await import('child_process')
  const { mkdtempSync, writeFileSync } = await import('fs')
  const { tmpdir } = await import('os')
  const { sidecar } = await import('../server/encode.js')
  const dir = mkdtempSync(`${tmpdir()}/sidecar-http-`)
  const file = `${dir}/Amélie.mp4`
  writeFileSync(file, 'not a video')
  // The sidecar's own HTTP handler, on a free port, without its ffmpeg start-up check.
  const py = spawn('python3', ['-c', `
import importlib.util, sys
from http.server import ThreadingHTTPServer
s = importlib.util.spec_from_file_location("sc", "scripts/encode-sidecar.py")
sc = importlib.util.module_from_spec(s); s.loader.exec_module(sc)
sc.check_file = lambda p: {"status": "ok", "path": sc.allowed_path(p)}
h = ThreadingHTTPServer(("127.0.0.1", 0), sc.Handler)
print(h.server_address[1], flush=True); h.serve_forever()`],
  { env: { ...process.env, ENCODE_SIDECAR_TOKEN: 't', ENCODE_ROOTS: dir }, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => py.kill())
  const port = Number(String(await new Promise((r) => py.stdout.once('data', r))))
  const server = { host: '127.0.0.1', encodePort: port, encodeToken: 't' }
  for (const timeout of [10_000, 60 * 60_000]) {
    const r = await sidecar(server, '/check', { method: 'POST', body: { path: file }, timeout })
    assert.equal(r.status, 'ok')
    assert.ok(r.path.normalize().endsWith('Amélie.mp4'))
  }
})

test('long sidecar calls outlive fetch\'s 5-minute header limit (uses node:http)', async () => {
  const { createServer } = await import('http')
  const { sidecar } = await import('../server/encode.js')
  const srv = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => setTimeout(() => {
      res.writeHead(req.headers.authorization === 'Bearer t' ? 200 : 401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'done', got: JSON.parse(body) }))
    }, 50))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const server = { host: '127.0.0.1', encodePort: srv.address().port, encodeToken: 't' }
  const realFetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error('fetch should not be used for long calls') }
  try {
    const r = await sidecar(server, '/tracks', { method: 'POST', body: { path: '/x' }, timeout: 60 * 60_000 })
    assert.deepEqual(r, { status: 'done', got: { path: '/x' } })
    await assert.rejects(sidecar({ ...server, encodeToken: 'bad' }, '/tracks', { method: 'POST', body: {}, timeout: 60 * 60_000 }), /HTTP 401/)
  } finally {
    globalThis.fetch = realFetch
    srv.close()
  }
})
