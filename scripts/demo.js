import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const base = (process.env.BASE_URL || 'http://127.0.0.1:' + (process.env.PORT || 3107)) + '/api'
async function call(path, actor, body, headers = {}) {
  const response = await fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...actor && { authorization: 'Bearer ' + actor.token }, ...headers },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
  })
  if (!response.ok) throw new Error(path + ' ' + await response.text())
  return response.json()
}
const near = { lat: 19.075 + Math.random() * 0.1, lng: 72.87 }
const { customers: [customer], restaurants: [store], riders: [rider] } = await call('/eval/actors', null, {
  customers: 1, restaurants: 1, riders: 1, rider_capacity: 2, near
})
const riderPath = '/riders/' + rider.id
await call(riderPath + '/location', rider, near)
const { id, total } = await call('/orders', customer, { restaurant_id: store.id, total: 12500 },
  { 'idempotency-key': randomUUID() })
const path = '/orders/' + id
console.log('Following order', id)
const stream = await fetch(base + path + '/track', {
  headers: { authorization: 'Bearer ' + customer.token }, signal: AbortSignal.timeout(60000)
})
if (!stream.ok) throw new Error(await stream.text())
async function follow() {
  let buffer = ''
  for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk
    const frames = buffer.split('\n\n')
    buffer = frames.pop()
    for (const frame of frames) {
      const event = JSON.parse(frame.split('data: ')[1])
      console.log(event.status, event.paid ? 'paid' : 'unpaid', 'ETA (s)', event.eta_seconds,
        event.rider_location?.lat ?? '')
    }
  }
}
async function deliver() {
  const event = { id: randomUUID(), type: 'payment.succeeded', data: { order_id: id, amount: total } }
  const t = Math.floor(Date.now() / 1000)
  const mac = createHmac('sha256', process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test')
    .update(t + '.' + JSON.stringify(event)).digest('hex')
  await call('/payments/webhook', null, event, { 'x-signature': 't=' + t + ',v1=' + mac })
  await call(path + '/status', store, { status: 'ACCEPTED' })
  await call(path + '/status', store, { status: 'READY' })
  let offer
  for (let i = 0; !offer && i < 50; i++) {
    await sleep(100)
    offer = (await call(riderPath + '/offers', rider)).offers.find(o => o.order_id === id)
  }
  if (!offer) throw new Error('No offer for demo rider. Use an idle evaluation server.')
  await call(riderPath + '/offers/' + offer.offer_id + '/accept', rider, {})
  await call(path + '/status', rider, { status: 'PICKED_UP' })
  for (const step of [0.003, 0.006, 0.01]) {
    await sleep(500)
    await call(riderPath + '/location', rider, { ...near, lat: near.lat + step })
  }
  console.log((await call('/support/ask', customer, { order_id: id, question: 'Where is my order?' })).answer)
  await call(path + '/status', rider, { status: 'DELIVERED' })
}
await Promise.all([follow(), deliver()])
