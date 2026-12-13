// One isolated, synthetic endpoint per child process. Only the relay uses
// the Unix socket. There is no TCP port for the author's browser to call.
import { execFileSync } from 'node:child_process'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { getRequestListener } from '@hono/node-server'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { apiError, authorApi } from '../../apps/author-api.ts'
import { Store, ensure } from '../../packages/store.ts'
import { verifyIsolatedStore } from '../../packages/issuer.ts'
import { sha } from '../../packages/proofs.ts'
import { canonical } from '../../packages/shared.ts'
import { padJson, requestLimit, responseLimit } from './padding.ts'

const role = process.argv[2]
if (!process.send || (role !== 'issuer' && role !== 'editorial')) throw Error('Lab process only')
const mode = process.argv[4]
if (mode !== 'baseline' && mode !== 'padded') throw Error('未知的實驗模式')
process.umask(0o077)
process.on('disconnect', () => process.exit())
const db = new Store('data')
ensure(db.get('restored') !== 'hold', '復原尚未核對')
verifyIsolatedStore(db, role, process.argv[3])
// Count identical successful responses only once in this process's timing probe.
const issuedRequests = new Set<string>()
const app = new Hono()
app.onError(apiError)
app.notFound((c) => c.json({ error: '無此操作' }, 404))
app.use('*', bodyLimit({ maxSize: requestLimit }))
app.use('*', async (c, next) => {
  // The observer returns field names only. Never send values back over IPC.
  const body = c.req.method === 'POST' ? await c.req.json<{ request?: { data?: object } }>() : {}
  const fields = Object.keys(body).sort()
  const data = Object.keys(body.request?.data ?? {}).sort()
  await next()
  let issued = false
  if (role === 'issuer' && c.req.path === '/api/issue' && c.res.status === 200) {
    const digest = sha(canonical(body))
    issued = !issuedRequests.has(digest)
    issuedRequests.add(digest)
  }
  const accepted = role === 'editorial' && c.res.status === 201 && !(await c.res.clone().json()).duplicate
  process.send!({
    type: 'received',
    role,
    headers: [...c.req.raw.headers.keys()].sort(),
    fields,
    data,
    issued,
    accepted,
    marker: JSON.stringify([c.req.header(), body]).includes('PROFILE_CANARY'),
  })
})
app.route('/', authorApi(db, role))

// Cover API errors as well as successes, after Hono has mapped exceptions.
async function respond(request: Request) {
  const response = await app.fetch(request)
  if (response.headers.get('content-type')?.split(';')[0] !== 'application/json') return response
  const body = new Uint8Array(await response.arrayBuffer())
  if (body.length > responseLimit) return new Response(null, { status: 503 })
  const bytes = mode === 'padded' ? padJson(body, responseLimit) : body
  const headers = new Headers(response.headers)
  headers.set('content-length', String(bytes.length))
  return new Response(bytes, { status: response.status, headers })
}

// Separate short-lived trust anchors for the two destinations. The harness
// supplies each public certificate to the local client outside the relay.
writeFileSync(
  'openssl.cnf',
  [
    '[req]',
    'prompt=no',
    'distinguished_name=name',
    'x509_extensions=ext',
    '[name]',
    'CN=127.0.0.1',
    '[ext]',
    'subjectAltName=IP:127.0.0.1',
  ].join('\n'),
)
const cert = execFileSync(
  'openssl',
  [
    'req',
    '-config',
    'openssl.cnf',
    '-new',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'key.pem',
    '-days',
    '1',
    '-sha256',
  ],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
)
const key = readFileSync('key.pem')
unlinkSync('key.pem')
const server = createServer(
  { key, cert, minVersion: 'TLSv1.3' },
  getRequestListener(respond, { overrideGlobalObjects: false }),
)
server.listen('api.sock', () => process.send!({ type: 'ready', cert }))
