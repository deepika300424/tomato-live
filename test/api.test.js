import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from '../src/app.js'
import { dispatchOne } from '../src/dispatch.js'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'

const secret = 'test_webhook'
const near = { lat: 12.97, lng: 77.59 }

async function fixture(t, { worker = true, riders = 2, capacity = 1 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tomato-'))
  const path = join(dir, 'db')
  const app = await build({ path, worker, jwtSecret: 'x'.repeat(32), webhookSecret: secret, enableEval: true })
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true })
  })
  const url = await app.listen({ host: '127.0.0.1', port: 0 })
  async function request(actor, endpoint, payload, expected = 200, headers = {}) {
    const res = await fetch(url + '/api/' + endpoint, {
      method: payload === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...actor && { authorization: 'Bearer ' + actor.token }, ...headers },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload)
    })
    const data = await res.json()
    if (expected) assert.equal(res.status, expected, endpoint + ' ' + JSON.stringify(data.error))
    if (!res.ok) assert.ok(data.error.code && data.error.message)
    return expected ? data : res.status
  }
  const actors = await request(null, 'eval/actors', {
    riders, restaurants: 2, customers: 2, rider_capacity: capacity, near
  })
  const [store] = actors.restaurants
  const [customer] = actors.customers
  const ping = (r, p = near, status) => request(r, 'riders/' + r.id + '/location', p, status)
  const offers = async r => (await request(r, 'riders/' + r.id + '/offers')).offers
  const accept = (r, o, expected) => request(r, 'riders/' + r.id + '/offers/' + o.offer_id + '/accept', {}, expected)
  const create = (key = randomUUID(), expected = 201, total = 2500) =>
    request(customer, 'orders', { restaurant_id: store.id, total }, expected, { 'idempotency-key': key })
  const status = (actor, id, status, expected) => request(actor, 'orders/' + id + '/status', { status }, expected)
  function pay(order, expected, event = randomUUID(), amount = order.total, timestamp = Math.floor(Date.now() / 1000), tamper = false) {
    const raw = JSON.stringify({ id: event, type: 'payment.succeeded', data: { order_id: order.id, amount } }, null, 2)
    const sig = createHmac('sha256', secret).update(timestamp + '.' + raw).digest('hex')
    return request(null, 'payments/webhook', raw + (tamper ? ' ' : ''), expected, {
      'x-signature': 't=' + timestamp + ',v1=' + sig
    })
  }
  async function ready() {
    const order = await create()
    await pay(order)
    await status(store, order.id, 'ACCEPTED')
    return status(store, order.id, 'READY')
  }
  return { ...actors, store, customer, app, url, path, request, ping, offers, accept, create, status, pay, ready }
}

async function eventually(fn) {
  for (let i = 0; i < 100; i++) {
    const value = await fn()
    if (value) return value
    await sleep(30)
  }
  assert.fail('Worker did not reach expected condition')
}

test('auth, validation, docs, idempotency, payment signature, replay and legal transitions', async t => {
  const { url, request, customers, store, create, pay, customer, status, ping, riders } = await fixture(t)
  const docs = await (await fetch(url + '/docs/json')).json()
  assert.ok(docs.paths['/api/orders/{id}/track'].get)
  await request(null, 'orders', {}, 401)
  await request(store, 'orders', {}, 403)
  await request(customer, 'orders', { restaurant_id: store.id, total: 12 }, 400)
  await ping(riders[0], { lat: 91, lng: 0 }, 400)
  await request(riders[0], 'riders/' + riders[1].id + '/offers', undefined, 403)
  const responses = await Promise.all(Array.from({ length: 12 }, () => create('same-key', null)))
  assert.equal(responses.filter(n => n === 201).length, 1)
  assert.equal(responses.filter(n => n === 200).length, 11)
  const order = await create('same-key', 200)
  assert.equal(order.status, 'PLACED')
  await create('same-key', 409, 2501)
  await request(customers[1], 'orders/' + order.id, undefined, 403)
  await status(customer, order.id, 'ACCEPTED', 403)
  await status(store, order.id, 'READY', 409)
  await status(store, order.id, 'ACCEPTED', 409)
  await pay(order, 401, 'e', order.total, 100)
  await pay(order, 401, 'e', order.total, undefined, true)
  await pay(order, 422, 'e', 1)
  await pay(order, 200, 'e')
  await pay(order, 409, 'e')
  await pay(order, 409, 'other')
  await status(store, order.id, 'ACCEPTED')
  await status(customer, order.id, 'CANCELLED', 403)
  await status(store, order.id, 'CANCELLED')
  await status(store, order.id, 'READY', 409)
  const unpaid = await create()
  await status(customer, unpaid.id, 'CANCELLED')
  await pay(unpaid, 409)
})

test('offline and distant riders excluded, late accept rejected before sweep and next rider wins', async t => {
  const { app, riders, ping, ready, offers, accept, status, store } = await fixture(t, { worker: false, riders: 4 })
  const [a, b, c, d] = riders
  await ping(a, { ...near, lat: near.lat + 0.001 })
  await ping(b, { ...near, lat: near.lat + 0.002 })
  await ping(c)
  await ping(d, { ...near, lat: near.lat + 1 })
  const { sql } = app.store
  sql('UPDATE actors SET seen=? WHERE id=?').run(Date.now() - 60000, c.id)
  const order = await ready()
  assert.equal((await offers(a)).length, 0)
  dispatchOne(app.store)
  const [first] = await offers(a)
  assert.equal(first.order_id, order.id)
  assert.equal((await offers(b)).length, 0)
  await accept(b, first, 404)
  sql('UPDATE offers SET expires=?').run(Date.now())
  sql('UPDATE jobs SET due=?').run(Date.now())
  await accept(a, first, 409)
  dispatchOne(app.store)
  const [second] = await offers(b)
  await accept(a, first, 409)
  await status(store, order.id, 'CANCELLED')
  await accept(b, second, 409)
  assert.equal(sql('SELECT COUNT(*) n FROM jobs').get().n, 0)
})

test('independent dispatch threads race on disk, concurrent accepts cannot exceed capacity, completion frees slots', async t => {
  const { riders, ping, ready, path, offers, accept, status, request, app } = await fixture(t, { worker: false, capacity: 2 })
  await Promise.all(riders.map(r => ping(r)))
  await Promise.all(Array.from({ length: 12 }, ready))
  const threads = Array.from({ length: 4 }, () => new Worker(new URL('../src/worker.js', import.meta.url), { workerData: path }))
  t.after(() => Promise.all(threads.map(w => w.terminate())))
  await eventually(() => app.store.sql("SELECT count(*) n FROM offers WHERE state='PENDING'").get().n === 4)
  const seen = new Set()
  const work = []
  for (const rider of riders) {
    const list = await offers(rider)
    assert.equal(list.length, 2)
    for (const offer of list) {
      seen.add(offer.order_id)
      work.push([rider, offer])
    }
  }
  assert.equal(seen.size, 4)
  await Promise.all(work.map(async ([rider, offer]) => {
    const results = await Promise.all(Array.from({ length: 6 }, () => accept(rider, offer, null)))
    assert.deepEqual(results.sort(), [200, 409, 409, 409, 409, 409])
  }))
  const [r, o] = work[0]
  const { stops } = await request(r, 'riders/' + r.id + '/route')
  assert.equal(stops.length, 4)
  assert.ok(stops[3].eta_seconds > stops[1].eta_seconds)
  await status(riders[1], o.order_id, 'PICKED_UP', 403)
  await status(r, o.order_id, 'PICKED_UP')
  await status(r, o.order_id, 'DELIVERED')
  await eventually(async () => (await offers(r)).length === 1)
  assert.equal(app.store.sql("SELECT count(*) n FROM offers WHERE state IN ('PENDING','ACTIVE')").get().n, 4)
})

test('real SSE, rider motion, ETA, grounded support and privacy', async t => {
  const { url, customer, customers, request, riders: [r], ping, ready, accept, offers, status } = await fixture(t)
  await ping(r)
  const { id } = await ready()
  const track = 'orders/' + id + '/track'
  await request(customers[1], track, undefined, 403)
  await request(customers[1], 'support/ask', { question: 'where is my order?', order_id: id }, 403)
  const stream = await fetch(url + '/api/' + track, {
    headers: { authorization: 'Bearer ' + customer.token }, signal: AbortSignal.timeout(6000)
  })
  assert.match(stream.headers.get('content-type'), /text\/event-stream/)
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  async function event(predicate) {
    while (true) {
      if (!buffer.includes('\n\n')) {
        const chunk = await reader.read()
        assert.ok(!chunk.done)
        buffer += chunk.value
        continue
      }
      const frame = buffer.slice(0, buffer.indexOf('\n\n'))
      buffer = buffer.slice(frame.length + 2)
      const data = JSON.parse(frame.split('data: ')[1])
      if (predicate(data)) return data
    }
  }
  await event(data => data.status === 'READY')
  const offer = await eventually(async () => (await offers(r))[0])
  await accept(r, offer)
  await event(data => data.rider_id === r.id)
  await status(r, id, 'PICKED_UP')
  const picked = await event(data => data.status === 'PICKED_UP')
  const lat = near.lat + 0.009
  await ping(r, { ...near, lat })
  const moved = await event(data => data.rider_location.lat === lat)
  assert.ok(moved.eta_seconds < picked.eta_seconds)
  for (const [question, intent] of [['where is my order?', 'tracking'], ['why is it late?', 'delay']]) {
    const answer = await request(customer, 'support/ask', { order_id: id, question })
    assert.equal(answer.intent, intent)
    assert.equal(answer.status, 'PICKED_UP')
    assert.equal(answer.eta_seconds, moved.eta_seconds)
    assert.equal(answer.delay_reason, 'IN_TRANSIT')
  }
  await status(r, id, 'DELIVERED')
  assert.equal((await event(data => data.status === 'DELIVERED')).rider_location, null)
  await reader.cancel()
})

test('admin can inspect real orders, evaluation can be disabled, rate limits return structured errors', async t => {
  const { app, create, request, customer } = await fixture(t, { worker: false })
  const order = await create()
  const admin = { token: app.jwt.sign({ sub: randomUUID(), role: 'admin' }) }
  const answer = await request(admin, 'support/ask', { order_id: order.id, question: 'Why is it late?' })
  assert.equal(answer.delay_reason, 'PAYMENT_PENDING')
  assert.equal(answer.eta_seconds, null)
  for (let i = 0; i < 60; i++) {
    await request(customer, 'support/ask', { question: 'where is my order' })
  }
  await request(customer, 'support/ask', { question: 'where is my order' }, 429)
  const locked = await build({ path: ':memory:', worker: false, jwtSecret: randomUUID(), webhookSecret: secret })
  t.after(() => locked.close())
  assert.equal((await locked.inject({ method: 'POST', url: '/api/eval/actors', payload: {} })).statusCode, 404)
})

test('radius expands during a surge and normal dispatch ignores distant pings', async t => {
  const { app, riders: [r], ping, ready, offers } = await fixture(t, { worker: false, riders: 1 })
  await ping(r, { ...near, lat: near.lat + 0.055 })
  await ready()
  dispatchOne(app.store)
  assert.deepEqual(await offers(r), [])
  await Promise.all(Array.from({ length: 20 }, ready))
  dispatchOne(app.store)
  assert.equal((await offers(r)).length, 1)
})
