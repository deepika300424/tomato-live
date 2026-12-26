import { check } from './orders.js'
import { snapshot } from './tracking.js'

// A small local multinomial Naive Bayes model. Its only output is a tool plan.
const examples = {
  tracking: [
    'where is my order', 'track my delivery', 'when will it arrive', 'show rider location',
    'what is the status', 'where is my food', 'eta please', 'how far away is the rider'
  ],
  delay: [
    'why is it late', 'why is my order delayed', 'what is taking so long', 'reason for delay',
    'still waiting for delivery', 'why has it not arrived', 'my food is late', 'what happened'
  ],
  other: ['refund my order', 'cancel my order', 'edit address', 'change payment', 'hello', 'contact support']
}
const tokens = s => s.toLowerCase().match(/[a-z]+/g) ?? []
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
function classify(text) {
  const known = tokens(text).filter(w => vocabulary.has(w))
  if (!known.length) return 'other'
  const scores = models.map(({ intent, counts, size }) => ({
    intent, score: known.reduce((n, word) => n + Math.log(((counts.get(word) ?? 0) + 1) /
      (size + vocabulary.size)), 0)
  }))
  return scores.sort((a, b) => b.score - a.score)[0].intent
}

function diagnose(order, sql) {
  const reason = (code, detail) => ({ code, detail })
  if (order.status === 'PLACED') return order.paid
    ? reason('RESTAURANT_CONFIRMATION', 'The restaurant has not accepted the paid order yet.')
    : reason('PAYMENT_PENDING', 'Payment has not been confirmed.')
  if (order.status === 'ACCEPTED') return reason('PREPARATION', 'The restaurant has not marked the food ready.')
  if (order.status === 'CANCELLED' || order.status === 'DELIVERED') return reason('CLOSED', 'This order is closed.')
  if (!order.rider_id) {
    const offer = sql("SELECT 1 FROM offers WHERE order_id=? AND state='PENDING' AND expires>?").get(order.id, Date.now())
    return offer ? reason('OFFER_PENDING', 'A rider has an offer and has not accepted yet.')
      : reason('DISPATCH_PENDING', 'The food is ready and a rider has not been assigned.')
  }
  if (!order.rider_online) return reason('STALE_LOCATION', 'The last rider update is at least a minute old.')
  if (order.status === 'READY') return reason('AWAITING_PICKUP', 'A rider is assigned. Pickup has not been recorded.')
  return reason('IN_TRANSIT', 'The rider has picked up the order. No specific delay cause is confirmed.')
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
  const tools = {
    getOrder: () => orders.read(order_id, user),
    getTracking: row => snapshot(sql, row),
    classifyDelay: order => diagnose(order, sql)
  }
  const order = tools.getTracking(tools.getOrder())
  const delay = tools.classifyDelay(order)
  const facts = ['Order ' + order.id + ' is ' + order.status + '.', delay.detail]
  if (intent === 'delay' && delay.code !== 'CLOSED') {
    facts.push('Time since the last order update is about ' + Math.floor((Date.now() - order.updated_at) / 60_000) + ' min.')
  }
  if (order.rider_online) {
    facts.push('Rider at ' + order.rider_location.lat + ', ' + order.rider_location.lng + '.')
    if (order.eta_seconds !== null) facts.push('Estimated arrival in ' + Math.ceil(order.eta_seconds / 60) + ' min.')
  }
  return {
    answer: facts.join(' '), intent, order_id, status: order.status, delay_reason: delay.code,
    eta_seconds: order.eta_seconds, rider_location: order.rider_location,
    tool_calls: ['getOrder', 'getTracking', 'classifyDelay']
  }
}
