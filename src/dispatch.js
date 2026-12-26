import { randomUUID } from 'node:crypto'
import { nearest } from './geo.js'

const dueQuery = 'SELECT order_id FROM jobs WHERE due<=? ORDER BY due LIMIT 1'

// A crash either leaves a due job, or commits both the hold and its timeout.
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
    sql("UPDATE offers SET state='EXPIRED' WHERE order_id=? AND state='PENDING' AND expires<=?").run(id, now)
    const surge = sql('SELECT 1 FROM jobs WHERE due<=? LIMIT 1 OFFSET 19').get(now)
    const rider = nearest(sql, store, id, surge ? 8000 : 5000, now)
    const due = now + (rider ? 30_000 : 1000)
    if (rider) {
      sql("INSERT INTO offers VALUES(?,?,?,?,'PENDING')").run(randomUUID(), id, rider.id, due)
    }
    sql('UPDATE jobs SET due=? WHERE order_id=?').run(due, id)
    return true
  })
}
