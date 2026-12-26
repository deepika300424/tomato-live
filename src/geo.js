const rad = Math.PI / 180
export const onlineMs = 60_000

export function meters(a, b) {
  const h = Math.sin((a.lat - b.lat) * rad / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin((a.lng - b.lng) * rad / 2) ** 2
  return 12_742_000 * Math.asin(Math.min(1, Math.sqrt(h)))
}

export function nearest(sql, restaurant, orderId, radius, now) {
  const dy = radius / 6_371_000 / rad
  const dx = Math.abs(restaurant.lat) + dy >= 90 ? 180 :
    Math.asin(Math.sin(dy * rad) / Math.cos(restaurant.lat * rad)) / rad
  const west = restaurant.lng - dx
  const east = restaurant.lng + dx
  // At the date line widen the longitude range, then apply exact distance.
  const rows = sql(`SELECT a.id,a.lat,a.lng,a.seen,
    (SELECT max(expires) FROM offers WHERE rider_id=a.id AND order_id=?) AS last_try
    FROM geo g CROSS JOIN actors a ON a.pk=g.pk
    WHERE g.south<=? AND g.north>=? AND g.west<=? AND g.east>=?
      AND a.seen>? AND a.capacity > (SELECT count(*) FROM offers
        WHERE rider_id=a.id AND state IN ('PENDING','ACTIVE'))`)
    .all(orderId, restaurant.lat + dy, restaurant.lat - dy,
      west < -180 ? 180 : east, east > 180 ? -180 : west, now - onlineMs)
  let best
  for (const rider of rows) {
    const distance = meters(restaurant, rider)
    if (distance > radius) continue
    // Untried riders first, then rotate through previous attempts.
    if (!best || (rider.last_try ?? 0) < (best.last_try ?? 0) ||
        (rider.last_try === best.last_try && distance < best.distance)) {
      best = { ...rider, distance }
    }
  }
  return best
}
