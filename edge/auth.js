import { check } from '../src/domain.js'

const encoder = new TextEncoder()
const base64 = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/, '')
const encode = data => base64(encoder.encode(JSON.stringify(data)))
const decode = str => Uint8Array.from(atob(str.replaceAll('-','+').replaceAll('_','/')), c => c.charCodeAt(0))
const header = encode({ alg: 'HS256', typ: 'JWT' })
export function hmacKey(secret) {
  check(secret && secret.length >= 16, 503, 'CONFIG', 'Signing configuration unavailable')
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign','verify'])
}

export async function token(key, sub, role) {
  const iat = Math.floor(Date.now()/1000)
  const data = header + '.' + encode({ sub, role, iat, exp: iat + 86400 })
  return data + '.' + base64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(data))))
}

export async function authenticate(req, env) {
  const key = await hmacKey(env.JWT_SECRET)
  const match = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(req.headers.get('authorization') ?? '')
  try {
    if (match && match[1] === header && await crypto.subtle.verify('HMAC', key, decode(match[3]),
      encoder.encode(header + '.' + match[2]))) {
      const payload = JSON.parse(new TextDecoder().decode(decode(match[2])))
      if (payload.exp * 1000 > Date.now()) return payload
    }
  } catch { /* Malformed tokens all receive the same response. */ }
  check(false, 401, 'AUTH', 'A valid bearer token is required')
}

export async function verifyPayment(req, env, raw) {
  const match = /^t=(\d{1,12}),v1=([a-fA-F0-9]{64})$/.exec(req.headers.get('x-signature') ?? '')
  check(match && Math.abs(Date.now()/1000 - Number(match[1])) <= 300, 401, 'SIGNATURE', 'Missing or stale signature')
  const prefix = encoder.encode(match[1] + '.')
  const message = new Uint8Array(prefix.length + raw.byteLength)
  message.set(prefix)
  message.set(new Uint8Array(raw), prefix.length)
  const signature = Uint8Array.from(match[2].match(/../g), pair => parseInt(pair, 16))
  const valid = await crypto.subtle.verify('HMAC', await hmacKey(env.WEBHOOK_SECRET), signature, message)
  check(valid, 401, 'SIGNATURE', 'Invalid signature')
}
