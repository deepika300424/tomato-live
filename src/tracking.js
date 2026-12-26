import { meters, onlineMs } from './geo.js'

// All pickups precede drop-offs. Replan the nearest next stop at each ping.
export function route(sql, rider, location) {
  const jobs = sql(`SELECT o.id,o.status,o.lat,o.lng,a.lat AS pickup_lat,a.lng AS pickup_lng
    FROM orders o JOIN actors a ON a.id=o.restaurant_id
    WHERE o.rider_id=? AND o.status IN ('READY','PICKED_UP') ORDER BY o.created_at`).all(rider)
  return planStops(jobs, location)
}

export function planStops(jobs, location) {
  const stops = []
  let previous = location
  let seconds = 0
  for (const kind of ['pickup', 'delivery']) {
    const remaining = jobs.filter(j => kind === 'delivery' || j.status === 'READY').map(j => ({
      order_id: j.id, kind, lat: kind === 'pickup' ? j.pickup_lat : j.lat,
      lng: kind === 'pickup' ? j.pickup_lng : j.lng
    }))
    while (remaining.length) {
      remaining.sort((a, b) => meters(previous, a) - meters(previous, b))
      const stop = remaining.shift()
      seconds += Math.ceil(meters(previous, stop) * 1.3 / 6) + (kind === 'pickup' ? 90 : 30)
      stops.push({ ...stop, eta_seconds: seconds })
      previous = stop
    }
  }
  return stops
}

export function snapshot(sql, order) {
  const { idem, fingerprint, lat, lng, items, ...data } = order
  const result = {
    ...data, items: JSON.parse(items), paid: !!data.paid_at, delivery_location: { lat, lng },
    rider_location: null, rider_online: false, eta_seconds: data.status === 'DELIVERED' ? 0 : null
  }
  if (!data.rider_id || !['PICKED_UP', 'READY'].includes(data.status)) return result
  const loc = sql('SELECT lat,lng,seen FROM actors WHERE id=?').get(data.rider_id)
  result.rider_location = { lat: loc.lat, lng: loc.lng, timestamp: loc.seen }
  result.rider_online = loc.seen > Date.now() - onlineMs
  if (result.rider_online) {
    result.eta_seconds = route(sql, data.rider_id, loc)
      .find(stop => stop.order_id === order.id && stop.kind === 'delivery')?.eta_seconds ?? null
  }
  return result
}

export function trackingHub(sql, orders) {
  const clients = new Map()
  function publish(id, only) {
    const streams = clients.get(id)
    if (!streams) return
    const data = snapshot(sql, orders.find(id))
    const terminal = ['CANCELLED', 'DELIVERED'].includes(data.status)
    const frame = 'event: update\ndata: ' + JSON.stringify(data) + '\n\n'
    for (const stream of only ? [only] : streams) {
      if (stream.writableEnded || stream.destroyed) continue
      if (stream.tokenExpiry <= Date.now()) {
        stream.end()
        continue
      }
      // A single valid order can exceed the socket high-water mark.
      // Bound the queued bytes per reader and allow a large frame to flush.
      if (stream.writableLength >= 128 * 1024) stream.destroy()
      else if (terminal) stream.end(frame)
      else stream.write(frame)
    }
  }
  function riderChanged(rider) {
    if (!clients.size) return
    for (const { id } of sql("SELECT id FROM orders WHERE rider_id=? AND status IN ('READY','PICKED_UP')").all(rider)) {
      publish(id)
    }
  }
  function subscribe(req, reply) {
    const { id } = req.params
    orders.read(id, req.user)
    reply.hijack()
    const stream = reply.raw
    stream.tokenExpiry = req.user.exp * 1000
    stream.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no', Connection: 'keep-alive'
    })
    if (!clients.has(id)) clients.set(id, new Set())
    const group = clients.get(id)
    group.add(stream)
    stream.on('close', () => {
      group.delete(stream)
      if (!group.size) clients.delete(id)
    })
    publish(id, stream)
  }
  const timer = setInterval(() => {
    for (const id of clients.keys()) publish(id)
  }, 10_000)
  function close() {
    clearInterval(timer)
    for (const group of clients.values()) for (const stream of group) stream.end()
  }
  return { subscribe, publish, riderChanged, close }
}
