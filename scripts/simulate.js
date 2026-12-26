import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { build } from '../src/app.js'

const count = Number(process.argv[2] ?? 200)
assert.ok(Number.isInteger(count) && count > 0 && count <= 500)
const paced = process.argv.includes('--paced')
const secret = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test'
const remote = process.env.BASE_URL
const dir = remote ? null : mkdtempSync(join(tmpdir(), 'tomato-sim-'))
const app = remote ? null : await build({
  path: join(dir, 'sim.db'), jwtSecret: randomUUID(), webhookSecret: secret, enableEval: true
})
const base = remote || await app.listen({ host: '127.0.0.1', port: 0 })

async function api(path, actor, body, headers = {}) {
  const res = await fetch(base + '/api/' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...actor && { authorization: 'Bearer ' + actor.token }, ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
  })
  if (!res.ok) throw new Error(path + ' ' + res.status + ' ' + await res.text())
  return res.json()
}
async function pool(list, fn) {
  const iterator = list.entries()
  await Promise.all(Array.from({ length: 20 }, async () => {
    for (const [i, value] of iterator) await fn(value, i)
  }))
}
const near = { lat: 12.97, lng: 77.59 }

// Keep an actual customer subscription open from placement to delivery.
async function watchOrder(id, response) {
  let buffer = ''
  let rider = null
  let lastPing
  let moved = false
  const stages = []
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const frames = (buffer + chunk).split('\n\n')
    buffer = frames.pop()
    for (const frame of frames) {
      const line = frame.split('\n').find(line => line.startsWith('data:'))
      if (!line) continue
      const order = JSON.parse(line.slice(5))
      assert.equal(order.id, id)
      if (order.status !== stages.at(-1)) stages.push(order.status)
      if (order.rider_id) {
        rider ??= order.rider_id
        assert.equal(order.rider_id, rider)
      }
      if (order.status === 'PICKED_UP') {
        assert.ok(order.eta_seconds > 0)
        const point = order.rider_location
        if (lastPing && point.timestamp > lastPing.timestamp &&
            (point.lat !== lastPing.lat || point.lng !== lastPing.lng)) moved = true
        lastPing = point
      }
      if (order.status === 'DELIVERED') {
        assert.equal(order.eta_seconds, 0)
        assert.equal(order.rider_location, null)
      }
    }
  }
  assert.deepEqual(stages, ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'])
  assert.ok(moved, 'Missing live movement for ' + id)
  return rider
}

async function simulate() {
  const start = Date.now()
  const { riders, restaurants, customers } = await api('eval/actors', null, {
    riders: 100, customers: count, restaurants: 10, rider_capacity: 2, near
  })
  const orders = new Map()
  const assigned = new Map()
  const active = new Map(riders.map(r => [r.id, new Map()]))
  const status = (id, actor, status) => api('orders/' + id + '/status', actor, { status })
  let peak = 0
  let pings = 0
  let batches = 0
  let delivered = 0
  const readyAt = new Map()
  const latencies = []
  const streams = new Map()
  let streamError
  let duplicateAssignments = 0
  let capacityViolations = 0
  let nextPing = start
  async function move() {
    const elapsed = Date.now() - start
    nextPing += 5000
    await pool(riders, async (r, i) => {
      const angle = 2 * Math.PI * i / riders.length
      const progress = (1 - Math.cos(elapsed / 6500)) / 2
      await api('riders/' + r.id + '/location', r, {
        lat: near.lat + progress * 0.01 + Math.sin(angle) * 0.004,
        lng: near.lng + Math.cos(angle) * 0.004
      })
      pings++
    })
  }
  await move()
  async function place(customer, i) {
    const restaurant = restaurants[i % restaurants.length]
    const { id, total } = await api('orders', customer, {
      restaurant_id: restaurant.id, items: [{ name: 'Lunch', quantity: 1, price: 15900 }]
    }, { 'idempotency-key': randomUUID() })
    if (paced) {
      const response = await fetch(base + '/api/orders/' + id + '/track', {
        headers: { authorization: 'Bearer ' + customer.token }, signal: AbortSignal.timeout(30_000)
      })
      assert.equal(response.status, 200)
      streams.set(id, watchOrder(id, response).catch(error => { streamError ??= error }))
    }
    const t = Math.floor(Date.now() / 1000)
    const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: total } }
    const sig = createHmac('sha256', secret).update(t + '.' + JSON.stringify(event)).digest('hex')
    await api('payments/webhook', null, event, { 'x-signature': 't=' + t + ',v1=' + sig })
    await status(id, restaurant, 'ACCEPTED')
    const ready = await status(id, restaurant, 'READY')
    readyAt.set(id, ready.updated_at)
    orders.set(id, customer)
  }
  let sent = 0
  while (delivered < count) {
    if (streamError) throw streamError
    const target = paced ? Math.min(count, 1 + Math.floor((Date.now() - start) * count / 105_000)) : count
    if (target > sent) {
      await pool(customers.slice(sent, target), (c, i) => place(c, sent + i))
      sent = target
    }
    if (Date.now() - start > 120_000) throw new Error('Timed out with ' + delivered + ' delivered')
    if (Date.now() >= nextPing) await move()
    await pool(riders, async r => {
      const jobs = active.get(r.id)
      const { offers } = await api('riders/' + r.id + '/offers', r)
      for (const { offer_id, order_id } of offers) {
        assert.ok(orders.has(order_id), 'Use a clean evaluation server')
        const order = await api('riders/' + r.id + '/offers/' + offer_id + '/accept', r, {})
        assert.equal(order.rider_id, r.id)
        assert.equal(order.id, order_id)
        if (assigned.has(order.id)) duplicateAssignments++
        assert.equal(duplicateAssignments, 0, 'Double assignment')
        latencies.push(order.updated_at - readyAt.get(order.id))
        assigned.set(order.id, r.id)
        jobs.set(order.id, Date.now())
        peak = Math.max(peak, jobs.size)
        if (jobs.size > r.capacity) capacityViolations++
        assert.equal(capacityViolations, 0, 'Over capacity')
        if (jobs.size === 2) batches++
        await status(order.id, r, 'PICKED_UP')
      }
      for (const [id, since] of jobs) {
        if (Date.now() - since < (paced ? 8000 : 5300)) continue
        await status(id, r, 'DELIVERED')
        jobs.delete(id)
        delivered++
      }
    })
    if (delivered < count) await sleep(paced ? 400 : 250)
  }
  assert.equal(orders.size, count)
  await pool([...orders], async ([id, customer]) => {
    const final = await api('orders/' + id, customer)
    if (paced) {
      const streamedRider = await streams.get(id)
      if (streamError) throw streamError
      assert.equal(streamedRider, final.rider_id)
    }
    assert.equal(final.rider_id, assigned.get(id))
    assert.equal(final.status, 'DELIVERED')
  })
  assert.equal(assigned.size, count)
  latencies.sort((a, b) => a - b)
  const percentile = p => latencies[Math.ceil(latencies.length * p) - 1]
  const elapsedSeconds = (Date.now() - start) / 1000
  console.log({ orders: count, riders: riders.length, delivered, pings, peak, batches, verifiedStreams: streams.size,
    duplicateAssignments, capacityViolations, elapsedSeconds,
    readyToAcceptanceMs: { p50: percentile(0.50), p95: percentile(0.95), max: latencies.at(-1) } })
  assert.ok(elapsedSeconds <= 120, 'Exceeded two-minute budget')
}
try {
  await simulate()
} finally {
  if (app) {
    await app.close()
    rmSync(dir, { recursive: true })
  }
}
