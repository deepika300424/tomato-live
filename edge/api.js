import * as validate from 'validators'
import { authorize, check, normalize, transition } from '../src/domain.js'
import { classify, diagnose, formatAnswer } from '../src/support.js'
import { authenticate, token, hmacKey, verifyPayment } from './auth.js'
import { vector, wake, ms } from './dispatch.js'
import { route, orderQuery, snapshot, track } from './tracking.js'

const json = (data, status=200) => Response.json(data, { status, headers:{ 'cache-control':'no-store' } })
const limits = new Map()

function limit(key, max) {
  const now = Date.now()
  if (limits.size>12000) {
    for (const [id, item] of limits) if (item.until <= now) limits.delete(id)
  }
  const item = limits.get(key)
  if (!item || item.until <= now) limits.set(key, { count:1, until:now+60000 })
  else check(++item.count <= max, 429, 'RATE_LIMIT', 'Too many requests')
}

async function body(req, schema, env) {
  check(Number(req.headers.get('content-length')) <= 65536, 413, 'TOO_LARGE', 'Body too large')
  const raw = await req.arrayBuffer()
  check(raw.byteLength <= 65536, 413, 'TOO_LARGE', 'Body too large')
  if (env) await verifyPayment(req, env, raw)
  let input
  try { input = JSON.parse(new TextDecoder('utf-8',{ fatal:true }).decode(raw)) }
  catch { check(false,400,'VALIDATION','Invalid JSON') }
  check(schema(input),400,'VALIDATION',schema.errors?.[0]?.message || 'Invalid request body')
  return input
}

async function provision(db, env, input) {
  const data = {}
  const rows = []
  const key = await hmacKey(env.JWT_SECRET)
  for (const role of ['rider','customer','restaurant']) {
    const group = role + 's'
    data[group] = await Promise.all(Array.from({length:input[group]}, async (_, i) => {
      const id = crypto.randomUUID()
      const { lat, lng } = input.near
      const offset = role === 'customer' ? 0.01 : role === 'restaurant' ? (i%10)*0.0002 : 0
      const y = lat + (lat>89 ? -offset : offset)
      const capacity = role === 'rider' ? input.rider_capacity : 1
      rows.push([id,role,y,lng,capacity,...vector(y,lng)])
      return { id,token:await token(key,id,role), ...role === 'rider' && {capacity} }
    }))
  }
  const inserts = []
  for (let i=0; i<rows.length; i+=200) {
    inserts.push(db.prepare(`INSERT INTO actors(id,role,lat,lng,capacity,x,y,z)
      SELECT value->>0,value->>1,value->>2,value->>3,value->>4,value->>5,value->>6,value->>7
      FROM json_each(?)`).bind(JSON.stringify(rows.slice(i,i+200))))
  }
  if (inserts.length) await db.batch(inserts)
  return json(data)
}

function documentation(path) {
  if (path === '/docs/json') return json(OPENAPI)
  if (path === '/docs' || path === '/docs/') {
    return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Tomato Live | API documentation</title>
      <link rel="stylesheet" href="/docs/swagger-ui.css"></head><body style="margin:0">
      <div id="swagger-ui"></div><script src="/docs/swagger-ui-bundle.js"></script>
      <script>SwaggerUIBundle({url:'/docs/json',dom_id:'#swagger-ui',deepLinking:true,validatorUrl:null})</script>
      </body></html>`,{headers:{'content-type':'text/html; charset=utf-8'}})
  }
  const name = path.slice(6)
  if (!['swagger-ui.css','swagger-ui-bundle.js'].includes(name)) return
  // Decode the bundled Swagger assets in native code on Workers.
  const bytes = Uint8Array.fromBase64
    ? Uint8Array.fromBase64(SWAGGER[name])
    : Uint8Array.from(atob(SWAGGER[name]), c => c.charCodeAt(0))
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')), {
    headers:{'content-type':name.endsWith('.js')?'application/javascript':'text/css', 'cache-control':'public,max-age=86400'}
  })
}

const isPending = row => !row.rider_id && !!row.held_by && row.expires>Date.now() && row.seen>Date.now()-60000
async function serve(req, env, ctx) {
  const path = new URL(req.url).pathname
  const method = req.method
  const db = env.DB
  const sql = (query,...values) => db.prepare(query).bind(...values)
  if (method === 'GET' || method === 'HEAD') {
    if (path === '/') return new Response(null,{status:302,headers:{location:'/docs'}})
    if (path.startsWith('/docs')) {
      const response = documentation(path)
      if (response) return response
    }
    if (path === '/health') {
      await db.prepare('SELECT 1 FROM actors LIMIT 1').first()
      const ok = !!env.JWT_SECRET && !!env.WEBHOOK_SECRET
      return json({ok},ok?200:503)
    }
  }
  if (path === '/api/eval/actors' && method === 'POST' && env.ENABLE_EVAL === 'true') {
    limit('eval:' + req.headers.get('cf-connecting-ip'),30)
    return provision(db,env,await body(req,validate.actors))
  }
  if (path === '/api/payments/webhook' && method === 'POST') {
    limit('payments:' + req.headers.get('cf-connecting-ip'),3000)
    const event = await body(req,validate.payment,env)
    const {order_id, amount} = event.data
    const result = await sql(`UPDATE OR IGNORE orders SET event_id=?, paid_at=${ms}, updated_at=${ms}
      WHERE id=? AND status='PLACED' AND paid_at IS NULL AND total=? RETURNING id`,event.id,order_id,amount).first()
    if (!result) {
      const order = await sql('SELECT total FROM orders WHERE id=?',order_id).first()
      check(order,404,'NOT_FOUND','Order not found')
      check(order.total===amount,422,'AMOUNT','Payment amount does not match the order')
      check(false,409,'REPLAY','Duplicate payment or closed order')
    }
    return json({received:true,order_id})
  }

  const user = await authenticate(req,env)
  const actor = await sql('SELECT * FROM actors WHERE id=? AND role=?',user.sub,user.role).first()
  check(actor,401,'AUTH','Unknown actor')
  const allow = (...roles) => check(roles.includes(user.role),403,'FORBIDDEN','Role not permitted')
  const read = async id => {
    const row = await sql(orderQuery,id).first()
    check(row,404,'NOT_FOUND','Order not found')
    authorize(row,user)
    return row
  }
  const show = async (id,code=200) => json(await snapshot(db,await read(id)),code)
  limit('api:'+user.sub,6000)

  if (path === '/api/orders' && method === 'POST') {
    allow('customer')
    const key = req.headers.get('idempotency-key')
    check(key?.trim() && key.length<=120,400,'VALIDATION','Idempotency-Key is required')
    const input = await body(req,validate.createOrder)
    const { items, amount, delivery, fingerprint } = normalize(input)
    const point = delivery || actor
    const id = crypto.randomUUID()
    const restaurant = input.restaurant_id
    const created = await sql(`INSERT INTO orders(id,customer_id,restaurant_id,status,total,items,lat,lng,
        created_at,updated_at,idem,fingerprint)
      SELECT ?,?,id,'PLACED',?,?,?,?,${ms},${ms},?,? FROM actors WHERE id=? AND role='restaurant'
      ON CONFLICT(customer_id,idem) DO NOTHING RETURNING id`,
      id,user.sub,amount,JSON.stringify(items),point.lat,point.lng,key,fingerprint,restaurant).first()
    if (created) return show(id,201)
    const old = await sql('SELECT id,fingerprint FROM orders WHERE customer_id=? AND idem=?',user.sub,key).first()
    check(old,404,'NOT_FOUND','Restaurant not found')
    check(old.fingerprint===fingerprint,409,'IDEMPOTENCY_CONFLICT','Key used for a different order')
    return show(old.id)
  }

  const item = /^\/api\/orders\/([^/]+)(?:\/(status|track))?$/.exec(path)
  if (item) {
    const [,id,action] = item
    const order = await read(id)
    if (method === 'GET' && !action) {
      if (order.due) wake(ctx,db)
      return json(await snapshot(db,order))
    }
    if (method === 'GET' && action === 'track') {
      allow('customer','admin')
      limit('track:'+user.sub,60)
      return track(ctx,db,order,user.exp)
    }
    if (method === 'POST' && action === 'status') {
      const {status} = await body(req,validate.status)
      transition(order,status,user)
      const terminal = ['DELIVERED','CANCELLED'].includes(status)
      const result = await sql(`UPDATE orders SET status=?1,updated_at=${ms},
        events=json_insert(events,'$[#]',json_array(?1,${ms},rider_id,paid_at)),
        due=CASE WHEN ?1='READY' THEN ${ms} END,
        held_by=CASE WHEN ?2 THEN NULL ELSE held_by END,
        expires=NULL,offer_id=NULL
        WHERE id=?3 AND status=?4 RETURNING id`,status,Number(terminal),id,order.status).first()
      check(result,409,'TRANSITION','Order already changed')
      const response = await show(id)
      if (terminal || status==='READY') wake(ctx,db,true)
      return response
    }
  }
  const riderPath = /^\/api\/riders\/([^/]+)\/(location|route|offers)(?:\/([^/]+)\/accept)?$/.exec(path)
  if (riderPath) {
    allow('rider')
    const [,id,action,offer] = riderPath
    check(id===user.sub,403,'FORBIDDEN','Rider identity mismatch')
    if (method==='POST' && action==='location' && !offer) {
      limit('ping:'+id,120)
      const {lat,lng} = await body(req,validate.point)
      const row = await sql(`UPDATE actors SET lat=?,lng=?,x=?,y=?,z=?,seen=${ms}
        WHERE id=? RETURNING seen`,lat,lng,...vector(lat,lng),id).first()
      wake(ctx,db)
      return json({lat,lng,timestamp:row.seen})
    }
    if (method==='GET' && action==='route' && !offer) return json({stops:await route(db,id,actor)})
    if (method==='GET' && action==='offers' && !offer) {
      const {results} = await sql(`SELECT offer_id,id AS order_id FROM orders WHERE held_by=?
        AND rider_id IS NULL AND expires>${ms} AND ?>${ms}-60000 ORDER BY expires`,id,actor.seen).all()
      wake(ctx,db)
      return json({offers:results})
    }
    if (method==='POST' && action==='offers' && offer) {
      const accepted = await sql(`UPDATE orders SET rider_id=held_by, expires=NULL, due=NULL, updated_at=${ms},
        events=json_insert(events,'$[#]',json_array(status,${ms},held_by,paid_at))
        WHERE held_by=? AND offer_id=? AND rider_id IS NULL AND status='READY' AND expires>${ms}
          AND EXISTS(SELECT 1 FROM actors WHERE id=orders.held_by AND seen>${ms}-60000) RETURNING id`,id,offer).first()
      if (!accepted) {
        wake(ctx,db,true)
        const other = await sql('SELECT held_by FROM orders WHERE offer_id=?',offer).first()
        check(!other || other.held_by===id,404,'NOT_FOUND','Offer not found')
        check(false,409,'OFFER_CLOSED','Offer unavailable or expired')
      }
      return show(accepted.id)
    }
  }

  if (method==='POST' && path==='/api/support/ask') {
    allow('customer','admin')
    limit('ask:'+user.sub,60)
    const input = await body(req,validate.support)
    const intent = classify(input.question)
    check(intent!=='other',400,'UNSUPPORTED','Ask about tracking or delays')
    check(input.order_id || user.role==='customer',400,'ORDER_REQUIRED','Specify an order_id')
    const id = input.order_id ?? (await sql('SELECT id FROM orders WHERE customer_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',user.sub).first())?.id
    check(id,404,'NOT_FOUND','No orders found')
    const calls = []
    const tools = {getOrder:read,getTracking:row=>snapshot(db,row),classifyDelay:row=>diagnose(row,isPending(row))}
    const call = (name, arg) => { calls.push(name); return tools[name](arg) }
    const row = await call('getOrder',id)
    const current = await call('getTracking',row)
    const delay = call('classifyDelay',{...row,...current})
    return json(formatAnswer(current,delay,intent,calls))
  }
  if (method==='GET' && path==='/api/admin/delays') {
    allow('admin')
    const {results} = await db.prepare(`SELECT o.id,o.status,o.updated_at,o.paid_at IS NOT NULL AS paid,
        o.rider_id,o.held_by,o.expires,a.seen,a.seen>${ms}-60000 AS rider_online
      FROM orders o LEFT JOIN actors a ON a.id=o.held_by
      WHERE o.status IN ('PLACED','ACCEPTED','READY','PICKED_UP') ORDER BY o.updated_at,o.id LIMIT 100`).all()
    return json({orders:results.map(row=>({order_id:row.id,status:row.status,
      delay_reason:diagnose(row,isPending(row)).code,age_seconds:Math.max(0,Math.floor((Date.now()-row.updated_at)/1000))}))})
  }
  check(false,404,'NOT_FOUND','Route not found')
}

export default {
  async fetch(request, env, ctx) {
    try { return await serve(request,env,ctx) }
    catch (error) {
      if (!error.statusCode) console.error('request',error.message)
      return json({error:error.statusCode ? {code:error.code,message:error.message} :
        {code:'INTERNAL',message:'Internal server error'}},error.statusCode || 500)
    }
  }
}
