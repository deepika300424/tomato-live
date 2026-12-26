import { randomUUID } from 'node:crypto'

export function provision({ sql, transaction }, sign, input) {
  const result = {}
  const rows = []
  for (const role of ['rider', 'restaurant', 'customer']) {
    const key = role + 's'
    result[key] = Array.from({ length: input[key] }, (_, i) => {
      const id = randomUUID()
      const capacity = role === 'rider' ? input.rider_capacity : 1
      const { lat, lng } = input.near
      // Keep the first restaurant exactly at the requested reference point.
      const offset = role === 'customer' ? 0.01 : role === 'restaurant' ? i % 10 * 0.0002 : 0
      rows.push([id, role, lat + (lat > 89 ? -offset : offset), lng, capacity])
      const actor = { id, token: sign({ role, sub: id }, { expiresIn: '24h' }) }
      if (role === 'rider') actor.capacity = capacity
      return actor
    })
  }
  // Sign outside the single-writer transaction, including large simulator batches.
  transaction(() => {
    const insert = sql('INSERT INTO actors(id,role,lat,lng,capacity) VALUES(?,?,?,?,?)')
    for (const row of rows) insert.run(...row)
  })
  return result
}
