import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto'
import { onlineMs } from './geo.js'

export function check(condition, statusCode, code, message) {
  if (!condition) throw Object.assign(new Error(message), { statusCode, code })
}

export function verifySignature(header, raw, secret) {
  const match = /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(header ?? '')
  check(match && Math.abs(Date.now() / 1000 - Number(match[1])) <= 300,
    401, 'SIGNATURE', 'Missing, malformed or stale signature')
  const expected = createHmac('sha256', secret).update(match[1] + '.').update(raw).digest()
  check(timingSafeEqual(expected, Buffer.from(match[2], 'hex')), 401, 'SIGNATURE', 'Invalid signature')
}

export function orderService({ sql, transaction }) {
  function find(id) {
    const order = sql('SELECT * FROM orders WHERE id=?').get(id)
    check(order, 404, 'NOT_FOUND', 'Order not found')
    return order
  }

  function read(id, user) {
    const order = find(id)
    check(user.role === 'admin' || order[user.role + '_id'] === user.sub,
      403, 'FORBIDDEN', 'You cannot access this order')
    return order
  }

  function create(customer, key, body) {
    const items = (body.items ?? []).map(i => ({
      ...(i.item_id && { item_id: i.item_id }), ...(i.name && { name: i.name }),
      quantity: i.quantity, price: i.price ?? i.unit_price
    }))
    const subtotal = items.reduce((sum, i) => sum + i.quantity * i.price, 0)
    const amount = body.total ?? subtotal
    check(amount > 0 && amount <= 1e9 && (!items.length || subtotal === amount),
      400, 'TOTAL', 'Supply a positive total matching any item prices')
    const delivery = body.delivery_location ?? body.dropoff
    const fingerprint = JSON.stringify([body.restaurant_id, amount, items, delivery?.lat, delivery?.lng])
    return transaction(() => {
      const existing = sql('SELECT * FROM orders WHERE customer_id=? AND idem=?').get(customer, key)
      if (existing) {
        check(existing.fingerprint === fingerprint, 409, 'IDEMPOTENCY_CONFLICT', 'Key used for a different order')
        return { order: existing, replay: true }
      }
      const store = sql("SELECT id FROM actors WHERE role='restaurant' AND id=?").get(body.restaurant_id)
      check(store, 404, 'NOT_FOUND', 'Restaurant not found')
      const point = delivery ?? sql('SELECT lat,lng FROM actors WHERE id=?').get(customer)
      const id = randomUUID()
      const now = Date.now()
      sql(`INSERT INTO orders (id,customer_id,restaurant_id,status,total,items,lat,lng,created_at,
        updated_at,idem,fingerprint) VALUES(?,?,?,'PLACED',?,?,?,?,?,?,?,?)`)
        .run(id, customer, store.id, amount, JSON.stringify(items), point.lat, point.lng, now, now, key, fingerprint)
      return { order: find(id), replay: false }
    })
  }

  function pay(event) {
    return transaction(() => {
      const { order_id, amount } = event.data
      check(!sql('SELECT 1 FROM payments WHERE id=?').get(event.id),
        409, 'REPLAY', 'Payment event already processed')
      const order = find(order_id)
      check(order.status === 'PLACED' && !order.paid_at, 409, 'NOT_PAYABLE', 'Order cannot receive payment')
      check(amount === order.total, 422, 'AMOUNT', 'Payment amount does not match the order')
      const now = Date.now()
      sql('INSERT INTO payments VALUES(?,?,?,?)').run(event.id, order_id, amount, now)
      sql('UPDATE orders SET paid_at=?,updated_at=? WHERE id=?').run(now, now, order_id)
      return order_id
    })
  }

  function change(id, status, user) {
    return transaction(() => {
      const order = read(id, user)
      const next = { PLACED: 'ACCEPTED', ACCEPTED: 'READY', READY: 'PICKED_UP', PICKED_UP: 'DELIVERED' }
      const cancelling = status === 'CANCELLED'
      check(cancelling ? ['PLACED', 'ACCEPTED', 'READY'].includes(order.status) : next[order.status] === status,
        409, 'TRANSITION', 'Illegal order transition')
      const roles = cancelling ? (order.status === 'PLACED' ? ['customer', 'restaurant'] : ['restaurant']) :
        (['ACCEPTED', 'READY'].includes(status) ? ['restaurant'] : ['rider'])
      check(user.role === 'admin' || roles.includes(user.role), 403, 'FORBIDDEN', 'Role cannot make this transition')
      if (!cancelling) check(order.paid_at, 409, 'PAYMENT_REQUIRED', 'Awaiting payment')
      if (status === 'PICKED_UP') check(order.rider_id, 409, 'NO_RIDER', 'No assigned rider')
      const now = Date.now()
      sql('UPDATE orders SET status=?,updated_at=? WHERE id=?').run(status, now, id)
      if (status === 'READY') sql('INSERT INTO jobs VALUES(?,?)').run(id, now)
      if (cancelling || status === 'DELIVERED') {
        sql('DELETE FROM jobs WHERE order_id=?').run(id)
        sql("UPDATE offers SET state='CLOSED' WHERE order_id=? AND state IN ('PENDING','ACTIVE')").run(id)
      }
      return find(id)
    })
  }

  function accept(rider, offerId) {
    return transaction(() => {
      const now = Date.now()
      const offer = sql('SELECT * FROM offers WHERE id=? AND rider_id=?').get(offerId, rider)
      check(offer, 404, 'NOT_FOUND', 'Offer not found')
      check(offer.state === 'PENDING' && offer.expires > now, 409, 'OFFER_CLOSED', 'Offer expired or closed')
      const order = find(offer.order_id)
      check(order.status === 'READY' && !order.rider_id, 409, 'UNAVAILABLE', 'Order unavailable')
      check(sql('SELECT seen FROM actors WHERE id=?').get(rider).seen > now - onlineMs,
        409, 'OFFLINE', 'Send a fresh location before accepting')
      sql("UPDATE offers SET state='ACTIVE' WHERE id=?").run(offerId)
      sql('UPDATE orders SET rider_id=?,updated_at=? WHERE id=?').run(rider, now, order.id)
      sql('DELETE FROM jobs WHERE order_id=?').run(order.id)
      return find(order.id)
    })
  }
  return { read, find, create, change, pay, accept }
}
