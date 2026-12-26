export function check(condition, statusCode, code, message) {
  if (!condition) throw Object.assign(new Error(message), { statusCode, code })
}

export function authorize(order, user) {
  check(user.role === 'admin' || order[user.role + '_id'] === user.sub,
    403, 'FORBIDDEN', 'You cannot access this order')
}

export function normalize(body) {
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
  return { items, amount, delivery, fingerprint }
}

export function transition(order, status, user) {
  const next = { PLACED: 'ACCEPTED', ACCEPTED: 'READY', READY: 'PICKED_UP', PICKED_UP: 'DELIVERED' }
  const cancelling = status === 'CANCELLED'
  check(cancelling ? ['PLACED', 'ACCEPTED', 'READY'].includes(order.status) : next[order.status] === status,
    409, 'TRANSITION', 'Illegal order transition')
  const roles = cancelling ? (order.status === 'PLACED' ? ['customer', 'restaurant'] : ['restaurant']) :
    (['ACCEPTED', 'READY'].includes(status) ? ['restaurant'] : ['rider'])
  check(user.role === 'admin' || roles.includes(user.role), 403, 'FORBIDDEN', 'Role cannot make this transition')
  if (!cancelling) check(order.paid_at, 409, 'PAYMENT_REQUIRED', 'Awaiting payment')
  if (status === 'PICKED_UP') check(order.rider_id, 409, 'NO_RIDER', 'No assigned rider')
  return { cancelling }
}
