import { check } from './domain.js'
import { snapshot } from './tracking.js'
import { onlineMs } from './geo.js'

// A small local multinomial Naive Bayes model. Its only output is a tool plan.
const examples = {
  tracking: [
    'where is my order', 'track my delivery', 'when will it arrive', 'show rider location',
    'what is the status', 'where is my food', 'eta please', 'how far away is the rider',
    'track my order', 'order update', 'can I get my order status', 'where is it',
    'when is my order coming', 'how long until delivery', 'where is my rider', 'arrival time',
    'update on my food', 'tracking update'
  ],
  delay: [
    'why is it late', 'why is my order delayed', 'what is taking so long', 'reason for delay',
    'still waiting for delivery', 'why has it not arrived', 'my food is late', 'what happened',
    'what is the delay', 'why is my order running late', 'why the delay', 'is it delayed',
    'why has my food taken so long', 'slow delivery', 'waiting for my order', 'how late will my order be'
  ],
  other: ['refund my order', 'cancel my order', 'edit address', 'change payment', 'hello', 'contact support',
    'cancel the delivery', 'change my order', 'refund payment', 'update my address', 'replace my food']
}
// Shared filler words such as "my order" carry little intent information.
const filler = new Set('a the my our is can i me it order please for has and to get'.split(' '))
const tokens = s => (s.toLowerCase().match(/[a-z]+/g) ?? []).filter(word => !filler.has(word))
const vocabulary = new Set()
const models = Object.entries(examples).map(([intent, phrases]) => {
  const words = tokens(phrases.join(' '))
  const counts = new Map()
  for (const word of words) {
    vocabulary.add(word)
    counts.set(word, (counts.get(word) ?? 0) + 1)
  }
  return { intent, counts, size: words.length }
})
export function classify(text) {
  const known = tokens(text).filter(w => vocabulary.has(w))
  if (!known.length) return 'other'
  const scores = models.map(({ intent, counts, size }) => ({
    intent, score: known.reduce((n, word) => n + Math.log(((counts.get(word) ?? 0) + 1) /
      (size + vocabulary.size)), 0)
  }))
  return scores.sort((a, b) => b.score - a.score)[0].intent
}

export function diagnose(order, offer) {
  const reason = (code, detail) => ({ code, detail })
  if (order.status === 'PLACED') return order.paid
    ? reason('RESTAURANT_CONFIRMATION', 'The restaurant has not accepted the paid order yet.')
    : reason('PAYMENT_PENDING', 'Payment has not been confirmed.')
  if (order.status === 'ACCEPTED') return reason('PREPARATION', 'The restaurant has not marked the food ready.')
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return reason('CLOSED', 'This order is closed.')
  if (!order.rider_id) {
    return offer ? reason('OFFER_PENDING', 'A rider has an offer and has not accepted yet.')
      : reason('DISPATCH_PENDING', 'The food is ready and a rider has not been assigned.')
  }
  if (!order.rider_online) return reason('STALE_LOCATION', 'The last rider update is at least a minute old.')
  if (order.status === 'READY') return reason('AWAITING_PICKUP', 'A rider is assigned. Pickup has not been recorded.')
  return reason('IN_TRANSIT', 'The rider has picked up the order. No specific delay cause is confirmed.')
}

function pending(sql, id) {
  const now = Date.now()
  return sql(`SELECT 1 FROM offers f JOIN actors a ON a.id=f.rider_id
    WHERE f.order_id=? AND f.state='PENDING' AND f.expires>? AND a.seen>?`)
    .get(id, now, now - onlineMs)
}

function delayFor(sql, order) {
  return diagnose(order, order.status === 'READY' && !order.rider_id && pending(sql, order.id))
}

export function ask({ sql, orders }, user, { question, order_id }) {
  const intent = classify(question)
  check(intent !== 'other', 400, 'UNSUPPORTED', 'Ask about order location, ETA or delays')
  if (!order_id) {
    check(user.role === 'customer', 400, 'ORDER_REQUIRED', 'Specify an order_id')
    order_id = sql('SELECT id FROM orders WHERE customer_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1')
      .get(user.sub)?.id
    check(order_id, 404, 'NOT_FOUND', 'No orders found')
  }
  const toolCalls = []
  const tools = {
    getOrder: () => orders.read(order_id, user),
    getTracking: row => snapshot(sql, row),
    classifyDelay: order => delayFor(sql, order)
  }
  function call(name, input) {
    const result = tools[name](input)
    toolCalls.push(name)
    return result
  }
  const order = call('getTracking', call('getOrder'))
  const delay = call('classifyDelay', order)
  return formatAnswer(order, delay, intent, toolCalls)
}

export function formatAnswer(order, delay, intent, toolCalls) {
  const order_id = order.id
  const facts = ['Order ' + order.id + ' is ' + order.status + '.', delay.detail]
  if (intent === 'delay' && delay.code !== 'CLOSED') {
    facts.push('Time since the last order update is about ' + Math.floor((Date.now() - order.updated_at) / 60_000) + ' min.')
  }
  if (delay.code === 'STALE_LOCATION') {
    facts.push('A current ETA is unavailable.')
  }
  if (order.rider_online) {
    facts.push('Rider at ' + order.rider_location.lat.toFixed(5) + ', ' + order.rider_location.lng.toFixed(5) + '.')
    if (order.eta_seconds !== null) facts.push('Estimated arrival in ' + Math.ceil(order.eta_seconds / 60) + ' min.')
  }
  return {
    answer: facts.join(' '), intent, order_id, status: order.status, delay_reason: delay.code,
    eta_seconds: order.eta_seconds, rider_location: order.rider_location,
    tool_calls: toolCalls
  }
}

// Age indicates time since the order changed. A long wait alone cannot establish a cause.
export function delayReport(sql) {
  const now = Date.now()
  const rows = sql(`SELECT o.id,o.status,o.updated_at,o.paid_at IS NOT NULL AS paid,
      o.rider_id,a.seen>? AS rider_online
    FROM orders o LEFT JOIN actors a ON a.id=o.rider_id
    WHERE o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP')
    ORDER BY o.updated_at,o.id LIMIT 100`).all(now - onlineMs)
  return { orders: rows.map(row => ({
    order_id: row.id, status: row.status, delay_reason: delayFor(sql, row).code,
    age_seconds: Math.max(0, Math.floor((now - row.updated_at) / 1000))
  })) }
}
