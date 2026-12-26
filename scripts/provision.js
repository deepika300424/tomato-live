import { build } from '../src/app.js'
import { randomUUID } from 'node:crypto'

const [role, lat, lng, capacity = '2'] = process.argv.slice(2)
if (!['admin', 'rider', 'customer', 'restaurant'].includes(role) ||
    !Number.isFinite(+lat) || !Number.isFinite(+lng) || Math.abs(+lat) > 90 || Math.abs(+lng) > 180 ||
    !Number.isInteger(+capacity) || +capacity < 1 || +capacity > 10) {
  throw new Error('Usage: npm run provision -- <role> <lat> <lng> [capacity]')
}
const app = await build({ path: process.env.DB_PATH || './data/tomato.db',
  jwtSecret: process.env.JWT_SECRET, webhookSecret: process.env.WEBHOOK_SECRET, worker: false })
const id = randomUUID()
app.store.sql('INSERT INTO actors(id,role,lat,lng,capacity) VALUES(?,?,?,?,?)').run(id, role, +lat, +lng, +capacity)
console.log(JSON.stringify({ id, role, token: app.jwt.sign({ sub: id, role }, { expiresIn: '24h' }) }))
await app.close()
