import { requireAuth } from '../middleware/auth.js'
import { getConfig } from './config.js'
import { addLog } from '../logBuffer.js'

// Music Requests (Plexamp Requester) and Audiobook Requests (Audiobook
// Requester) pages. Both apps accept their dashboard API key on their own
// request routes (v0.9.0 / v0.14.0) and act as their owner under the name
// "MediaOps", so this only forwards a fixed list of calls with the key.
// Settings and users in those apps stay out of reach.

const APPS = {
  music: { service: 'plexampRequester', label: 'Plexamp Requester', minVersion: '0.9.0' },
  audiobooks: { service: 'audiobookRequester', label: 'Audiobook Requester', minVersion: '0.14.0' },
}

const ID = '\\d{1,10}'
// [method, path pattern, music only]
const ALLOWED = [
  ['GET', '^/requests$'],
  ['GET', '^/requests/counts$'],
  ['POST', `^/requests/${ID}/(approve|decline|retry|search)$`],
  ['DELETE', `^/requests/${ID}$`],
  ['GET', `^/requests/${ID}/comments$`],
  ['POST', `^/requests/${ID}/comments$`],
  ['GET', '^/issues$', true],
  ['POST', `^/issues/queue/${ID}/remove$`, true],
  ['GET', `^/issues/queue/${ID}/import$`, true],
  ['POST', `^/issues/queue/${ID}/import$`, true],
  ['POST', '^/issues/fix-all/(check|run)$', true],
  ['GET', '^/issues/fix-all/[\\w-]{1,64}$', true],
].map(([method, re, musicOnly]) => ({ method, re: new RegExp(re), musicOnly: !!musicOnly }))

const allowed = (app, method, path) => ALLOWED.some((a) => a.method === method && a.re.test(path) && (!a.musicOnly || app === 'music'))

const QUERY_KEYS = ['filter', 'fresh']

export default async function requestersRoutes(fastify) {
  fastify.addHook('preHandler', requireAuth)

  fastify.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/:app/*',
    handler: async (req, reply) => {
      const app = APPS[req.params.app]
      if (!app) return reply.code(404).send({ error: 'Unknown requester' })
      const path = '/' + String(req.params['*'] || '')
      if (!allowed(req.params.app, req.method, path)) return reply.code(404).send({ error: 'Not available from MediaOps' })

      const svc = (await getConfig()).services?.[app.service]
      if (!svc?.enabled || !svc.url) return reply.code(400).send({ error: `${app.label} isn't set up in Settings` })
      if (!svc.apiKey) return reply.code(400).send({ error: `Add the ${app.label} dashboard API key in Settings` })

      const qs = new URLSearchParams()
      for (const k of QUERY_KEYS) if (req.query?.[k] != null) qs.set(k, String(req.query[k]))
      const hasBody = req.method === 'POST'
      let res
      try {
        res = await fetch(`${svc.url.replace(/\/$/, '')}/api${path}${qs.size ? `?${qs}` : ''}`, {
          method: req.method,
          headers: { 'X-Api-Key': svc.apiKey, ...(hasBody ? { 'Content-Type': 'application/json' } : {}) },
          body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
          signal: AbortSignal.timeout(req.method === 'GET' ? 20_000 : 60_000),
        })
      } catch (e) {
        return reply.code(502).send({ error: `${app.label} didn't answer: ${e.message}` })
      }
      const data = await res.json().catch(() => null)
      if (res.status === 401) {
        return reply.code(502).send({ error: `${app.label} turned down the API key. It needs v${app.minVersion} or newer, and the key from its Settings → Dashboard API key.` })
      }
      if (req.method !== 'GET' && res.ok) addLog('info', `[requests] ${app.label}: ${req.method} ${path}`, { service: app.service })
      return reply.code(res.status).send(data ?? { error: `${app.label} answered ${res.status}` })
    },
  })
}
