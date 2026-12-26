// Point this only at an evaluation deployment you control. It creates persistent test records.
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
const base=process.env.BASE_URL
assert.ok(base && process.env.WEBHOOK_SECRET,'Set BASE_URL and WEBHOOK_SECRET')
async function call(path, actor, payload, code=200, headers={}) {
  const response=await fetch(base+'/api/'+path,{
    method:payload===undefined?'GET':'POST',
    headers:{'content-type':'application/json', ...actor && {authorization:'Bearer '+actor.token},...headers},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)
  })
  if (!code) { await response.body.cancel(); return response.status }
  assert.equal(response.status,code,path+' expected '+code+', got '+response.status)
  return response.json()
}
// Separate repeated runs so a preceding test's online riders cannot compete.
const near={lat:22.57,lng:88.36+Math.random()*3}
const {customers:[c,d],restaurants:[store],riders:[a,b]}=await call('eval/actors',null,{
  riders:2,customers:2,restaurants:1,rider_capacity:1,near
})
const place = code => call('orders',c,{restaurant_id:store.id,total:23500},code,{'idempotency-key':key})
const key = randomUUID()
const order = await place(201)
assert.equal((await place(200)).id,order.id)
const path='orders/'+order.id
await call(path,d,undefined,403)
const status=(actor,status,code)=>call(path+'/status',actor,{status},code)
await status(store,'ACCEPTED',409)
const event={id:randomUUID(),type:'payment.succeeded',data:{order_id:order.id,amount:order.total}}
const t=Math.floor(Date.now()/1000)
const signature=createHmac('sha256',process.env.WEBHOOK_SECRET).update(t+'.'+JSON.stringify(event)).digest('hex')
const headers={'x-signature':'t='+t+',v1='+signature}
await call('payments/webhook',null,event,401)
await call('payments/webhook',null,event,200,headers)
await call('payments/webhook',null,event,409,headers)
await status(store,'ACCEPTED')
const ping=r=>call('riders/'+r.id+'/location',r,{...near,lat:near.lat+(r===a?0.001:0.003)})
const offers=async r=>(await call('riders/'+r.id+'/offers',r)).offers
const accept=(r,offer,code)=>call('riders/'+r.id+'/offers/'+offer.offer_id+'/accept',r,{},code)
async function next(r) {
  for(let i=0;i<12;i++) {
    const offer=(await offers(r)).find(o=>o.order_id===order.id)
    if (offer) return offer
    await sleep(400)
  }
  throw Error('No matching offer')
}
const move = () => Promise.all([ping(a),ping(b)])
try {
  await move()
  await status(store,'READY')
  const first=await next(a)
  assert.equal((await offers(b)).length,0)
  console.log('Ownership, idempotency, payment, replay and nearest rider passed. Waiting for expiry.')
  // Keep both riders online so the late rejection exercises the offer deadline.
  const start=Date.now()
  while (Date.now()-start<30500) {
    await sleep(Math.min(5000,30500-(Date.now()-start)))
    await move()
  }
  await accept(a,first,409)
  const second=await next(b)
  const results=await Promise.all(Array.from({length:5},()=>accept(b,second,null)))
  assert.deepEqual(results.sort(),[200,409,409,409,409])
  await status(b,'PICKED_UP')
  await status(b,'DELIVERED')
  const delivered=await call(path,c)
  assert.equal(delivered.rider_id,b.id)
  assert.equal(delivered.status,'DELIVERED')
  assert.equal(delivered.rider_location,null)
  console.log('Timeout, next rider, concurrent accepts, delivery and privacy passed.')
} catch (error) {
  // Do not leave a failed check competing for dispatch with other test orders.
  await status(store,'CANCELLED',null).catch(() => {})
  throw error
}
