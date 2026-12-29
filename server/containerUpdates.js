import { readFileSync, writeFileSync, mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { getConfig } from './routes/config.js'
import { addLog } from './logBuffer.js'
import { sendAlert } from './notify.js'
import { nextDaily } from './scheduler.js'

// Is there a newer image for a container? Used by the System page's "Check
// update" button and by a daily check of every container MediaOps can list (this
// machine's, plus servers with a Docker sidecar). The daily check marks outdated
// containers on the System page and sends one notification when it finds a new
// image it hasn't told you about yet. It only looks; it never pulls or updates.
//
// Docker Hub images are looked up through the Hub website's API: asking the
// registry itself uses up the pull limit, which everything on the network shares.

const __dirname = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = process.env.CONFIG_PATH ? dirname(process.env.CONFIG_PATH) : join(__dirname, '../config')
const STATE_PATH = join(CONFIG_DIR, 'container-updates.json')

const CHECK_TIME = process.env.CONTAINER_CHECK_TIME || '09:00'
const CHECK_TIMEZONE = process.env.CONTAINER_CHECK_TIMEZONE || 'America/Los_Angeles'
const TICK_MS = 60_000
const LOOKUP_TIMEOUT_MS = 15_000
const PARALLEL = 4
const RETRY_MS = Number(process.env.CONTAINER_CHECK_RETRY_MS) || 10_000

// lscr.io only redirects to these, and refuses a dozen lookups in a row (HTTP 429).
const MIRROR_OF = { 'lscr.io': 'ghcr.io' }

function load() {
  try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')) } catch (err) {
    if (err.code !== 'ENOENT') addLog('warn', `[updates] couldn't read ${STATE_PATH}: ${err.message}`, { service: 'system' })
    return {}
  }
}
function save(state) {
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2))
}

// Splits an image reference like "lscr.io/linuxserver/radarr:latest" or
// "portainer/portainer-ce:latest" or "alpine" into a registry API host, repo
// path, and tag — following the same "does the first segment look like a
// hostname" heuristic Docker itself uses to decide whether a ref is on Docker
// Hub (implicit, no host segment) or some other registry.
export function parseImageRef(ref) {
  let rest = ref.split('@')[0] // drop any @sha256:... digest suffix
  const lastSlash = rest.lastIndexOf('/')
  const lastColon = rest.lastIndexOf(':')
  let tag = 'latest'
  if (lastColon > lastSlash) {
    tag = rest.slice(lastColon + 1)
    rest = rest.slice(0, lastColon)
  }
  const firstSeg = rest.split('/')[0]
  const isRegistryHost = firstSeg.includes('.') || firstSeg.includes(':') || firstSeg === 'localhost'
  if (isRegistryHost && firstSeg !== 'docker.io') {
    return { host: firstSeg, repo: rest.slice(firstSeg.length + 1), tag }
  }
  if (isRegistryHost) rest = rest.slice(firstSeg.length + 1)
  return { host: 'docker.io', repo: rest.includes('/') ? rest : `library/${rest}`, tag }
}

const MANIFEST_ACCEPT = [
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ')

const get = (url, opts = {}) => fetch(url, { ...opts, signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) })

// Every digest that counts as the tag's current image: the multi-platform index
// and, on Docker Hub, each platform's own. null = the image isn't on Docker Hub.
async function hubDigests(repo, tag) {
  const res = await get(`https://hub.docker.com/v2/repositories/${repo}/tags/${encodeURIComponent(tag)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Docker Hub answered HTTP ${res.status}`)
  const d = await res.json()
  const digests = [d.digest, ...(d.images ?? []).map((i) => i.digest)].filter(Boolean)
  if (digests.length === 0) throw new Error('Docker Hub did not return a digest')
  return digests
}

// Discovers the registry's token endpoint from the standard 401 challenge on
// /v2/ (works for ghcr.io and others), then asks for the tag's manifest digest.
async function registryDigests(host, repo, tag) {
  const pingRes = await get(`https://${host}/v2/`)
  const challenge = pingRes.headers.get('www-authenticate') || ''
  const realmMatch = challenge.match(/realm="([^"]+)"/)
  if (!realmMatch) throw new Error(`${host} does not support registry token auth discovery`)
  const serviceMatch = challenge.match(/service="([^"]+)"/)
  const tokenRes = await get(`${realmMatch[1]}?service=${encodeURIComponent(serviceMatch?.[1] ?? '')}&scope=${encodeURIComponent(`repository:${repo}:pull`)}`)
  if (!tokenRes.ok) throw new Error(`Registry token request failed: HTTP ${tokenRes.status}`)
  const { token } = await tokenRes.json()
  const res = await get(`https://${host}/v2/${repo}/manifests/${tag}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
  })
  if (!res.ok) throw new Error(`Manifest request failed: HTTP ${res.status}`)
  const digest = res.headers.get('docker-content-digest')
  if (!digest) throw new Error('Registry did not return a content digest')
  return [digest]
}

export async function remoteDigests(imageRef) {
  const { host, repo, tag } = parseImageRef(imageRef)
  const lookup = () => (host === 'docker.io' ? hubDigests(repo, tag) : registryDigests(MIRROR_OF[host] ?? host, repo, tag))
  // One slow or refused answer shouldn't cost a day, so ask again a little later.
  try { return await lookup() } catch {
    await new Promise((r) => setTimeout(r, RETRY_MS))
    return lookup()
  }
}

const LOCAL_IMAGE = 'Locally built image — nothing upstream to compare against'

/**
 * Checks one container. dockerGet(path) reads that server's Docker API. `image`
 * is the image id it runs now, so a result can be dropped once that changes.
 * Returns null if there's no such container.
 */
export async function checkContainer(dockerGet, id, lookup = remoteDigests) {
  const info = await dockerGet(`/containers/${id}/json`)
  const imageRef = info?.Config?.Image
  if (!imageRef) return null
  const image = info.Image

  // A newer image already pulled (e.g. by docker compose pull) takes over the
  // tag, leaving the running container on an untagged image with no digest.
  const tagged = await dockerGet(`/images/${encodeURIComponent(imageRef)}/json`).catch(() => null)
  if (tagged?.Id && tagged.Id !== image) {
    // Unless it's a local rebuild: those are deployed by hand, not from a registry.
    // If the registry can't be asked, the pulled image still says enough.
    const remote = tagged.RepoDigests?.length === 0 ? null : await lookup(imageRef).catch(() => undefined)
    if (remote === null) return { updateAvailable: null, reason: LOCAL_IMAGE, image }
    return { updateAvailable: true, reason: 'A newer image is already downloaded', image, latest: tagged.Id }
  }

  const imgInfo = await dockerGet(`/images/${encodeURIComponent(image)}/json`)
  const local = (imgInfo?.RepoDigests ?? []).map((d) => d.split('@')[1])
  if (local.length === 0) return { updateAvailable: null, reason: LOCAL_IMAGE, image }
  const remote = await lookup(imageRef)
  // Newer Docker versions give locally built images a digest too.
  if (!remote) return { updateAvailable: null, reason: LOCAL_IMAGE, image }
  return { updateAvailable: !remote.some((d) => local.includes(d)), image, latest: remote[0] }
}

/** The last daily result for a container, unless it runs another image by now. */
export function savedResult(state, hostId, name, imageId) {
  const r = state.hosts?.[hostId]?.containers?.[name]
  if (!r || r.image !== imageId) return null
  return { updateAvailable: r.updateAvailable, reason: r.reason }
}
export const updateState = load

/**
 * Checks every container on every host ({ id, name, get, list }). Sends one
 * notification listing what's outdated, only if something in it is new since the
 * last one: the same waiting update isn't announced every day.
 */
export async function runUpdateCheck(hosts, { now = Date.now(), lookup = remoteDigests } = {}) {
  const before = load()
  const state = { lastRun: now, nextRun: nextDaily(CHECK_TIME, CHECK_TIMEZONE, now), hosts: {}, announced: {} }

  // Several containers often share an image; look each one up once per run.
  const lookups = new Map()
  const once = (ref) => {
    if (!lookups.has(ref)) lookups.set(ref, lookup(ref))
    return lookups.get(ref)
  }

  const jobs = []
  for (const host of hosts) {
    const entry = state.hosts[host.id] = { name: host.name, containers: {}, error: null }
    try {
      for (const c of await host.list()) jobs.push({ host, entry, c })
    } catch (err) {
      entry.error = err.message
      entry.containers = before.hosts?.[host.id]?.containers ?? {}
      addLog('warn', `[updates] couldn't list containers on ${host.name}: ${err.message}`, { service: 'system' })
    }
  }

  const outdated = []
  const failed = []
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let job; (job = jobs.shift());) {
      const { host, entry, c } = job
      try {
        const result = await checkContainer(host.get, c.id, once)
        if (!result) continue
        entry.containers[c.name] = result
        if (result.updateAvailable) outdated.push({ host: host.name, key: `${host.id}/${c.name}`, name: c.name, latest: result.latest })
      } catch (err) {
        failed.push(`${c.name} on ${host.name} (${err.message})`)
        const old = before.hosts?.[host.id]?.containers?.[c.name]
        if (old) entry.containers[c.name] = old
      }
    }
  }))

  // Remember what was announced, including for containers that couldn't be checked today.
  const announced = before.announced ?? {}
  const isNew = outdated.some((o) => announced[o.key] !== o.latest)
  for (const host of hosts) {
    for (const [name, r] of Object.entries(state.hosts[host.id].containers)) {
      const key = `${host.id}/${name}`
      if (r.updateAvailable && announced[key]) state.announced[key] = announced[key]
    }
  }
  for (const o of outdated) state.announced[o.key] = o.latest
  save(state)

  if (failed.length) addLog('warn', `[updates] couldn't check ${failed.join(', ')}`, { service: 'system' })
  addLog('info', `[updates] ${outdated.length ? `${outdated.length} outdated: ${outdated.map((o) => `${o.name} on ${o.host}`).join(', ')}` : 'every container checked is up to date'}`, { service: 'system' })
  if (isNew) {
    const lines = hosts
      .map((h) => [h.name, outdated.filter((o) => o.host === h.name).map((o) => o.name).sort()])
      .filter(([, names]) => names.length)
      .map(([host, names]) => `${host}: ${names.join(', ')}`)
    await sendAlert(
      `${outdated.length} container update${outdated.length === 1 ? '' : 's'} available`,
      `${lines.join('\n')}\nNothing was updated. See the System page.`,
      { color: 0xeab308 }
    )
  }
  return { outdated: outdated.length, failed: failed.length, notified: isNew }
}

/** getHosts() lists the servers to check. A first run happens right after setup. */
export function startContainerUpdateCheck(getHosts) {
  let busy = false
  setInterval(async () => {
    if (busy) return
    busy = true
    try {
      if ((await getConfig()).checkContainerUpdates !== false && (load().nextRun ?? 0) <= Date.now()) {
        await runUpdateCheck(await getHosts())
      }
    } catch (err) {
      addLog('warn', `[updates] daily check failed: ${err.message}`, { service: 'system' })
    } finally { busy = false }
  }, TICK_MS)
}
