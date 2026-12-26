const string = (maxLength = 120) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' })
const integer = (minimum = 1, maximum = 1e9) => ({ type: 'integer', minimum, maximum })
export const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', additionalProperties: false, properties, required
})
export const point = object({
  lat: { type: 'number', minimum: -90, maximum: 90 },
  lng: { type: 'number', minimum: -180, maximum: 180 }
})
export const actors = object({
  riders: integer(0, 500), restaurants: integer(0, 500), customers: integer(0, 500),
  near: point, rider_capacity: { ...integer(1, 10), default: 2 }
}, ['riders', 'restaurants', 'customers', 'near'])
const item = {
  ...object({
    name: string(), item_id: string(), quantity: integer(1, 1000), price: integer(), unit_price: integer()
  }, ['quantity']),
  allOf: [
    { anyOf: [{ required: ['name'] }, { required: ['item_id'] }] },
    { oneOf: [{ required: ['price'] }, { required: ['unit_price'] }] }
  ]
}
export const createOrder = {
  examples: [{ restaurant_id: 'replace-with-restaurant-id', items: [{ name: 'Lunch', quantity: 1, price: 15900 }] }],
  ...object({
    restaurant_id: string(), items: { type: 'array', minItems: 1, maxItems: 100, items: item },
    total: integer(), delivery_location: point, dropoff: point
  }, ['restaurant_id']),
  anyOf: [{ required: ['items'] }, { required: ['total'] }],
  not: { required: ['delivery_location', 'dropoff'] }
}
export const status = object({
  status: { type: 'string', enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }
})
export const payment = object({
  id: string(200), type: { type: 'string', enum: ['payment.succeeded'] },
  data: object({ order_id: string(), amount: integer() })
})
export const support = object({ question: string(500), order_id: string() }, ['question'])
export const id = string()
const array = items => ({ type: 'array', items })
const actor = { id, token: { type: 'string' } }
export const actorsResponse = object({
  customers: array(object(actor)), restaurants: array(object(actor)),
  riders: array(object({ ...actor, capacity: integer(1, 10) }))
})
export const offersResponse = object({
  offers: array(object({ offer_id: id, order_id: id }))
})
export const routeResponse = object({
  stops: array(object({
    order_id: id, kind: { type: 'string', enum: ['pickup', 'delivery'] },
    ...point.properties, eta_seconds: { type: 'integer' }
  }))
})
export const locationResponse = object({ ...point.properties, timestamp: { type: 'integer' } })
export const orderResponse = object({
  id, customer_id: id, restaurant_id: id, rider_id: { ...id, nullable: true },
  status: { type: 'string', enum: ['PLACED', ...status.properties.status.enum] },
  total: integer(), items: array(object({
    item_id: id, name: string(), quantity: integer(), price: integer()
  }, ['quantity', 'price'])),
  delivery_location: point, paid: { type: 'boolean' }, paid_at: { type: 'integer', nullable: true },
  created_at: { type: 'integer' }, updated_at: { type: 'integer' },
  rider_location: { ...locationResponse, nullable: true }, rider_online: { type: 'boolean' },
  eta_seconds: { type: 'integer', nullable: true }
})
export const paymentResponse = object({ received: { type: 'boolean' }, order_id: id })
export const supportResponse = object({
  answer: { type: 'string' }, intent: string(), order_id: id, status: string(), delay_reason: string(),
  eta_seconds: { type: 'integer', nullable: true }, rider_location: { ...locationResponse, nullable: true },
  tool_calls: array(string())
})
export const errorResponse = object({ error: object({ code: { type: 'string' }, message: { type: 'string' } }) })
export const delayReport = object({
  orders: array(object({ order_id: id, status: string(), delay_reason: string(), age_seconds: integer(0) }))
})
