import { randomBytes } from 'node:crypto'
import { build } from './app.js'

const env = process.env
const app = await build({
  path: env.DB_PATH || './data/tomato.db',
  jwtSecret: env.JWT_SECRET || (env.NODE_ENV !== 'production' && randomBytes(32).toString('hex')),
  webhookSecret: env.WEBHOOK_SECRET,
  enableEval: env.ENABLE_EVAL === 'true',
  logger: true
})
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close())
await app.listen({ port: Number(env.PORT || 3107), host: env.HOST || '127.0.0.1' })
