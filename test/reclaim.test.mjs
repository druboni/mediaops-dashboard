import { test } from 'node:test'
import assert from 'node:assert/strict'
import { regret, scoreFor, explain, seasonCandidates, downgradeCandidate, pickSmaller, deleteMovieFile, performAction } from '../server/reclaimSmart.js'
import { fixMovie } from '../server/plexAddedAt.js'
import { mockFetch } from './helpers.mjs'

const DAY = 86_400_000
const GB = 1_073_741_824
const NOW = Date.UTC(2026, 11, 1)
const svc = { url: 'http://radarr', apiKey: 'k' }

// ── Scoring ──────────────────────────────────────────────────────────────────

test('regret: never played is cheap, recently watched is not', () => {
  const never = regret({ plays: 0 }, NOW)
  const recent = regret({ plays: 3, last: NOW - 5 * DAY, viewers: 2 }, NOW)
  const old = regret({ plays: 1, last: NOW - 900 * DAY, viewers: 1 }, NOW)
  assert.ok(never < old && old < recent, `${never} < ${old} < ${recent}`)
  assert.ok(recent <= 1 && never >= 0)
})

test('regret: a recent request is protected; an old one nobody watched is not', () => {
  assert.ok(regret({ plays: 0, requestedAt: NOW - 10 * DAY }, NOW) >= 0.55)
  const stale = regret({ plays: 0, requestedAt: NOW - 400 * DAY, requesterWatched: false }, NOW)
  assert.ok(stale < regret({ plays: 0 }, NOW))
})

test('scoreFor favours big files nobody will miss', () => {
  assert.equal(scoreFor(10 * GB, 0), 10)
  assert.ok(scoreFor(10 * GB, 0.1) > scoreFor(10 * GB, 0.9))
})

test('explain says why', () => {
  assert.match(explain({ playCount: 0, addedMs: NOW - 400 * DAY }, NOW), /Never played since it was added 13 months ago/)
  assert.equal(explain({ playCount: 2, lastPlayedMs: NOW - 10 * DAY, viewers: 1, requestedBy: ['sam'], requesterWatched: false }, NOW),
    'Last watched 10 days ago (2 plays, 1 viewer) · Requested by sam, who never watched it')
})

// ── Seasons ──────────────────────────────────────────────────────────────────

const season = (n, size = 5 * GB) => ({ seasonNumber: n, monitored: true, statistics: { sizeOnDisk: size, episodeFileCount: 10 } })
const opts = { now: NOW, staleBefore: NOW - 365 * DAY, neverPlayedBefore: NOW - 90 * DAY }

test('seasonCandidates: seasons nobody reached, but not the next one while someone is watching', () => {
  const raw = { added: new Date(NOW - 500 * DAY).toISOString(), seasons: [season(1), season(2), season(3), season(4)] }
  const hist = (last) => ({ plays: 5, last, maxSeason: 1, seasons: new Map([[1, { plays: 5, last, users: new Set(['a']) }]]) })
  const idle = seasonCandidates(raw, hist(NOW - 200 * DAY), opts).map((c) => c.seasonNumber)
  assert.deepEqual(idle, [2, 3, 4])
  const bingeing = seasonCandidates(raw, hist(NOW - 3 * DAY), opts).map((c) => c.seasonNumber)
  assert.deepEqual(bingeing, [3, 4])
})

test('seasonCandidates: nothing for unwatched shows, empty seasons, or new additions', () => {
  assert.deepEqual(seasonCandidates({ seasons: [season(1)] }, { plays: 0 }, opts), [])
  const hist = { plays: 1, last: NOW - 400 * DAY, maxSeason: 1, seasons: new Map([[1, { plays: 1, last: NOW - 400 * DAY, users: new Set() }]]) }
  const fresh = { added: new Date(NOW - 10 * DAY).toISOString(), seasons: [season(2)] }
  assert.deepEqual(seasonCandidates(fresh, hist, opts), [])
  const empty = { added: new Date(NOW - 500 * DAY).toISOString(), seasons: [season(2, 0)] }
  assert.deepEqual(seasonCandidates(empty, hist, opts), [])
})

test('seasonCandidates: a season last watched long ago', () => {
  const raw = { added: new Date(NOW - 900 * DAY).toISOString(), seasons: [season(1)] }
  const hist = { plays: 4, last: NOW - 400 * DAY, maxSeason: 1, seasons: new Map([[1, { plays: 4, last: NOW - 400 * DAY, users: new Set(['a', 'b']) }]]) }
  const [c] = seasonCandidates(raw, hist, opts)
  assert.equal(c.viewers, 2)
  assert.match(c.reasonSeason, /Season last watched 13 months ago \(4 plays\)/)
})

// ── Downgrade ────────────────────────────────────────────────────────────────

test('downgradeCandidate: big, rarely watched 4K movies only', () => {
  const c = { kind: 'movie', quality: 'Bluray-2160p', size: 60 * GB, playCount: 1, addedMs: NOW - 400 * DAY }
  const raw = { runtime: 120, movieFile: { id: 9 } }
  const d = downgradeCandidate(c, raw, NOW)
  assert.equal(d.movieFileId, 9)
  assert.ok(d.saving > 40 * GB)
  assert.equal(downgradeCandidate({ ...c, quality: 'WEBDL-1080p' }, raw, NOW), null, '1080p')
  assert.equal(downgradeCandidate({ ...c, addedMs: NOW - 10 * DAY }, raw, NOW), null, 'too new')
  assert.equal(downgradeCandidate({ ...c, size: 12 * GB }, raw, NOW), null, 'small saving')
  assert.equal(downgradeCandidate({ ...c, playCount: 5, lastPlayedMs: NOW - 10 * DAY }, raw, NOW), null, 'popular')
  assert.equal(downgradeCandidate({ ...c, kind: 'series' }, raw, NOW), null, 'series')
})

// ── Actions: exactly what gets sent to Radarr/Sonarr ─────────────────────────

test('delete movie: removes with files and an import exclusion, then clears the Marquee request', async (t) => {
  const m = mockFetch([
    ['DELETE', /^\/api\/v3\/movie\/5\?/, null],
    ['DELETE', /^\/api\/v1\/media\/77$/, null],
  ])
  t.after(m.restore)
  const r = await performAction({ action: 'delete', unit: 'movie', kind: 'movie', arrId: 5, mediaId: 77 }, svc, { enabled: true, url: 'http://marquee', apiKey: 'm' })
  assert.deepEqual(m.calls.map((c) => `${c.method} ${c.path}`), [
    'DELETE /api/v3/movie/5?deleteFiles=true&addImportExclusion=true',
    'DELETE /api/v1/media/77',
  ])
  assert.match(r.done, /Marquee request cleared/)
})

test('delete series uses the import-list exclusion flag', async (t) => {
  const m = mockFetch([['DELETE', /series\/4/, null]])
  t.after(m.restore)
  await performAction({ action: 'delete', unit: 'series', kind: 'tv', arrId: 4 }, svc, null)
  assert.equal(m.calls[0].path, '/api/v3/series/4?deleteFiles=true&addImportListExclusion=true')
})

test('delete season: only that season\'s files, then unmonitors only that season', async (t) => {
  const m = mockFetch([
    ['GET', /episodefile\?seriesId=4/, [{ id: 1, seasonNumber: 1 }, { id: 2, seasonNumber: 2 }, { id: 3, seasonNumber: 2 }]],
    ['DELETE', /episodefile\/bulk/, null],
    ['GET', /^\/api\/v3\/series\/4$/, { id: 4, seasons: [{ seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: true }] }],
    ['PUT', /^\/api\/v3\/series\/4$/, {}],
  ])
  t.after(m.restore)
  const r = await performAction({ action: 'delete', unit: 'season', kind: 'tv', arrId: 4, seasonNumber: 2 }, svc, null)
  assert.deepEqual(m.calls.find((c) => c.method === 'DELETE').body, { episodeFileIds: [2, 3] })
  assert.deepEqual(m.calls.find((c) => c.method === 'PUT').body.seasons, [{ seasonNumber: 1, monitored: true }, { seasonNumber: 2, monitored: false }])
  assert.equal(r.done, 'Deleted 2 episode files, season unmonitored')
})

test('keep: adds the keep tag once, creating it if needed', async (t) => {
  const m = mockFetch([
    ['GET', /^\/api\/v3\/tag$/, []],
    ['POST', /^\/api\/v3\/tag$/, { id: 12, label: 'keep' }],
    ['GET', /^\/api\/v3\/movie\/5$/, { id: 5, tags: [3] }],
    ['PUT', /^\/api\/v3\/movie\/5$/, {}],
  ])
  t.after(m.restore)
  await performAction({ action: 'keep', kind: 'movie', arrId: 5 }, svc, null)
  assert.deepEqual(m.calls.find((c) => c.method === 'PUT').body.tags, [3, 12])
  assert.ok(!m.calls.some((c) => c.method === 'DELETE'), 'keep must never delete')
})

const COMPACT = { id: 11, name: '1080p Compact' }
const MOVIE = { id: 5, qualityProfileId: 5, monitored: false, runtime: 100, movieFile: { id: 40, size: 20 * GB } }
const small = { guid: 'g1', indexerId: 3, title: 'Film.1080p.BluRay', size: 6 * GB, releaseWeight: 2, rejections: ['Existing file meets cutoff: Remux-1080p'] }
const steps = (m) => m.calls.map((c) => `${c.method} ${c.path}`)

test('pickSmaller: skips remuxes, extras, near-equal sizes and real rejections', () => {
  const r = (o) => ({ ...small, ...o })
  const size = 20 * GB
  assert.equal(pickSmaller([r({ rejections: ['Remux-1080p is not wanted in profile'] })], size, 100), null)
  assert.equal(pickSmaller([r({ title: 'Film.Extras.1080p' })], size, 100), null)
  assert.equal(pickSmaller([r({ size: 18 * GB })], size, 100), null)
  assert.equal(pickSmaller([], size, 100), null)
  // Radarr's order decides, but a tiny encode loses to a decent one.
  assert.equal(pickSmaller([r({ guid: 'b', releaseWeight: 9 }), r({ guid: 'a' })], size, 100).guid, 'a')
  assert.equal(pickSmaller([r({ guid: 'tiny', size: GB, releaseWeight: 1 }), r({ guid: 'ok' })], size, 100).guid, 'ok')
  assert.equal(pickSmaller([r({ guid: 'tiny', size: GB })], size, 100).guid, 'tiny')
})

test('downgrade: the old file goes only after the smaller copy is grabbed', async (t) => {
  const m = mockFetch([
    ['GET', /movie\/5$/, MOVIE], ['GET', /qualityprofile$/, [COMPACT]], ['PUT', /movie\/5$/, {}],
    ['GET', /release\?movieId=5/, [small]], ['POST', /release$/, {}], ['DELETE', /moviefile\/40/, null],
  ])
  t.after(m.restore)
  const r = await performAction({ action: 'downgrade', kind: 'movie', arrId: 5 }, svc, null)
  assert.deepEqual(steps(m), [
    'GET /api/v3/movie/5', 'GET /api/v3/qualityprofile', 'PUT /api/v3/movie/5', 'GET /api/v3/release?movieId=5',
    'POST /api/v3/release', 'DELETE /api/v3/moviefile/40',
  ])
  assert.equal(m.calls[2].body.qualityProfileId, 11)
  assert.deepEqual(m.calls[4].body, { guid: 'g1', indexerId: 3 })
  assert.match(r.done, /6\.0 GB/)
})

test('downgrade: no smaller copy, or a refused grab, keeps the file and restores the profile', async (t) => {
  for (const [releases, grab, error] of [[[], {}, /No smaller/], [[small], { __status: 500 }, /500/], [[small], { __status: 404 }, /404/]]) {
    const m = mockFetch([
      ['GET', /movie\/5$/, MOVIE], ['GET', /qualityprofile$/, [COMPACT]], ['PUT', /movie\/5$/, {}],
      ['GET', /release\?/, releases], ['POST', /release$/, grab],
    ])
    t.after(m.restore)
    await assert.rejects(performAction({ action: 'downgrade', kind: 'movie', arrId: 5 }, svc, null), error)
    assert.ok(!m.calls.some((c) => c.method === 'DELETE'))
    assert.deepEqual(m.calls.at(-1).body, MOVIE)
    m.restore()
  }
})

test('downgrade creates the Compact profile once: no remux or 4K, size limit scored out', async (t) => {
  const q = (name, allowed) => ({ quality: { name }, items: [], allowed })
  const base = { id: 9, name: 'HD-1080p (foreign original)', formatItems: [{ format: 1, score: -10000 }], items: [q('Bluray-1080p', true), q('Remux-1080p', true), { name: 'WEB 1080p', allowed: true, items: [q('WEBDL-1080p', true)] }] }
  const m = mockFetch([
    ['GET', /movie\/5$/, { ...MOVIE, qualityProfileId: 9 }], ['GET', /qualityprofile$/, [base, COMPACT]],
    ['GET', /customformat$/, []], ['GET', /customformat\/schema$/, [{ implementation: 'SizeSpecification', fields: [{ name: 'min' }, { name: 'max' }] }]],
    ['POST', /customformat$/, { id: 4 }], ['POST', /qualityprofile$/, { id: 12 }],
    ['PUT', /movie\/5$/, {}], ['GET', /release\?/, [small]], ['POST', /release$/, {}], ['DELETE', /moviefile/, null],
  ])
  t.after(m.restore)
  await performAction({ action: 'downgrade', kind: 'movie', arrId: 5 }, svc, null)
  const made = m.calls.find((c) => c.method === 'POST' && /qualityprofile$/.test(c.path)).body
  assert.equal(made.id, undefined)
  assert.equal(made.name, '1080p Compact (foreign original)')
  assert.deepEqual(made.items.map((i) => i.allowed), [true, false, true])
  assert.deepEqual(made.formatItems.at(-1), { format: 4, name: 'Over 10 GB', score: -10000 })
  assert.equal(m.calls.find((c) => c.method === 'PUT').body.qualityProfileId, 12)
})

test('deleteMovieFile: a slow recycle-bin copy is waited for, not failed', async (t) => {
  const slow = () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
  let checks = 0
  const m = mockFetch([
    ['DELETE', /moviefile\/40/, slow],
    ['GET', /movie\/5$/, () => (++checks < 3 ? MOVIE : { ...MOVIE, movieFile: undefined })],
  ])
  t.after(m.restore)
  assert.equal(await deleteMovieFile(svc, 5, 40, { wait: 1000, every: 5 }), true)
  assert.equal(checks, 3)
  m.restore()
  const stuck = mockFetch([['DELETE', /moviefile/, slow], ['GET', /movie\/5$/, MOVIE]])
  t.after(stuck.restore)
  assert.equal(await deleteMovieFile(svc, 5, 40, { wait: 30, every: 5 }), false)
  stuck.restore()
  const broken = mockFetch([['DELETE', /moviefile/, { __status: 500 }]])
  t.after(broken.restore)
  await assert.rejects(deleteMovieFile(svc, 5, 40), /500/)
})

test('downgrade refuses series before touching anything', async (t) => {
  const m = mockFetch([])
  t.after(m.restore)
  await assert.rejects(performAction({ action: 'downgrade', kind: 'tv', arrId: 5 }, svc, null), /for movies/)
  await assert.rejects(performAction({ action: 'nuke', kind: 'movie', arrId: 5 }, svc, null), /Unknown action/)
  assert.equal(m.calls.length, 0)
})

test('an arr error stops the action', async (t) => {
  const m = mockFetch([['GET', /episodefile/, { __status: 500 }]])
  t.after(m.restore)
  await assert.rejects(performAction({ action: 'delete', unit: 'season', kind: 'tv', arrId: 4, seasonNumber: 1 }, svc, null), /500/)
  assert.ok(!m.calls.some((c) => c.method !== 'GET'))
})

// ── Plex added date ──────────────────────────────────────────────────────────

test('fixMovie puts the original added date back, or the release date without one', async (t) => {
  const cutoff = NOW
  const item = (addedAt) => ({ ratingKey: '7', addedAt, originallyAvailableAt: '1999-05-01', Guid: [{ id: 'tmdb://99' }] })
  const run = async (addedAt, entry, searchFinds = true) => {
    const set = []
    const plex = {
      get: async (p) => (p === '/library/sections' ? { Directory: [{ key: '1', type: 'movie' }] }
        : p.includes('/search?') && !searchFinds ? {} : { Metadata: [item(addedAt)] }),
      setAddedAt: async (...a) => { set.push(a) },
    }
    const m = mockFetch([['GET', /movie\/5$/, { title: 'Film', year: 1999, tmdbId: 99 }]])
    try { await fixMovie(plex, svc, { movieId: 5, ...entry }, cutoff) } finally { m.restore() }
    return set
  }
  const after = NOW / 1000 + 600, before = NOW / 1000 - 86_400
  assert.deepEqual(await run(after, { addedAt: 1_700_000_000 }), [['1', 1, '7', 1_700_000_000]])
  assert.deepEqual(await run(after, {}), [['1', 1, '7', Date.UTC(1999, 4, 1, 12) / 1000]])
  assert.deepEqual(await run(before, { addedAt: 1_700_000_000 }), [], 'date already old: left alone')
  assert.deepEqual(await run(after - 8 * 3600, { addedAt: 1_700_000_000 }), [['1', 1, '7', 1_700_000_000]], 'Plex stamps 8 hours behind')
  assert.deepEqual(await run(NOW / 1000 - 3600, { addedAt: NOW / 1000 - 3600 }), [], 'already the right date')
  assert.deepEqual(await run(after, { addedAt: 1_700_000_000 }, false), [['1', 1, '7', 1_700_000_000]], 'Plex uses another title')
})
