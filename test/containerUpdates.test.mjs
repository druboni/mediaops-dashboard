import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getConfig, saveConfig } from '../server/routes/config.js'
import { checkContainer, parseImageRef, remoteDigests, runUpdateCheck, savedResult, updateState } from '../server/containerUpdates.js'
import { mockFetch } from './helpers.mjs'

// A Docker API with containers { name: { ref, image, digests } }; `tags` says
// which image id each reference points at when it isn't the running one.
const docker = (containers, tags = {}) => async (path) => {
  const p = decodeURIComponent(path)
  const c = containers[p.match(/^\/containers\/(.+)\/json$/)?.[1]]
  if (c) return { Image: c.image, Config: { Image: c.ref } }
  const id = p.match(/^\/images\/(.+)\/json$/)?.[1]
  const byRef = Object.values(containers).find((x) => x.ref === id)
  const byId = Object.values(containers).find((x) => x.image === id)
  if (byRef) return { Id: tags[id] ?? byRef.image, RepoDigests: byRef.digests }
  if (byId) return { Id: byId.image, RepoDigests: byId.digests }
  throw new Error(`no such thing: ${p}`)
}
const host = (id, containers, tags) => ({
  id, name: id.toUpperCase(), get: docker(containers, tags),
  list: async () => Object.keys(containers).map((name) => ({ id: name, name })),
})
const app = (ref, digest = 'sha256:old') => ({ ref, image: `id-of-${ref}`, digests: digest ? [`${ref}@${digest}`] : [] })

test('parseImageRef: Docker Hub, other registries, tags and digests', () => {
  assert.deepEqual(parseImageRef('caddy:2'), { host: 'docker.io', repo: 'library/caddy', tag: '2' })
  assert.deepEqual(parseImageRef('docker.io/gotson/komga'), { host: 'docker.io', repo: 'gotson/komga', tag: 'latest' })
  assert.deepEqual(parseImageRef('lscr.io/linuxserver/radarr:latest@sha256:abc'), { host: 'lscr.io', repo: 'linuxserver/radarr', tag: 'latest' })
  assert.deepEqual(parseImageRef('my.host:5000/app'), { host: 'my.host:5000', repo: 'app', tag: 'latest' })
})

test('checkContainer: outdated, current, already pulled, locally built, gone', async () => {
  const get = docker({ a: app('x/a:latest') })
  assert.equal((await checkContainer(get, 'a', async () => ['sha256:new'])).updateAvailable, true)
  assert.equal((await checkContainer(get, 'a', async () => ['sha256:index', 'sha256:old'])).updateAvailable, false)
  assert.equal((await checkContainer(get, 'a', async () => null)).updateAvailable, null)
  const pulled = docker({ a: app('x/a:latest') }, { 'x/a:latest': 'id-newer' })
  assert.match((await checkContainer(pulled, 'a', async () => ['sha256:new'])).reason, /already downloaded/)
  assert.match((await checkContainer(pulled, 'a', async () => { throw new Error('timed out') })).reason, /already downloaded/)
  // A rebuilt local image isn't an update.
  assert.equal((await checkContainer(pulled, 'a', async () => null)).updateAvailable, null)
  const local = docker({ a: app('mine', null) })
  assert.equal((await checkContainer(local, 'a', () => assert.fail('no lookup needed'))).updateAvailable, null)
  assert.equal(await checkContainer(async () => ({ message: 'No such container' }), 'zzz'), null)
})

test('Docker Hub goes through the website API; 404 means not on the Hub', async () => {
  const f = mockFetch([
    ['GET', /repositories\/gotson\/komga\/tags\/latest$/, { digest: 'sha256:i', images: [{ digest: 'sha256:amd' }] }],
    ['GET', /repositories\/library\/marquee\//, { __status: 404 }],
  ])
  try {
    assert.deepEqual(await remoteDigests('gotson/komga:latest'), ['sha256:i', 'sha256:amd'])
    assert.equal(await remoteDigests('marquee:latest'), null)
    await assert.rejects(remoteDigests('broken/app'), /HTTP 500/)
    assert.equal(f.calls.filter((c) => c.path.includes('broken')).length, 2)
  } finally { f.restore() }
})

test('lscr.io images are looked up on ghcr.io, and a refusal is retried', async () => {
  const real = globalThis.fetch
  const asked = []
  globalThis.fetch = async (url, opts = {}) => {
    asked.push(`${opts.method ?? 'GET'} ${url}`)
    if (url === 'https://ghcr.io/v2/') return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' } })
    if (url.startsWith('https://ghcr.io/token')) return Response.json({ token: 't' })
    const refused = asked.filter((a) => a.startsWith('HEAD')).length === 1
    return refused ? new Response(null, { status: 429 }) : new Response(null, { headers: { 'docker-content-digest': 'sha256:x' } })
  }
  try {
    assert.deepEqual(await remoteDigests('lscr.io/linuxserver/sonarr:latest'), ['sha256:x'])
    assert.equal(asked.at(-1), 'HEAD https://ghcr.io/v2/linuxserver/sonarr/manifests/latest')
    assert.ok(asked.every((a) => !a.includes('lscr.io')))
  } finally { globalThis.fetch = real }
})

test('runUpdateCheck: one alert per new image, kept results, one lookup per image', async () => {
  const config = await getConfig()
  await saveConfig({ ...config, notifications: { ...config.notifications, discordWebhookUrl: 'http://discord.test/hook' } })
  const f = mockFetch([['POST', /hook/, null]])
  const alerts = () => f.calls.length
  try {
    const one = host('one', { sonarr: app('l/sonarr'), caddy: app('caddy') })
    const two = host('two', { nzbget: app('l/nzbget'), 'nzbget-music': app('l/nzbget') })
    const latest = { 'l/sonarr': 'sha256:s2', caddy: 'sha256:old', 'l/nzbget': 'sha256:n2' }
    const asked = []
    const lookup = async (ref) => {
      asked.push(ref)
      if (!latest[ref]) throw new Error('timed out')
      return [latest[ref]]
    }
    const now = Date.parse('2027-01-02T18:00:00Z')
    const run = () => runUpdateCheck([one, two], { now, lookup })

    assert.deepEqual(await run(), { outdated: 3, failed: 0, notified: true })
    assert.equal(asked.length, 3)
    assert.equal(alerts(), 1)
    const embed = f.calls[0].body.embeds[0]
    assert.equal(embed.title, '3 container updates available')
    assert.match(embed.description, /ONE: sonarr\nTWO: nzbget, nzbget-music\nNothing was updated/)
    assert.equal(updateState().nextRun, Date.parse('2027-01-03T17:00:00Z'))

    // The same updates still waiting: no second alert.
    assert.equal((await run()).notified, false)
    // A failed lookup keeps the mark, and doesn't cause an alert when it works again.
    delete latest['l/sonarr']
    assert.deepEqual(await run(), { outdated: 2, failed: 1, notified: false })
    assert.equal(updateState().hosts.one.containers.sonarr.updateAvailable, true)
    latest['l/sonarr'] = 'sha256:s2'
    assert.equal((await run()).notified, false)
    // A server that can't be reached keeps its marks too.
    const down = { ...two, list: async () => { throw new Error('unreachable') } }
    await runUpdateCheck([one, down], { now, lookup })
    assert.equal(updateState().hosts.two.containers.nzbget.updateAvailable, true)
    assert.equal((await run()).notified, false)
    // An even newer image is news again.
    latest['l/sonarr'] = 'sha256:s3'
    assert.equal((await run()).notified, true)
    assert.equal(alerts(), 2)

    // Once the container runs another image, the old result no longer counts.
    const state = updateState()
    assert.equal(savedResult(state, 'one', 'sonarr', 'id-of-l/sonarr').updateAvailable, true)
    assert.equal(savedResult(state, 'one', 'sonarr', 'id-new'), null)
    assert.equal(savedResult({}, 'one', 'sonarr', 'x'), null)
  } finally {
    f.restore()
    await saveConfig(config)
  }
})
