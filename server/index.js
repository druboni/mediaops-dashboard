import Fastify from 'fastify'
import cors from '@fastify/cors'
import jwt from '@fastify/jwt'
import staticFiles from '@fastify/static'
import { fileURLToPath } from 'url'
import { join, dirname } from 'path'
import fs from 'fs'
import authRoutes from './routes/auth.js'
import configRoutes from './routes/config.js'
import servicesRoutes from './routes/services.js'
import dashboardRoutes from './routes/dashboard.js'
import downloadsRoutes from './routes/downloads.js'
import proxyRoutes from './routes/proxy.js'
import logsRoutes from './routes/logs.js'
import overseerrRoutes from './routes/overseerr.js'
import requestersRoutes from './routes/requesters.js'
import healthRoutes from './routes/health.js'
import systemRoutes, { containerHosts } from './routes/system.js'
import searchRoutes from './routes/search.js'
import wantedRoutes from './routes/wanted.js'
import languageRoutes from './routes/language.js'
import upgradeRoutes from './routes/upgrade.js'
import historyRoutes from './routes/history.js'
import statsRoutes from './routes/stats.js'
import plexRoutes from './routes/plex.js'
import mediaRoutes from './routes/media.js'
import publicCalendarRoutes from './routes/publicCalendar.js'
import webhookRoutes from './routes/webhooks.js'
import encodeRoutes from './routes/encode.js'
import scheduleRoutes from './routes/schedule.js'
import { startAutoBackup } from './autoBackup.js'
import { startDeadTorrentSweep } from './deadTorrents.js'
import { startBadFileSweep } from './badFiles.js'
import { startPlexAddedAtSweep } from './plexAddedAt.js'
import { startEncodeSweep } from './encode.js'
import { startDriveWatch } from './driveWatch.js'
import { startScheduler } from './scheduler.js'
import { startContainerUpdateCheck } from './containerUpdates.js'
import { startDeployStatusWatch } from './deployStatus.js'
import { JWT_SECRET } from './secret.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const distPath = join(ROOT, 'dist')

const fastify = Fastify({ logger: { level: 'info' } })

await fastify.register(cors, { origin: true })

// Cheap, unauthenticated liveness probe for Docker HEALTHCHECK / orchestrators.
// (Distinct from /api/health, which is an authenticated feed of arr/storage alerts.)
fastify.get('/api/ping', async () => ({ ok: true }))

await fastify.register(jwt, {
  secret: JWT_SECRET,
})

await fastify.register(authRoutes, { prefix: '/api/auth' })
await fastify.register(configRoutes, { prefix: '/api/config' })
await fastify.register(servicesRoutes, { prefix: '/api/services' })
await fastify.register(dashboardRoutes, { prefix: '/api/dashboard' })
await fastify.register(downloadsRoutes, { prefix: '/api/downloads' })
await fastify.register(proxyRoutes, { prefix: '/api/proxy' })
await fastify.register(logsRoutes, { prefix: '/api/logs' })
await fastify.register(overseerrRoutes, { prefix: '/api/overseerr' })
await fastify.register(requestersRoutes, { prefix: '/api/requesters' })
await fastify.register(healthRoutes, { prefix: '/api/health' })
await fastify.register(systemRoutes, { prefix: '/api/system' })
await fastify.register(searchRoutes, { prefix: '/api/search' })
await fastify.register(wantedRoutes,  { prefix: '/api/wanted' })
await fastify.register(languageRoutes, { prefix: '/api/language' })
await fastify.register(upgradeRoutes, { prefix: '/api/upgrade' })
await fastify.register(historyRoutes, { prefix: '/api/history' })
await fastify.register(statsRoutes,   { prefix: '/api/stats' })
await fastify.register(plexRoutes,    { prefix: '/api/plex' })
await fastify.register(mediaRoutes,   { prefix: '/api/media' })
await fastify.register(encodeRoutes,  { prefix: '/api/encode' })
await fastify.register(scheduleRoutes, { prefix: '/api/schedule' })
// Unauthenticated by design (secret-gated, read-only) — see the route file.
await fastify.register(publicCalendarRoutes, { prefix: '/api/public/calendar' })
await fastify.register(webhookRoutes, { prefix: '/api/webhooks' })

if (fs.existsSync(distPath)) {
  await fastify.register(staticFiles, {
    root: distPath,
    prefix: '/',
    wildcard: false,
  })
  fastify.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      reply.status(404).send({ error: 'Not found' })
    } else {
      reply.sendFile('index.html')
    }
  })
} else {
  fastify.setNotFoundHandler((req, reply) => {
    reply.status(404).send({ error: 'Not found (frontend not built — run npm run build)' })
  })
}

const PORT = parseInt(process.env.PORT || '8080')
const HOST = process.env.HOST || '0.0.0.0'
await fastify.listen({ port: PORT, host: HOST })
console.log(`MediaOps server running on http://${HOST}:${PORT}`)

startAutoBackup()
startDeployStatusWatch()
startDeadTorrentSweep()
startBadFileSweep()
startPlexAddedAtSweep()
startEncodeSweep()
startDriveWatch()
startScheduler()
startContainerUpdateCheck(containerHosts)
