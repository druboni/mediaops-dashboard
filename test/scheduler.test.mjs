import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { getConfig, saveConfig } from '../server/routes/config.js'
import { addTask, judgeReleases, listTasks, nextDaily, removeTask, runDue, runTask, zonedTime } from '../server/scheduler.js'

const release = (title, source, resolution, rejections = [], size = 6e9) =>
  ({ title, size, protocol: 'usenet', indexer: 'x', rejections, quality: { quality: { name: `${source}-${resolution}p`, source, resolution } } })
const webdl = release('A.Movie.2026.1080p.AMZN.WEB-DL-GRP', 'webdl', 1080)
const webrip = release('A.Movie.2026.1080p.WEBRip-GRP', 'webrip', 1080)

test('zonedTime and nextDaily follow the timezone, across DST', () => {
  const la = 'America/Los_Angeles'
  assert.equal(zonedTime('2027-01-02', '07:00', la), Date.parse('2027-01-02T15:00:00Z'))
  assert.equal(zonedTime('2027-07-02', '07:00', la), Date.parse('2027-07-02T14:00:00Z'))
  assert.equal(nextDaily('07:00', la, Date.parse('2027-01-02T14:59:00Z')), Date.parse('2027-01-02T15:00:00Z'))
  assert.equal(nextDaily('07:00', la, Date.parse('2027-01-02T15:00:00Z')), Date.parse('2027-01-03T15:00:00Z'))
  // Clocks go forward on 2027-03-14.
  assert.equal(nextDaily('07:00', la, Date.parse('2027-03-13T15:00:00Z')), Date.parse('2027-03-14T14:00:00Z'))
})

test('judgeReleases: only accepted WEB-DL or Blu-ray without burned-in subs is clean', () => {
  const none = judgeReleases([
    webrip,
    release('A.Movie.2026.WEB.1080p.HC.KR-GRP', 'webdl', 1080),
    release('A.Movie.2026.1080p.WEB-DL-SMALL', 'webdl', 1080, ['too small']),
    release('A.Movie.2026.720p.WEB-DL-GRP', 'webdl', 720),
  ])
  assert.equal(none.clean, 0)
  const r = judgeReleases([webrip, webdl])
  assert.equal(r.clean, 1)
  assert.equal(r.best.title, webdl.title)
  assert.equal(judgeReleases([]).best, null)
})

test('tasks: run when due, repeat until found, retry failures, only ever GET', async () => {
  let releases = [webrip]
  let fail = false
  const methods = new Set()
  const alerts = []
  const srv = http.createServer((req, res) => {
    if (req.url === '/hook') {
      let b = ''
      req.on('data', (c) => { b += c }).on('end', () => { alerts.push(JSON.parse(b).embeds[0]); res.end() })
      return
    }
    methods.add(req.method)
    if (req.url.startsWith('/api/v3/release')) {
      if (fail) res.statusCode = 503
      return res.end(JSON.stringify(releases))
    }
    res.end(JSON.stringify({ title: 'A Movie', year: 2026 }))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const config = await getConfig()
  config.services.radarr = { enabled: true, url: base, apiKey: 'k' }
  config.notifications.discordWebhookUrl = `${base}/hook`
  await saveConfig(config)

  const now = Date.parse('2027-01-01T00:00:00Z')
  const at = { movieId: 1, time: '07:00', timezone: 'UTC' }
  const due = Date.parse('2027-01-01T07:00:00Z')
  const day = 86_400_000
  try {
    await assert.rejects(addTask({ ...at, repeat: 'once', date: '2026-12-31' }, now), /already passed/)
    await assert.rejects(addTask({ ...at, repeat: 'daily', timezone: 'Nope/Zone' }, now), /timezone/)

    const once = await addTask({ ...at, repeat: 'once', date: '2027-01-01' }, now)
    await runDue(due - 1)
    assert.equal(alerts.length, 0)
    // Late, as after a restart: still runs, and only once.
    await runDue(due + 600_000)
    await runDue(due + 700_000)
    assert.equal(alerts.length, 1)
    assert.match(alerts[0].description, /No clean WEB-DL/)
    assert.equal(listTasks()[0].nextRun, null)
    assert.equal(removeTask(once.id), true)

    const daily = await addTask({ ...at, repeat: 'daily' }, now)
    await runTask(daily.id, { manual: true, now })
    assert.equal(listTasks()[0].nextRun, due)
    fail = true
    await runDue(due)
    assert.equal(alerts.length, 2)
    assert.equal(listTasks()[0].nextRun, due + 300_000)
    await runDue(due + 300_000)
    await runDue(due + 600_000)
    assert.equal(alerts.length, 3)
    assert.match(alerts[2].title, /failed/)
    assert.equal(listTasks()[0].nextRun, due + day)
    fail = false
    releases = [webrip, webdl]
    await runDue(due + day)
    assert.match(alerts[3].description, /1 clean/)
    assert.equal(listTasks()[0].nextRun, null)
    assert.deepEqual([...methods], ['GET'])
  } finally {
    srv.close()
    srv.closeAllConnections()
  }
})
