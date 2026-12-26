import Fastify from 'fastify'
import jwt from '@fastify/jwt'
import swagger from '@fastify/swagger'
import swaggerUI from '@fastify/swagger-ui'
import rateLimit from '@fastify/rate-limit'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { connect, isBusy } from './db.js'
import { onlineMs } from './geo.js'
import { check, orderService, verifySignature } from './orders.js'
import { route, snapshot, trackingHub } from './tracking.js'
import { provision } from './actors.js'
import { ask, delayReport } from './support.js'
import * as s from './schemas.js'

function handleError(error, req, reply) {
  if (isBusy(error)) {
    return reply.code(503).header('retry-after', '1').send({
      error: { code: 'BUSY', message: 'Database busy, retry this request' }
    })
  }
  const status = error.statusCode || 500
  if (status >= 500) req.log.error(error)
  return reply.code(status).send({ error: {
    code: status >= 500 ? 'INTERNAL' : error.validation ? 'VALIDATION' :
      error.code ?? (status === 429 ? 'RATE_LIMIT' : 'BAD_REQUEST'),
    message: status >= 500 ? 'Internal server error' : error.message
  } })
}

export async function build({ path, jwtSecret, webhookSecret, enableEval = false, worker = true, logger = false }) {
  if (!jwtSecret || Buffer.byteLength(jwtSecret) < 32 || !webhookSecret) {
    throw new Error('Set JWT_SECRET (32+ bytes) and WEBHOOK_SECRET. See .env.example.')
  }
  const app = Fastify({
    logger, bodyLimit: 64 * 1024, exposeHeadRoutes: false, requestTimeout: 15_000,
    frameworkErrors: handleError, routerOptions: { maxParamLength: 120 },
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } }
  })
  await app.register(swagger, { openapi: {
    info: { title: 'Tomato Live', version: '1.0.0', description: 'Amounts are integer minor units. Times are Unix milliseconds except signature timestamps.' },
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } }
  } })
  await app.register(swaggerUI, { routePrefix: '/docs' })
  await app.register(jwt, { secret: jwtSecret, verify: { algorithms: ['HS256'] } })
  await app.register(rateLimit, {
    global: false, hook: 'preHandler', timeWindow: '1 minute',
    keyGenerator: req => req.user?.sub ?? req.ip
  })

  const db = connect(path)
  db.migrate()
  const { sql } = db
  const orders = orderService(db)
  const hub = trackingHub(sql, orders)
  app.decorate('store', db)
  let thread
  let closing = false
  let healthy = !worker
  if (worker) {
    thread = new Worker(new URL('./worker.js', import.meta.url), { workerData: path })
    thread.on('message', msg => { if (msg === 'ready') healthy = true })
    thread.on('error', err => app.log.error(err))
    thread.on('exit', () => {
      healthy = false
      if (!closing) {
        app.log.error('Dispatch stopped, exiting for supervisor restart')
        process.exitCode = 1
        app.close()
      }
    })
  }
  app.addHook('preClose', async () => {
    closing = true
    hub.close()
  })
  app.addHook('onClose', async () => {
    if (thread && thread.threadId !== -1) {
      const exited = once(thread, 'exit')
      thread.postMessage('stop')
      await exited
    }
    db.close()
  })
  app.setErrorHandler(handleError)
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }))
  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'))
  app.get('/health', async (_req, reply) => reply.code(healthy ? 200 : 503).send({ ok: healthy }))

  function endpoint(method, url, roles, summary, schema, handler, max = 1200) {
    const params = [...url.matchAll(/:(\w+)/g)].map(match => [match[1], s.id])
    app.route({
      method, url: '/api' + url, handler, config: { rateLimit: { max } },
      schema: {
        summary, tags: [url.split('/')[1]], description: roles ? 'Allowed roles — ' + roles.join(', ') : summary,
        ...(params.length && { params: s.object(Object.fromEntries(params)) }),
        ...(roles && { security: [{ bearer: [] }] }), ...schema,
        response: { ...schema.response, '4xx': s.errorResponse, '5xx': s.errorResponse }
      },
      onRequest: async req => {
        if (!roles) return
        try { await req.jwtVerify() } catch {
          check(false, 401, 'AUTH', 'A valid bearer token is required')
        }
        const { sub, role, exp } = req.user
        check(typeof sub === 'string' && typeof role === 'string' && Number.isFinite(exp) &&
          sql('SELECT 1 FROM actors WHERE id=? AND role=?').get(sub, role),
          401, 'AUTH', 'Token does not identify a current actor')
        check(roles.includes(req.user.role), 403, 'FORBIDDEN', 'Role not permitted')
        if (url.startsWith('/riders/')) {
          check(req.user.sub === req.params.id, 403, 'FORBIDDEN', 'Rider identity mismatch')
        }
      }
    })
  }

  if (enableEval) endpoint('POST', '/eval/actors', null, 'Create evaluation identities', { body: s.actors, response: { 200: s.actorsResponse } },
    async req => provision(db, app.jwt.sign, req.body), 30)

  const all = ['admin', 'customer', 'restaurant', 'rider']
  const response = { 200: s.orderResponse }
  endpoint('POST', '/orders', ['customer'], 'Place an order', {
    headers: { ...s.object({ 'idempotency-key': s.id }), additionalProperties: true },
    body: s.createOrder, response: { ...response, 201: s.orderResponse }
  }, async (req, reply) => {
    const { order, replay } = orders.create(req.user.sub, req.headers['idempotency-key'], req.body)
    reply.code(replay ? 200 : 201)
    return snapshot(sql, order)
  })
  endpoint('GET', '/orders/:id', all, 'Read an authorized order', { response },
    async req => snapshot(sql, orders.read(req.params.id, req.user)))

  function changed(order) {
    if (order.rider_id) hub.riderChanged(order.rider_id)
    if (!order.rider_id || ['CANCELLED', 'DELIVERED'].includes(order.status)) hub.publish(order.id)
    return snapshot(sql, order)
  }
  endpoint('POST', '/orders/:id/status', all, 'Advance or cancel an order', { body: s.status, response },
    async req => changed(orders.change(req.params.id, req.body.status, req.user)))
  endpoint('GET', '/orders/:id/track', ['customer', 'admin'], 'Stream update events over SSE', {
    response: { 200: { description: 'SSE with a JSON order snapshot per update event',
      content: { 'text/event-stream': { schema: { type: 'string' } } } } }
  }, hub.subscribe, 60)

  endpoint('POST', '/riders/:id/location', ['rider'], 'Update rider position', { body: s.point, response: { 200: s.locationResponse } }, async req => {
    const { lat, lng } = req.body
    const timestamp = Date.now()
    sql('UPDATE actors SET lat=?,lng=?,seen=? WHERE id=?').run(lat, lng, timestamp, req.params.id)
    hub.riderChanged(req.params.id)
    return { lat, lng, timestamp }
  }, 120)
  endpoint('GET', '/riders/:id/offers', ['rider'], 'List open offers', { response: { 200: s.offersResponse } }, async req => ({
    offers: sql(`SELECT f.id AS offer_id,f.order_id FROM offers f JOIN actors a ON f.rider_id=a.id
      WHERE f.rider_id=? AND f.state='PENDING' AND f.expires>? AND a.seen>? ORDER BY f.expires`)
      .all(req.params.id, Date.now(), Date.now() - onlineMs)
  }), 3000)
  endpoint('POST', '/riders/:id/offers/:offerId/accept', ['rider'], 'Accept within 30 seconds', { response },
    async req => changed(orders.accept(req.params.id, req.params.offerId)))
  endpoint('GET', '/riders/:id/route', ['rider'], 'List combined pickup and delivery stops', { response: { 200: s.routeResponse } }, async req => {
    const position = sql('SELECT lat,lng FROM actors WHERE id=?').get(req.params.id)
    return { stops: route(sql, req.params.id, position) }
  })
  endpoint('POST', '/support/ask', ['customer', 'admin'], 'Ask about location or delay', { body: s.support, response: { 200: s.supportResponse } },
    async req => ask({ sql, orders }, req.user, req.body), 60)

  endpoint('GET', '/admin/delays', ['admin'], 'Classify the 100 least recently updated open orders',
    { response: { 200: s.delayReport } }, async () => delayReport(sql), 60)

  // Authenticate the exact bytes before interpreting any webhook fields.
  app.removeContentTypeParser('application/json')
  const parse = app.getDefaultJsonParser('error', 'error')
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
    if (req.routeOptions.url === '/api/payments/webhook') {
      try {
        verifySignature(req.headers['x-signature'], body, webhookSecret)
      } catch (err) {
        return done(err)
      }
    }
    if (!body.length && req.routeOptions.url?.endsWith('/accept')) return done(null, {})
    parse(req, body.toString('utf8'), done)
  })
  endpoint('POST', '/payments/webhook', null, 'Verify and record payment once', {
    body: s.payment, response: { 200: s.paymentResponse },
    headers: {
      ...s.object({ 'x-signature': { type: 'string', description: 't=<seconds>,v1=<HMAC-SHA256>' } }),
      additionalProperties: true
    }
  }, async req => {
    const id = orders.pay(req.body)
    hub.publish(id)
    return { received: true, order_id: id }
  }, 3000)
  return app
}
