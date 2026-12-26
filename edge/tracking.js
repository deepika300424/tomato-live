import { planStops } from '../src/tracking.js'
import { onlineMs } from '../src/geo.js'
import { sleep, wake } from './dispatch.js'

export const orderQuery = `SELECT o.*,r.lat AS rlat,r.lng AS rlng,r.seen AS seen
  FROM orders o LEFT JOIN actors r ON r.id=o.held_by WHERE o.id=?`

export async function route(db, rider, location) {
  const { results } = await db.prepare(`SELECT o.id,o.status,o.lat,o.lng,
      s.lat AS pickup_lat,s.lng AS pickup_lng FROM orders o JOIN actors s ON s.id=o.restaurant_id
    WHERE o.rider_id=? AND o.status IN ('READY','PICKED_UP') ORDER BY o.created_at,o.id`).bind(rider).all()
  return planStops(results, location)
}

export async function snapshot(db, row) {
  const { id, customer_id, restaurant_id, rider_id, status, total, paid_at, created_at, updated_at, lat, lng } = row
  const moving = rider_id && ['READY','PICKED_UP'].includes(status)
  const loc = moving ? { lat: row.rlat, lng: row.rlng, timestamp: row.seen } : null
  const online = !!loc && row.seen > Date.now() - onlineMs
  let eta = status === 'DELIVERED' ? 0 : null
  if (online) {
    const stops = await route(db, rider_id, loc)
    eta = stops.find(stop => stop.order_id === id && stop.kind === 'delivery')?.eta_seconds ?? null
  }
  return { id, customer_id, restaurant_id, rider_id, status, total, paid_at, paid: !!paid_at, created_at, updated_at,
    delivery_location: { lat, lng }, items: JSON.parse(row.items),
    rider_location: loc, rider_online: online, eta_seconds: eta }
}

// The short lifecycle log prevents rapid state changes between D1 reads from disappearing.
export function track(ctx, db, initial, exp) {
  let stopped = false
  let row = initial
  let offset = JSON.parse(initial.events).length
  let last = '', sent = 0, reads = 0
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async pull(controller) {
      while (!stopped && Date.now()<exp*1000 && reads<40) {
        if (!row) {
          await sleep(650)
          wake(ctx, db)
          row = await db.prepare(orderQuery).bind(initial.id).first()
        }
        if (stopped) return
        reads++
        const events = JSON.parse(row.events)
        const current = await snapshot(db, row)
        const frames = []
        for (const [status, time, rider, paid] of events.slice(offset,-1)) {
          frames.push({ ...current, status, updated_at: time, rider_id: rider, paid_at: paid, paid: !!paid,
            ...(!rider && { rider_location:null, rider_online:false, eta_seconds:null }) })
        }
        offset = events.length
        const value = JSON.stringify(current)
        const terminal = ['CANCELLED','DELIVERED'].includes(row.status)
        row = null
        if (value !== last || Date.now()-sent >= 10000 || frames.length) {
          frames.push(current)
          if (stopped) return
          controller.enqueue(encoder.encode(frames.map(f => 'event: update\ndata: '+JSON.stringify(f)+'\n\n').join('')))
          sent = Date.now()
          last = value
          if (terminal) controller.close()
          return
        }
      }
      if (!stopped) controller.close()
    },
    cancel() { stopped = true }
  })
  return new Response(stream, { headers: {
    'content-type':'text/event-stream', 'cache-control':'no-cache, no-transform', 'x-accel-buffering':'no'
  } })
}
