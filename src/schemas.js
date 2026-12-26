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
    { oneOf: [{ required: ['name'] }, { required: ['item_id'] }] },
    { oneOf: [{ required: ['price'] }, { required: ['unit_price'] }] }
  ]
}
export const createOrder = {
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
export const orderResponse = {
  type: 'object', additionalProperties: true, required: ['id', 'status', 'total'],
  properties: {
    id, status: string(), total: integer(), paid: { type: 'boolean' },
    rider_id: { type: 'string', nullable: true }, eta_seconds: { type: 'integer', nullable: true },
    rider_location: { type: 'object', nullable: true, additionalProperties: true }
  }
}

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
export const paymentResponse = object({ received: { type: 'boolean' }, order_id: id })
export const supportResponse = object({
  answer: { type: 'string' }, intent: string(), order_id: id, status: string(), delay_reason: string(),
  eta_seconds: { type: 'integer', nullable: true }, rider_location: { ...locationResponse, nullable: true },
  tool_calls: array(string())
})
export const errorResponse = object({ error: object({ code: { type: 'string' }, message: { type: 'string' } }) })
