import { build } from 'esbuild'
import Ajv from 'ajv'
import standalone from 'ajv/dist/standalone/index.js'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import { build as api } from '../src/app.js'
import * as schemas from '../src/schemas.js'

const target = process.argv[2] || 'edge/out'
await mkdir(target + '/worker', { recursive: true })
await cp('edge/drizzle', target + '/drizzle', { recursive: true })
const app = await api({ path: ':memory:', worker: false, enableEval: true, jwtSecret: randomUUID(), webhookSecret: randomUUID() })
await app.ready()
const spec = app.swagger()
await app.close()

const compiler = new Ajv({ code: { source: true, esm: true }, useDefaults: true, strictRequired: false })
const names = ['point', 'actors', 'createOrder', 'status', 'payment', 'support']
for (const name of names) compiler.addSchema(schemas[name], name)
const validators = standalone(compiler, Object.fromEntries(names.map(name => [name, name])))
const assets = {}
for (const name of ['swagger-ui.css', 'swagger-ui-bundle.js']) {
  const file = await readFile('node_modules/@fastify/swagger-ui/static/' + name)
  assets[name] = gzipSync(file).toString('base64')
}
await build({
  entryPoints: ['edge/api.js'], bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
  outfile: target + '/worker/index.js',
  define: { OPENAPI: JSON.stringify(spec), SWAGGER: JSON.stringify(assets) },
  plugins: [{
    name: 'schema',
    setup(plugin) {
      plugin.onResolve({ filter: /^validators$/ }, () => ({ path: 'validators', namespace: 'schema' }))
      plugin.onLoad({ filter: /.*/, namespace: 'schema' }, () => ({ contents: validators, resolveDir: process.cwd() }))
    }
  }]
})
await writeFile(target + '/package.json', '{"type":"module","private":true}\n')
