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

function createAdmin(app) {
  const id = randomUUID()
  app.store.sql("INSERT INTO actors(id,role,lat,lng,capacity) VALUES(?,'admin',0,0,1)").run(id)
  return { id, token: app.jwt.sign({ sub: id, role: 'admin' }, { expiresIn: '1h' }) }
}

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
  const admin = createAdmin(app)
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

test('actor identity, malformed URLs, token expiry and OpenAPI required fields', async t => {
  const { app, request, customer, url, store } = await fixture(t, { worker: false })
  for (const [sub, role, expiresIn] of [
    [randomUUID(), 'customer', '24h'], [store.id, 'customer', '24h'], [customer.id, 'customer', '-1h']
  ]) {
    const token = app.jwt.sign({ sub, role }, { expiresIn })
    await request({ token }, 'orders', { restaurant_id: store.id, total: 123 }, 401, { 'idempotency-key': 'gone' })
  }
  await request(customer, 'orders/%', undefined, 400)
  await request(customer, 'orders/' + 'x'.repeat(121), undefined, 414)
  const docs = await (await fetch(url + '/docs/json')).json()
  for (const [path, header] of [['orders', 'idempotency-key'], ['payments/webhook', 'x-signature']]) {
    const route = docs.paths['/api/' + path].post
    assert.ok(route.parameters.some(p => p.in === 'header' && p.name === header && p.required))
  }
})

test('idempotency distinguishes IDs from item names and scopes keys to the customer', async t => {
  const { customers: [first, second], request, store } = await fixture(t, { worker: false })
  const submit = (who, item, code) => request(who, 'orders', {
    restaurant_id: store.id, items: [{ quantity: 3, ...item }]
  }, code, { 'idempotency-key': 'same' })
  const order = await submit(first, { item_id: 'A', unit_price: 199 }, 201)
  assert.deepEqual(order.items, [{ item_id: 'A', price: 199, quantity: 3 }])
  assert.equal(order.total, 597)
  assert.equal((await submit(first, { price: 199, item_id: 'A' }, 200)).id, order.id)
  await submit(first, { name: 'A', price: 199 }, 409)
  await submit(first, { item_id: 'B', price: 199 }, 409)
  assert.notEqual((await submit(second, { name: 'A', price: 199 }, 201)).id, order.id)
  await submit(first, { price: 0, name: 'A' }, 400)
})

test('payment race records exactly one event and rejects stale, future, missing and tampered signatures', async t => {
  const { app, pay, create, request } = await fixture(t)
  const order = await create()
  await request(null, 'payments/webhook', { id: 'event', type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total } }, 401)
  await pay(order, 401, 'future', order.total, Math.floor(Date.now() / 1000) + 3600)
  await pay(order, 401, 'tamper', order.total, undefined, true)
  assert.equal(app.store.sql('SELECT paid_at FROM orders WHERE id=?').get(order.id).paid_at, null)
  const codes = await Promise.all(Array.from({ length: 20 }, (_, i) => pay(order, null, 'event' + (i % 3))))
  assert.equal(codes.filter(c => c === 200).length, 1)
  assert.equal(codes.filter(c => c === 409).length, 19)
  assert.equal(app.store.sql('SELECT count(*) n FROM payments').get().n, 1)
})

test('an offline rider stops holding a slot, but a fresh ping preserves the original 30s deadline', async t => {
  const { app, riders: [a, b], ping, ready, offers, accept } = await fixture(t, { worker: false })
  const { sql } = app.store
  await ping(a)
  await ping(b, { ...near, lat: near.lat + 0.002 })
  await ready()
  const start = Date.now()
  sql('UPDATE actors SET seen=? WHERE id=?').run(start - 59_000, a.id)
  dispatchOne(app.store, () => start)
  const [offer] = await offers(a)
  assert.equal(sql('SELECT due FROM jobs').get().due, start + 1000)
  sql('UPDATE actors SET seen=? WHERE id=?').run(start - 58_000, a.id)
  dispatchOne(app.store, () => start + 1000)
  assert.equal((await offers(a))[0].offer_id, offer.offer_id)
  assert.equal(sql('SELECT expires FROM offers').get().expires, start + 30_000)
  dispatchOne(app.store, () => start + 2000)
  await accept(a, offer, 409)
  const [replacement] = await offers(b)
  assert.equal(replacement.order_id, offer.order_id)
  await accept(b, replacement)
})

test('support handles common phrasing, refuses unrelated requests, and shares observed reasons with ops', async t => {
  const { app, customer, store, request, create, status, pay, ping, riders: [r], accept, offers } =
    await fixture(t, { worker: false })
  const admin = createAdmin(app)
  const ask = (question, expected = 200) => request(customer, 'support/ask', { question }, expected)
  await ask('where is my order?', 404)
  const order = await create()
  await request(customer, 'admin/delays', undefined, 403)
  for (const question of ['track my order', 'order update', 'can I get my order status?', 'ETA?', 'Where is my order?']) {
    const answer = await ask(question)
    assert.equal(answer.intent, 'tracking')
    assert.equal(answer.status, 'PLACED')
    assert.equal(answer.order_id, order.id)
    assert.equal(answer.delay_reason, 'PAYMENT_PENDING')
    assert.deepEqual(answer.tool_calls, ['getOrder', 'getTracking', 'classifyDelay'])
  }
  await ask('cancel my order', 400)
  await ask('refund my order', 400)
  async function reason(code) {
    const answer = await ask('What is the delay?')
    assert.equal(answer.intent, 'delay')
    assert.equal(answer.delay_reason, code)
    const report = await request(admin, 'admin/delays')
    assert.equal(report.orders[0].delay_reason, code)
    assert.equal(report.orders[0].order_id, order.id)
    assert.ok(report.orders[0].age_seconds >= 0)
    return answer
  }
  await pay(order)
  await reason('RESTAURANT_CONFIRMATION')
  await status(store, order.id, 'ACCEPTED')
  await reason('PREPARATION')
  await status(store, order.id, 'READY')
  await reason('DISPATCH_PENDING')
  await ping(r)
  dispatchOne(app.store)
  await reason('OFFER_PENDING')
  await accept(r, (await offers(r))[0])
  await reason('AWAITING_PICKUP')
  app.store.sql('UPDATE actors SET seen=? WHERE id=?').run(Date.now() - 60_000, r.id)
  const stale = await reason('STALE_LOCATION')
  assert.equal(stale.eta_seconds, null)
  assert.ok(!stale.answer.includes('Rider at'))
  await ping(r)
  await status(r, order.id, 'PICKED_UP')
  await reason('IN_TRANSIT')
  await status(r, order.id, 'DELIVERED')
  assert.deepEqual((await request(admin, 'admin/delays')).orders, [])
  assert.equal((await ask('where is my order?')).rider_location, null)
})

test('queued READY order and pending offer survive service restarts without a second assignment', async t => {
  const { app, riders: [r], ping, path, ready } = await fixture(t, { worker: false, riders: 1 })
  await ping(r)
  const order = await ready()
  await app.close()
  const options = { path, jwtSecret: 'x'.repeat(32), webhookSecret: secret }
  const headers = { authorization: 'Bearer ' + r.token }
  const url = '/api/riders/' + r.id + '/offers'
  const restarted = await build(options)
  let offer
  try {
    offer = await eventually(async () => (await restarted.inject({ url, headers })).json().offers[0])
    assert.equal(offer.order_id, order.id)
  } finally {
    await restarted.close()
  }
  const recovered = await build(options)
  try {
    const list = (await recovered.inject({ url, headers })).json().offers
    assert.deepEqual(list, [offer])
    const response = await recovered.inject({
      method: 'POST', url: url + '/' + offer.offer_id + '/accept',
      headers: { ...headers, 'content-type': 'application/json' }
    })
    assert.equal(response.statusCode, 200)
    assert.equal(response.json().rider_id, r.id)
    assert.equal(recovered.store.sql('SELECT COUNT(*) n FROM jobs').get().n, 0)
    assert.equal(recovered.store.sql('SELECT COUNT(*) n FROM offers').get().n, 1)
    assert.equal(recovered.store.sql('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(recovered.store.sql('PRAGMA foreign_key_check').all().length, 0)
  } finally {
    await recovered.close()
  }
})

test('an assigned cancellation releases the slot and removes location and route access', async t => {
  const { app, request, customer, riders: [r], ping, ready, accept, offers, store, status } =
    await fixture(t, { worker: false, riders: 1 })
  const first = await ready()
  await ping(r)
  dispatchOne(app.store)
  await accept(r, (await offers(r))[0])
  const cancelled = await status(store, first.id, 'CANCELLED')
  assert.equal(cancelled.rider_location, null)
  assert.equal(cancelled.eta_seconds, null)
  assert.deepEqual((await request(r, 'riders/' + r.id + '/route')).stops, [])
  await status(r, first.id, 'PICKED_UP', 409)
  const second = await ready()
  dispatchOne(app.store)
  assert.equal((await offers(r))[0].order_id, second.id)
  await ping(r, { ...near, lat: near.lat + 0.001 })
  assert.equal((await request(customer, 'orders/' + first.id)).rider_location, null)
})

test('moving a rider updates one spatial record, including across the date line', async t => {
  const { app, riders: [a, b], ping, store, ready, offers } = await fixture(t, { worker: false })
  app.store.sql('UPDATE actors SET lat=0,lng=179.999 WHERE id=?').run(store.id)
  await ping(a, { lat: 0, lng: 160 })
  await ping(b, { lat: 0, lng: 179.99 })
  await ping(a, { lat: 0, lng: -179.999 })
  const order = await ready()
  dispatchOne(app.store)
  assert.equal((await offers(a))[0].order_id, order.id)
  assert.equal((await offers(b)).length, 0)
  assert.equal(app.store.sql('SELECT count(*) n FROM geo').get().n, 2)
})

// Opt in to a real-minute check in addition to the deterministic boundary tests.
if (process.env.TEST_REAL_TIMERS === '1') {
  test('wall clock expiry, reassignment, offline detection and reconnection', { timeout: 75_000 }, async t => {
    const { request, customer, riders: [a, b], ping, ready, offers, accept } = await fixture(t)
    await ping(a)
    const { timestamp } = await ping(b, { ...near, lat: near.lat + 0.002 })
    const { id } = await ready()
    const first = await eventually(async () => (await offers(a))[0])
    const receivedAt = Date.now()
    await sleep(28_000)
    assert.equal((await offers(a))[0].offer_id, first.offer_id)
    await sleep(2100)
    const next = await eventually(async () => (await offers(b))[0])
    t.diagnostic('Time between observed offers in ms ' + (Date.now() - receivedAt))
    assert.equal(first.order_id, id)
    assert.equal(next.order_id, id)
    await accept(a, first, 409)
    const assigned = await accept(b, next)
    assert.ok(assigned.rider_online)
    await sleep(Math.max(0, timestamp + 60_100 - Date.now()))
    const offline = await request(customer, 'orders/' + id)
    assert.equal(offline.rider_online, false)
    assert.equal(offline.eta_seconds, null)
    assert.equal(offline.rider_id, b.id)
    await ping(b)
    const resumed = await request(customer, 'orders/' + id)
    assert.ok(resumed.rider_online && resumed.eta_seconds > 0)
    assert.equal(resumed.rider_id, b.id)
  })
}

test('a valid large order can stream past the socket high-water mark and close cleanly', async t => {
  const { url, customer, store, request, status } = await fixture(t, { worker: false })
  const items = Array(100).fill({ name: '🍅'.repeat(120), item_id: 'é'.repeat(63), quantity: 1, price: 1 })
  const order = await request(customer, 'orders', { restaurant_id: store.id, items }, 201,
    { 'idempotency-key': randomUUID() })
  assert.ok(Buffer.byteLength(JSON.stringify(order)) > 65536)
  const response = await fetch(url + '/api/orders/' + order.id + '/track', {
    headers: { authorization: 'Bearer ' + customer.token }, signal: AbortSignal.timeout(4000)
  })
  await status(customer, order.id, 'CANCELLED')
  const frames = (await response.text()).trim().split('\n\n')
  const events = frames.map(frame => JSON.parse(frame.split('data: ')[1]))
  assert.equal(events[0].status, 'PLACED')
  assert.equal(events[0].items.length, items.length)
  assert.equal(events.at(-1).status, 'CANCELLED')
})

test('eight independent SQLite writers contend for a single active assignment', async t => {
  const { path, app, ready, ping, riders: [r], offers } = await fixture(t, { worker: false })
  await ping(r)
  const { id } = await ready()
  dispatchOne(app.store)
  const [offer] = await offers(r)
  const workers = Array.from({ length: 8 }, () => new Worker(new URL('../scripts/accept-race.js', import.meta.url), {
    workerData: { path, rider: r.id, offer: offer.offer_id }
  }))
  try {
    await Promise.all(workers.map(w => once(w, 'message')))
    const pending = workers.map(w => once(w, 'message'))
    workers.forEach(w => w.postMessage('accept'))
    const results = (await Promise.all(pending)).flat()
    assert.deepEqual(results.filter(m => m.status === 200), [{ status: 200, rider: r.id }])
    assert.equal(results.filter(m => m.status === 409).length, workers.length - 1)
    assert.equal(app.store.sql('SELECT rider_id FROM orders WHERE id=?').get(id).rider_id, r.id)
    assert.equal(app.store.sql("SELECT count(*) n FROM offers WHERE state='ACTIVE'").get().n, 1)
  } finally {
    await Promise.all(workers.map(w => w.terminate()))
  }
})

test('writer contention returns a retryable error and leaves the idempotency key usable', async t => {
  const { create, path, app } = await fixture(t, { worker: false })
  const db = (await import('../src/db.js')).connect(path)
  app.store.sql('PRAGMA busy_timeout=15').run()
  try {
    db.sql('BEGIN IMMEDIATE').run()
    const response = await create('busy-key', 503)
    assert.equal(response.error.code, 'BUSY')
    db.sql('COMMIT').run()
  } finally {
    db.close()
  }
  const order = await create('busy-key', 201)
  assert.equal((await create('busy-key', 200)).id, order.id)
})

test('a fresh visitor can open the API docs and find all required operations', async t => {
  const { url } = await fixture(t, { worker: false })
  const docs = await fetch(url)
  assert.equal(docs.status, 200)
  assert.match(docs.url, /\/docs\/?$/)
  assert.match(await docs.text(), /swagger-ui/i)
  const api = await (await fetch(url + '/docs/json')).json()
  for (const endpoint of [
    'post /api/orders', 'post /api/orders/{id}/status', 'get /api/orders/{id}',
    'get /api/orders/{id}/track', 'post /api/riders/{id}/location',
    'post /api/riders/{id}/offers/{offerId}/accept', 'get /api/riders/{id}/offers',
    'post /api/payments/webhook', 'post /api/eval/actors', 'post /api/support/ask'
  ]) {
    const [method, path] = endpoint.split(' ')
    assert.ok(api.paths[path]?.[method], endpoint)
  }
})
