// D1 evaluates the timestamp inside the write so queueing cannot extend deadlines.
export const ms = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)"
export const sleep = n => new Promise(resolve => setTimeout(resolve, n))

export function vector(lat, lng) {
  const phi = lat * Math.PI / 180, theta = lng * Math.PI / 180
  return [Math.cos(phi)*Math.cos(theta), Math.cos(phi)*Math.sin(theta), Math.sin(phi)]
}

// Greater unit-vector dot product means shorter great-circle distance. The latitude
// index narrows the search. Both capacity and freshness are checked in the UPDATE.
const reserve = `WITH pick AS MATERIALIZED (
  SELECT r.id, r.seen, r.x*s.x + r.y*s.y + r.z*s.z AS proximity,
    (SELECT max(key) FROM json_each(o.attempts) WHERE value=r.id) AS tried
  FROM orders o JOIN actors s ON s.id=o.restaurant_id
    JOIN actors r ON r.role='rider' AND r.lat BETWEEN s.lat-0.073 AND s.lat+0.073
  WHERE o.id=?1 AND r.seen > ${ms}-60000
    AND proximity >= CASE WHEN EXISTS
       (SELECT 1 FROM orders WHERE due IS NOT NULL AND held_by IS NULL LIMIT 1 OFFSET 19)
       THEN ${Math.cos(8000/6371000)} ELSE ${Math.cos(5000/6371000)} END
    AND (SELECT count(*) FROM orders h WHERE h.held_by=r.id AND h.id<>o.id
         AND (h.rider_id IS NOT NULL OR h.expires>${ms})) < r.capacity
  ORDER BY tried ASC, proximity DESC, r.id LIMIT 1
)
UPDATE orders SET
  held_by=(SELECT id FROM pick),
  offer_id=CASE WHEN EXISTS (SELECT 1 FROM pick) THEN ?2 END,
  expires=CASE WHEN EXISTS (SELECT 1 FROM pick) THEN ${ms}+30000 END,
  due=coalesce((SELECT min(seen+60000, ${ms}+30000) FROM pick),${ms}+1000),
  attempts=CASE WHEN EXISTS (SELECT 1 FROM pick)
    THEN json_insert(attempts,'$[#]',(SELECT id FROM pick)) ELSE attempts END
WHERE id=?1 AND status='READY' AND rider_id IS NULL AND due<=${ms}
  AND (expires IS NULL OR expires<=${ms} OR NOT EXISTS
    (SELECT 1 FROM actors WHERE id=orders.held_by AND seen>${ms}-60000))`

const refresh = `UPDATE orders SET due=min(expires,(SELECT seen+60000 FROM actors WHERE id=held_by))
  WHERE id=? AND status='READY' AND rider_id IS NULL AND due<=${ms} AND expires>${ms}
  AND EXISTS (SELECT 1 FROM actors WHERE id=orders.held_by AND seen>${ms}-60000)`

async function drain(db) {
  // Start on a separate event turn. Work survives a disconnected request via waitUntil.
  await sleep(10)
  const { results } = await db.prepare(`SELECT id FROM orders WHERE due<=${ms} ORDER BY due LIMIT 8`).all()
  if (!results.length) return
  await db.batch(results.flatMap(({id}) => [
    db.prepare(refresh).bind(id),
    db.prepare(reserve).bind(id, crypto.randomUUID())
  ]))
}

let lastWake = 0
export function wake(ctx, db, force = false) {
  // This throttle only reduces empty polls within one isolate. SQL is the lock.
  if (!force && Date.now() - lastWake < 300) return
  lastWake = Date.now()
  ctx.waitUntil(drain(db).catch(error => console.error('dispatch', error.message)))
}
