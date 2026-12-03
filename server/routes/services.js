import { requireAuth } from '../middleware/auth.js'
import { getConfig } from './config.js'
import { addLog } from '../logBuffer.js'
import { testMylar } from '../comics.js'

function nzbgetTest(url, key) {
  const sep = (key || '').indexOf(':')
  const user = sep > -1 ? key.slice(0, sep) : 'nzbget'
  const pass = sep > -1 ? key.slice(sep + 1) : (key || '')
  const b64 = Buffer.from(`${user}:${pass}`).toString('base64')
  return {
    url: `${url}/jsonrpc`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${b64}` },
    body: JSON.stringify({ version: '1.1', method: 'status', params: [] }),
  }
}

// qBittorrent requires a login POST — plain GET to any endpoint returns 403
// Origin + Referer headers required to pass qBit's CSRF protection
function qbittorrentTest(url, key) {
  const sep = (key || '').indexOf(':')
  const username = sep > -1 ? key.slice(0, sep) : 'admin'
  const password = sep > -1 ? key.slice(sep + 1) : (key || '')
  return {
    url: `${url}/api/v2/auth/login`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Origin': url,
      'Referer': `${url}/`,
    },
    body: `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`,
    checkText: 'Ok.',       // qBit 4.x success response
    acceptStatus: [204],    // qBit 5.x success response (204 No Content)
  }
}

// Listenarr answers unknown paths with its web page (HTTP 200), so the test
// must hit a real API route and insist on JSON back.
const listenarrTest = (url, key) => ({ url: `${url}/api/v1/system/info`, headers: { 'X-Api-Key': key }, expectJson: true })

const TEST_ENDPOINT = {
  sonarr:    (url, key) => ({ url: `${url}/api/v3/system/status`, headers: { 'X-Api-Key': key } }),
  radarr:    (url, key) => ({ url: `${url}/api/v3/system/status`, headers: { 'X-Api-Key': key } }),
  lidarr:    (url, key) => ({ url: `${url}/api/v1/system/status`, headers: { 'X-Api-Key': key } }),
  bazarr:    (url, key) => ({ url: `${url}/api/system/status`,    headers: { 'X-Api-Key': key } }),
  prowlarr:  (url, key) => ({ url: `${url}/api/v1/system/status`, headers: { 'X-Api-Key': key } }),
  overseerr: (url, key) => ({ url: `${url}/api/v1/status`,        headers: { 'X-Api-Key': key } }),
  plex:      (url, key) => ({ url: `${url}/identity`,             headers: { 'X-Plex-Token': key } }),
  // torznab caps endpoint accepts apikey without requiring a session cookie
  jackett:   (url, key) => ({ url: `${url}/api/v2.0/indexers/all/results/torznab?apikey=${key}&t=caps`, headers: {} }),
  qbittorrent: qbittorrentTest,
  qbittorrentMam: qbittorrentTest,
  nzbget: nzbgetTest,
  nzbgetMusic: nzbgetTest,
  listenarr: listenarrTest,
  listenarrMam: listenarrTest,
  // With an API key, check it against a route that needs one; without, just reachability.
  audiobookshelf: (url, key) => key
    ? { url: `${url}/api/libraries`, headers: { Authorization: `Bearer ${key}` }, expectJson: true }
    : { url: `${url}/status`, headers: {}, expectJson: true },
  audiobookRequester: (url, key) => key
    ? { url: `${url}/api/stats`, headers: { 'X-Api-Key': key }, expectJson: true }
    : { url: `${url}/api/ping`, headers: {}, expectJson: true },
  audiobookshelfDemo: (url) => ({ url: `${url}/status`, headers: {}, expectJson: true }),
  homeshelfWeb: (url) => ({ url: `${url}/api/ping`, headers: {}, expectJson: true }),
  // With the dashboard key, check it against /api/stats; without, just reachability.
  plexampRequester: (url, key) => key
    ? { url: `${url}/api/stats`, headers: { 'X-Api-Key': key }, expectJson: true }
    : { url: `${url}/api/ping`, headers: {}, expectJson: true },
  // With a Wizarr API key, check it against /api/version; without, just reachability.
  wizarr:    (url, key) => key
    ? { url: `${url}/api/version`, headers: { 'X-API-Key': key }, expectJson: true }
    : { url: `${url}/health`, headers: {}, expectJson: true },
  slskd:     (url, key) => ({ url: `${url}/api/v0/application`, headers: { 'X-API-Key': key }, expectJson: true }),
  soularr:   (url)      => ({ url: `${url}/`,                     headers: {} }),
  // With a Komga API key, check it against a route that needs one; without, just reachability.
  komga:     (url, key) => key
    ? { url: `${url}/api/v1/libraries`, headers: { 'X-API-Key': key }, expectJson: true }
    : { url: `${url}/actuator/health`, headers: {}, expectJson: true },
  // Mylar (PanelDrop) needs an API key plus a login, so it has its own test (server/comics.js).
  mylar:     () => null,
  huntarr:   (url, key) => ({ url: `${url}/api/v1/system/status`, headers: { 'X-Api-Key': key } }),
  requestrr: (url)      => ({ url: `${url}/`,                     headers: {} }),
  tautulli:  (url, key) => ({ url: `${url}/api/v2?apikey=${encodeURIComponent(key)}&cmd=get_server_info`, headers: {} }),
}

export default async function servicesRoutes(fastify) {
  fastify.addHook('preHandler', requireAuth)

  fastify.post('/:service/test', async (request, reply) => {
    const { service } = request.params
    const { url, apiKey } = request.body

    if (!url) return reply.status(400).send({ error: 'URL is required' })

    const testFn = TEST_ENDPOINT[service]
    if (!testFn) return reply.status(400).send({ error: `Unknown service: ${service}` })

    if (service === 'mylar') {
      const r = await testMylar(url.replace(/\/$/, ''), apiKey || '')
      addLog(r.ok ? 'info' : 'error', `[test:mylar] ${r.ok ? 'OK' : r.error}`, { service })
      return r.ok ? { ok: true, ...(r.note ? { note: r.note } : {}) } : reply.status(502).send({ ok: false, error: r.error })
    }

    const endpoint = testFn(url.replace(/\/$/, ''), apiKey || '')

    try {
      const fetchOpts = {
        method: endpoint.method || 'GET',
        headers: endpoint.headers,
        signal: AbortSignal.timeout(5000),
      }
      if (endpoint.body != null) fetchOpts.body = endpoint.body
      addLog('info', `[test:${service}] ${fetchOpts.method} ${endpoint.url}`, {
        service,
        body: endpoint.body,
      })
      const response = await fetch(endpoint.url, fetchOpts)
      // qBit 5.x returns 204 on successful login (was 200 + "Ok." in 4.x)
      if (endpoint.acceptStatus && endpoint.acceptStatus.includes(response.status)) {
        addLog('info', `[test:${service}] ${response.status} OK (accepted)`, { service, status: response.status })
        return { ok: true, status: response.status }
      }
      if (response.ok || response.status === 401) {
        if (response.status === 401) {
          addLog('error', `[test:${service}] 401 Unauthorized`, { service, status: 401 })
          return reply.status(502).send({ ok: false, error: 'Auth failed — check credentials' })
        }
        if (endpoint.checkText) {
          const text = await response.text()
          addLog(text.trim() === endpoint.checkText ? 'info' : 'error',
            `[test:${service}] ${response.status} response: "${text.trim()}"`,
            { service, status: response.status, responseText: text.trim() })
          if (text.trim() !== endpoint.checkText) {
            return reply.status(502).send({ ok: false, error: 'Auth failed — check credentials' })
          }
        } else if (endpoint.expectJson && !/json/i.test(response.headers.get('content-type') || '')) {
          addLog('error', `[test:${service}] ${response.status} but not JSON — wrong URL or port?`, { service, status: response.status })
          return reply.status(502).send({ ok: false, error: "Got a web page, not the API — check the URL and port" })
        } else {
          addLog('info', `[test:${service}] ${response.status} OK`, { service, status: response.status })
        }
        return { ok: true, status: response.status }
      }
      addLog('error', `[test:${service}] HTTP ${response.status}`, { service, status: response.status })
      return reply.status(502).send({ ok: false, error: `Service returned HTTP ${response.status}` })
    } catch (err) {
      addLog('error', `[test:${service}] ${err.message}`, { service, error: err.message })
      return reply.status(502).send({ ok: false, error: err.message })
    }
  })

  fastify.post('/overseerr/requests/:id/approve', async (request, reply) => {
    const config = await getConfig()
    const svc = config.services.overseerr
    if (!svc?.enabled) return reply.status(400).send({ error: 'Overseerr not enabled' })

    try {
      const url = svc.url.replace(/\/$/, '')
      const res = await fetch(`${url}/api/v1/request/${request.params.id}/approve`, {
        method: 'POST',
        headers: { 'X-Api-Key': svc.apiKey },
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) return reply.status(502).send({ ok: false, error: `HTTP ${res.status}` })
      return { ok: true }
    } catch (err) {
      return reply.status(502).send({ ok: false, error: err.message })
    }
  })

  fastify.post('/overseerr/requests/:id/decline', async (request, reply) => {
    const config = await getConfig()
    const svc = config.services.overseerr
    if (!svc?.enabled) return reply.status(400).send({ error: 'Overseerr not enabled' })

    try {
      const url = svc.url.replace(/\/$/, '')
      const res = await fetch(`${url}/api/v1/request/${request.params.id}/decline`, {
        method: 'POST',
        headers: { 'X-Api-Key': svc.apiKey },
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) return reply.status(502).send({ ok: false, error: `HTTP ${res.status}` })
      return { ok: true }
    } catch (err) {
      return reply.status(502).send({ ok: false, error: err.message })
    }
  })
}
