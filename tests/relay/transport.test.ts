import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type AddressInfo } from 'node:net'
import { once } from 'node:events'
import { sha } from '../../packages/proofs.ts'
import { finishCredit, prepareCredit, type Pending } from '../../packages/quota.ts'
import { verifiedClient } from '../../packages/author-release.ts'
import { exchange } from './client.ts'
import { fixture, scratch, authorDir, pin } from './fixture.ts'

test('a substituted author program fails even with a replaced checksum list', (t) => {
  const dir = join(scratch(t), 'copy')
  cpSync(authorDir, dir, { recursive: true })
  const files = verifiedClient(dir, pin)
  assert.throws(() => verifiedClient(dir, '0'.repeat(64)), /指定版本/)
  const app = join(dir, 'app.js')
  const original = readFileSync(app)
  writeFileSync(app, 'untrusted')
  assert.throws(() => verifiedClient(dir, pin), /指定版本/)
  assert.ok(files.get('app.js')?.equals(original))
  const sums = join(dir, 'checksums.txt')
  writeFileSync(sums, readFileSync(sums, 'utf8').replace(sha(original), sha('untrusted')))
  assert.throws(() => verifiedClient(dir, pin), /指定版本/)
  cpSync(authorDir, dir, { recursive: true })
  writeFileSync(join(dir, 'extra.js'), 'untrusted')
  assert.throws(() => verifiedClient(dir, pin), /指定版本/)
  symlinkSync('app.js', join(dir, 'link.js'))
  assert.throws(() => verifiedClient(dir, pin), /連結/)
})

test('fixed destinations strip browser identifiers and fail closed on misrouting or relay outage', async (t) => {
  const { origin, trust, received, logBytes, flows, stopRelay, db } = await fixture(t)
  const headers = {
    'Content-Type': 'application/json',
    origin,
    Cookie: 'id=PROFILE_CANARY',
    Authorization: 'Bearer PROFILE_CANARY',
    'X-Forwarded-For': '192.0.2.1',
    'X-Request-ID': 'PROFILE_CANARY',
  }
  const post = (path: string, source = origin) =>
    fetch(origin + path, { method: 'POST', body: '{}', headers: { ...headers, origin: source } })
  assert.equal((await post('/api/challenge', 'http://localhost')).status, 403)
  assert.equal((await post('/api/challenge?tag=PROFILE_CANARY')).status, 404)
  assert.equal((await post('/api/login')).status, 404)
  assert.equal((await post('/api/overview')).status, 404)
  assert.equal((await fetch(origin + '/api/message')).status, 404)
  assert.equal(received.length, 0)
  const challenge = await post('/api/challenge')
  assert.equal(challenge.status, 200)
  assert.ok((await challenge.json()).nonce)
  assert.deepEqual(
    received.map((r) => r.headers),
    [['connection', 'content-length', 'content-type', 'host']],
  )
  assert.ok(!received[0].marker)
  // A relay cannot redirect a client to the other service and keep its identity.
  await assert.rejects(
    exchange({ ...trust.editorial, port: trust.issuer.port }, '/api/challenge', Buffer.from('{}')),
  )
  assert.equal(received.length, 1)
  assert.equal((await exchange(trust.issuer, '/api/message', Buffer.from('{}'))).status, 404)
  assert.equal((await exchange(trust.editorial, '/api/issue', Buffer.from('{}'))).status, 404)
  assert.ok(flows.some((f) => f.reply && f.handshake))
  assert.ok(flows.every((f) => !f.plaintext))
  assert.ok(flows.every((f) => !('bytes' in f)))
  await stopRelay()
  const count = received.length
  assert.equal((await post('/api/challenge')).status, 503)
  assert.equal((await post('/api/issue')).status, 503)
  assert.equal((await fetch(origin + '/api/glossary')).status, 503)
  assert.equal(received.length, count)
  assert.equal(db.all('SELECT * FROM challenges').length, 1)
  assert.equal(logBytes(), 0)
})

test('an unresponsive relay times out during handshake', async (t) => {
  const server = createServer((socket) => {
    socket.resume()
    socket.on('error', () => socket.destroy())
  })
  t.after(() => {
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await assert.rejects(
    exchange({ port: (server.address() as AddressInfo).port, cert: '' }, '/api/glossary', undefined, 150),
    { name: 'AbortError' },
  )
})

test('a lost response can only be recovered through the original blinded request', async (t) => {
  const { origin, grants, db, received } = await fixture(t)
  const key = await fetch(origin + '/api/issuer').then((r) => r.json())
  const pending = await prepareCredit(grants[0], key)
  const issue = (body: Pending['request']) =>
    fetch(origin + '/api/issue', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const lost = await issue(pending.request)
  assert.equal(lost.status, 200)
  await lost.body?.cancel()
  const different = await prepareCredit(grants[0], key)
  assert.equal((await issue(different.request)).status, 403)
  await finishCredit(pending, async (request) => {
    const response = await issue(request)
    assert.equal(response.status, 200)
    return (await response.json()).signature
  })
  assert.equal(received.filter((r) => r.role === 'issuer').length, 3)
  assert.equal(received.filter((r) => r.issued).length, 1)
  assert.equal(db.all('SELECT * FROM spent').length, 0)
  assert.equal(db.papers().length, 0)
})
