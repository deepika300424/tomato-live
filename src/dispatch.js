import { randomUUID } from 'node:crypto'
import { nearest, onlineMs } from './geo.js'

const dueQuery = 'SELECT order_id FROM jobs WHERE due<=? ORDER BY due LIMIT 1'
const offerMs = 30_000
const reschedule = 'UPDATE jobs SET due=? WHERE order_id=?'

// A crash either leaves a due job, or commits both the hold and its next check.
export function dispatchOne({ sql, transaction }, clock = Date.now) {
  if (!sql(dueQuery).get(clock())) return false
  return transaction(() => {
    const now = clock()
    const job = sql(dueQuery).get(now)
    if (!job) return false
    const id = job.order_id
    const store = sql(`SELECT a.lat,a.lng FROM orders o JOIN actors a ON o.restaurant_id=a.id
      WHERE o.id=? AND o.status='READY' AND o.rider_id IS NULL`).get(id)
    if (!store) {
      sql('DELETE FROM jobs WHERE order_id=?').run(id)
      return true
    }
    // A subsequent ping can extend freshness, never the 30-second offer.
    const pending = sql(`SELECT f.id,f.expires,a.seen FROM offers f JOIN actors a ON a.id=f.rider_id
      WHERE f.order_id=? AND f.state='PENDING'`).get(id)
    if (pending) {
      const due = Math.min(pending.expires, pending.seen + onlineMs)
      if (due > now) {
        sql(reschedule).run(due, id)
        return true
      }
      sql("UPDATE offers SET state='EXPIRED' WHERE id=?").run(pending.id)
    }

    // Include orders sleeping between retries so polling jitter cannot mask a backlog.
    const surge = sql(`SELECT 1 FROM jobs j WHERE NOT EXISTS
      (SELECT 1 FROM offers f WHERE f.order_id=j.order_id AND f.state='PENDING')
      LIMIT 1 OFFSET 19`).get()
    const rider = nearest(sql, store, id, surge ? 8000 : 5000, now)
    let due = now + 1000
    if (rider) {
      const expires = now + offerMs
      sql("INSERT INTO offers VALUES(?,?,?,?,'PENDING')").run(randomUUID(), id, rider.id, expires)
      due = Math.min(expires, rider.seen + onlineMs)
    }
    sql(reschedule).run(due, id)
    return true
  })
}
