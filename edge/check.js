// Exercise the generated Worker with the SQLite subset of D1 in a temporary in-memory database.
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { randomUUID, createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import worker from './out/worker/index.js'

const db = new DatabaseSync(':memory:')
db.exec(readFileSync(new URL('./drizzle/0000_tomato.sql',import.meta.url),'utf8').replaceAll('--> statement-breakpoint',''))
const env = {
  ENABLE_EVAL:'true', JWT_SECRET:randomUUID(), WEBHOOK_SECRET:randomUUID(),
  DB: {
    prepare(query) {
      const statement = db.prepare(query)
      let bindings = []
      return {
        bind(...params) {
          bindings = query.includes('?1') ? [Object.fromEntries(params.map((v,i)=>['?'+(i+1),v]))] : params
          return this
        },
        first() { return statement.get(...bindings) },
        all() { return {results:statement.all(...bindings)} }
      }
    },
    batch(statements) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const results = statements.map(s=>s.all())
        db.exec('COMMIT')
        return results
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
  }
}
const tasks=[]
const ctx={waitUntil(promise){tasks.push(promise)}}
for (const file of ['swagger-ui.css', 'swagger-ui-bundle.js']) {
  const res = await worker.fetch(new Request('https://example.test/docs/' + file), env, ctx)
  assert.equal(res.status, 200)
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), readFileSync('node_modules/@fastify/swagger-ui/static/' + file))
}
async function api(path, actor, body, expected=200, headers={}) {
  const req = new Request('https://example.test/api/'+path, {
    method:body===undefined?'GET':'POST',headers:{
      'content-type':'application/json', ...actor && {authorization:'Bearer '+actor.token},...headers
    },body:JSON.stringify(body)
  })
  const response=await worker.fetch(req,env,ctx)
  if (path.endsWith('/track') && response.ok) return response
  const data=await response.json()
  assert.equal(response.status,expected,path+' '+JSON.stringify(data.error))
  return data
}
const near = { lat:12.97, lng:77.59 }
const { customers:[c,d],restaurants:[store],riders:[r,s] }=await api('eval/actors',null,{
  customers:2,riders:2,restaurants:1,near,rider_capacity:1
})
const rider = who => 'riders/'+who.id
await api(rider(r)+'/location',r,near)
await api(rider(s)+'/location',s,{...near,lat:12.98})
const create = (key,code) => api('orders',c,{restaurant_id:store.id,total:150},code,{'idempotency-key':key})
const status = (o,user,status,code)=>api('orders/'+o.id+'/status',user,{status},code)
const offers = async who=>(await api(rider(who)+'/offers',who)).offers
async function ready(key) {
  const o = await create(key,201)
  assert.equal((await create(key,200)).id,o.id)
  await status(o,store,'ACCEPTED',409)
  const event={id:randomUUID(),type:'payment.succeeded',data:{order_id:o.id,amount:150}}
  const t=Math.floor(Date.now()/1000)
  const sig=createHmac('sha256',env.WEBHOOK_SECRET).update(t+'.'+JSON.stringify(event)).digest('hex')
  const headers={'x-signature':'t='+t+',v1='+sig}
  await api('payments/webhook',null,event,401)
  await api('payments/webhook',null,event,200,headers)
  await api('payments/webhook',null,event,409,headers)
  await status(o,store,'ACCEPTED')
  await status(o,store,'READY')
  await Promise.all(tasks)
  return o
}
const first = await ready('first')
const [offer]=await offers(r)
assert.equal(offer?.order_id,first.id)
const second = await ready('second')
assert.equal((await offers(s))[0].order_id,second.id)
await status(second,store,'CANCELLED')
db.prepare("UPDATE orders SET expires=0, due=0 WHERE id=?").run(first.id)
const accept=(who,o,code)=>api(rider(who)+'/offers/'+o.offer_id+'/accept',who,{},code)
await accept(r,offer,409)
await Promise.all(tasks)
const [retry]=await offers(s)
assert.equal(retry.order_id,first.id)
await accept(r,retry,404)
await accept(s,retry,200)
await accept(s,retry,409)
await api('orders/'+first.id+'/track',d,undefined,403)
const stream=await api('orders/'+first.id+'/track',c)
const reader=stream.body.getReader()
assert.match(new TextDecoder().decode((await reader.read()).value),/READY/)
await status(first,s,'PICKED_UP')
const answer=await api('support/ask',c,{question:'why is it late?',order_id:first.id})
assert.equal(answer.delay_reason,'IN_TRANSIT')
await status(first,s,'DELIVERED')
let received=''
while(true) {
  const {value,done}=await reader.read()
  if (done) break
  received+=new TextDecoder().decode(value)
}
assert.match(received,/PICKED_UP/)
assert.match(received,/DELIVERED/)
await sleep(50)
await Promise.all(tasks)
db.close()
console.log('Worker API, payment, ownership, dispatch, timeout, capacity, support, SSE and delivery passed')
