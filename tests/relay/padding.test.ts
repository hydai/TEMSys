import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { redeem } from '../../packages/quota.ts'
import { blank, randomID } from '../../packages/shared.ts'
import { exchange } from './client.ts'
import { fixture } from './fixture.ts'
import { paddedLength, padJson, requestLimit, responseLimit, unpadResponse } from './padding.ts'
import { author, envelope } from './replacement.ts'

test('JSON padding respects UTF-8 boundaries, aligned payloads and both original limits', () => {
  for (const n of [4095, 4096, 4097]) {
    const content = JSON.stringify({ text: '稿件 🔏  ' })
    const original = Buffer.from(content.replace('稿', '稿' + 'a'.repeat(n - Buffer.byteLength(content))))
    const padded = Buffer.from(padJson(original, responseLimit))
    assert.equal(padded.length, n <= 4096 ? 4096 : 8192)
    assert.deepEqual(JSON.parse(padded.toString()), JSON.parse(original.toString()))
    assert.deepEqual(unpadResponse(padded), original)
  }
  for (const limit of [requestLimit, responseLimit]) {
    assert.equal(paddedLength(limit - 1, limit), limit)
    assert.equal(paddedLength(limit, limit), limit)
    assert.throws(() => paddedLength(limit + 1, limit), /容量/)
  }
  assert.throws(() => unpadResponse(Buffer.from('{}')), /長度/)
  assert.throws(() => unpadResponse(Buffer.alloc(4096, 0x20)), /長度/)
  assert.throws(() => unpadResponse(Buffer.from('{}'.padEnd(8192))), /長度/)
})

test('the isolated services pad glossary and error replies while the browser receives compact JSON', async (t) => {
  const { origin, trust, flows, logBytes } = await fixture(t)
  const glossary = await exchange(trust.editorial, '/api/glossary')
  const invalid = await exchange(trust.issuer, '/api/issue', padJson(Buffer.from('{}'), requestLimit))
  assert.equal(glossary.status, 200)
  assert.equal(invalid.status, 422)
  assert.equal(glossary.bytes.length, 4096)
  assert.equal(invalid.bytes.length, 4096)
  const browser = await fetch(origin + '/api/glossary')
  assert.equal(await browser.text(), unpadResponse(glossary.bytes).toString())
  const error = await fetch(origin + '/api/issue', {
    method: 'POST',
    body: '{}',
    headers: { origin, 'content-type': 'application/json' },
  })
  assert.equal(error.status, invalid.status)
  assert.equal(await error.text(), unpadResponse(invalid.bytes).toString())
  assert.ok(flows.every((f) => !('bytes' in f)))
  assert.equal(logBytes(), 0)
})

// Only the controller knows which requests carry the manuscript. Serialize
// connections so it can pair a close event without transmitting an identifier.
async function sample(t: TestContext, measure: 'baseline' | 'padded') {
  const { origin, grants, trust, flows, logBytes } = await fixture(t, { measure })
  let total = 0
  async function post(path: string, payload: object, status = 200) {
    const i = flows.length
    const response = await fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    assert.equal(response.status, status)
    const result = await response.json()
    for (let j = 0; j < 200 && flows.length === i; j++) await wait(10)
    assert.equal(flows.length, i + 1)
    const { bytes, handshake, plaintext, reply, role } = flows[i]
    assert.equal(role, path === 'issue' ? 'issuer' : 'editorial')
    assert.ok(bytes && handshake && reply && !plaintext)
    total += bytes.request + bytes.response
    return { result, bytes }
  }
  const submissions: number[] = []
  const reads: number[] = []
  // Three short UTF-8 texts and one larger control. All other draft fields match.
  for (const [i, length] of [128, 384, 640, 4096].entries()) {
    const person = author()
    const invite = await redeem(
      grants[i],
      trust.publicKey,
      async (input) => (await post('issue', input)).result.signature,
    )
    const command = async (action: string, data = {}) => {
      const { result } = await post('challenge', {})
      const request = { id: person.id, action, version: 0, op: randomID(), data }
      return post('message', envelope(person, request, result), action === 'submit' ? 201 : 200)
    }
    const draft = { ...blank(), title: '合成稿', markdown: '稿'.repeat(length) + '\n' }
    const submit = await command('submit', { draft, invite })
    const read = await command('read')
    assert.equal(read.result.revision.markdown, draft.markdown)
    submissions.push(submit.bytes.request)
    reads.push(read.bytes.response)
  }
  assert.equal(flows.length, 20)
  assert.equal(logBytes(), 0)
  return { submissions, reads, total }
}

test('padding reduces short manuscript length differences but still exposes larger transfers', async (t) => {
  const baseline = await sample(t, 'baseline')
  const padded = await sample(t, 'padded')
  const spread = ([a, b, c]: number[]) => Math.max(a, b, c) - Math.min(a, b, c)
  for (const operation of ['submissions', 'reads'] as const) {
    const before = baseline[operation],
      after = padded[operation]
    t.diagnostic(
      operation + ' short TLS byte spread: ' + spread(before) + ' before, ' + spread(after) + ' after',
    )
    assert.ok(before[0] < before[1] && before[1] < before[2])
    assert.ok(spread(before) >= 1400)
    // Include a small margin for TLS connection teardown in the byte counts.
    assert.ok(spread(after) <= 64)
    const gap = after[3] - Math.max(...after.slice(0, 3))
    t.diagnostic(operation + ' long control exceeded the largest short transfer by ' + gap + ' bytes')
    assert.ok(gap > 4096)
  }
  t.diagnostic(
    '20 connections, both directions including TLS: ' +
      baseline.total +
      ' before, ' +
      padded.total +
      ' after',
  )
  assert.ok(padded.total > baseline.total)
})
