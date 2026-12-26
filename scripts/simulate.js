import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { build } from '../src/app.js'

const count = Number(process.argv[2] ?? 200)
assert.ok(Number.isInteger(count) && count > 0 && count <= 500)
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
  let lastPing = 0
  async function move() {
    lastPing = Date.now()
    await pool(riders, async (r, i) => {
      const angle = 2 * Math.PI * i / riders.length
      const progress = Math.min(1, (lastPing - start) / 11000)
      await api('riders/' + r.id + '/location', r, {
        lat: near.lat + progress * 0.01 + Math.sin(angle) * 0.004,
        lng: near.lng + Math.cos(angle) * 0.004
      })
      pings++
    })
  }
  await move()
  await pool(customers, async (customer, i) => {
    const restaurant = restaurants[i % restaurants.length]
    const { id, total } = await api('orders', customer, {
      restaurant_id: restaurant.id, items: [{ name: 'Lunch', quantity: 1, price: 15900 }]
    }, { 'idempotency-key': randomUUID() })
    const t = Math.floor(Date.now() / 1000)
    const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: total } }
    const sig = createHmac('sha256', secret).update(t + '.' + JSON.stringify(event)).digest('hex')
    await api('payments/webhook', null, event, { 'x-signature': 't=' + t + ',v1=' + sig })
    await status(id, restaurant, 'ACCEPTED')
    await status(id, restaurant, 'READY')
    orders.set(id, customer)
  })
  assert.equal(orders.size, count)
  while (delivered < count) {
    if (Date.now() - start > 120_000) throw new Error('Timed out with ' + delivered + ' delivered')
    if (Date.now() - lastPing >= 5000) await move()
    await pool(riders, async r => {
      const jobs = active.get(r.id)
      const { offers } = await api('riders/' + r.id + '/offers', r)
      for (const { offer_id, order_id } of offers) {
        assert.ok(orders.has(order_id), 'Use a clean evaluation server')
        const order = await api('riders/' + r.id + '/offers/' + offer_id + '/accept', r, {})
        assert.equal(order.rider_id, r.id)
        assert.equal(order.id, order_id)
        assert.ok(!assigned.has(order.id), 'Double assignment')
        assigned.set(order.id, r.id)
        jobs.set(order.id, Date.now())
        peak = Math.max(peak, jobs.size)
        assert.ok(jobs.size <= r.capacity, 'Over capacity')
        if (jobs.size === 2) batches++
        await status(order.id, r, 'PICKED_UP')
      }
      for (const [id, since] of jobs) {
        if (Date.now() - since < 5300) continue
        await status(id, r, 'DELIVERED')
        jobs.delete(id)
        delivered++
      }
    })
    if (delivered < count) await sleep(250)
  }
  await pool([...orders], async ([id, customer]) => {
    const final = await api('orders/' + id, customer)
    assert.equal(final.rider_id, assigned.get(id))
    assert.equal(final.status, 'DELIVERED')
  })
  assert.equal(assigned.size, count)
  console.log({ orders: count, riders: riders.length, delivered, pings, peak, batches,
    duplicateAssignments: 0, capacityViolations: 0, elapsedSeconds: (Date.now() - start) / 1000 })
}
try {
  await simulate()
} finally {
  if (app) {
    await app.close()
    rmSync(dir, { recursive: true })
  }
}
