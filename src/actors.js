import { randomUUID } from 'node:crypto'

export function provision({ sql, transaction }, sign, input) {
  return transaction(() => {
    const result = {}
    for (const role of ['rider', 'restaurant', 'customer']) {
      const key = role + 's'
      result[key] = Array.from({ length: input[key] }, (_, i) => {
        const id = randomUUID()
        const capacity = role === 'rider' ? input.rider_capacity : 1
        const { lat, lng } = input.near
        // Keep the first restaurant exactly at the requested reference point.
        const offset = role === 'customer' ? 0.01 : role === 'restaurant' ? i % 10 * 0.0002 : 0
        sql('INSERT INTO actors(id,role,lat,lng,capacity) VALUES(?,?,?,?,?)')
          .run(id, role, lat + (lat > 89 ? -offset : offset), lng, capacity)
        const actor = { id, token: sign({ role, sub: id }, { expiresIn: '24h' }) }
        if (role === 'rider') actor.capacity = capacity
        return actor
      })
    }
    return result
  })
}
