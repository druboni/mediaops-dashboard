import { requireAuth } from '../middleware/auth.js'
import { addTask, listMovies, listTasks, removeTask, runTask } from '../scheduler.js'

export default async function scheduleRoutes(fastify) {
  fastify.addHook('preHandler', requireAuth)

  const answer = (fn) => async (request, reply) => {
    try { return await fn(request) } catch (err) {
      return reply.status(err.status ?? 502).send({ error: err.message })
    }
  }

  fastify.get('/', answer(() => listTasks()))
  fastify.get('/movies', answer(() => listMovies()))
  fastify.post('/', answer((request) => addTask(request.body ?? {})))
  fastify.post('/:id/run', answer((request) => runTask(request.params.id, { manual: true })))
  fastify.delete('/:id', answer((request) => {
    if (!removeTask(request.params.id)) throw Object.assign(new Error('No such task'), { status: 404 })
    return { ok: true }
  }))
}
