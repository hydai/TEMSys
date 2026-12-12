import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { keypair, signed } from '../../packages/proofs.ts'
import { redeem, type Credit } from '../../packages/quota.ts'
import { authorization, blank, randomID } from '../../packages/shared.ts'
import { fixture, orderProbe } from './fixture.ts'

async function compareOrder(t: TestContext, order: number[], matches: number) {
  const { origin, grants, db, received } = await fixture(t)
  const post = (path: string, body: unknown) =>
    fetch(origin + '/api/' + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const key = await fetch(origin + '/api/issuer').then((r) => r.json())
  const papers = grants.slice(0, 3).map(() => ({ id: randomID(), ...keypair() }))
  const credits: Credit[] = []
  for (const grant of grants.slice(0, 3)) {
    credits.push(
      await redeem(grant, key, async (input) => {
        const r = await post('issue', input)
        assert.equal(r.status, 200)
        return (await r.json()).signature
      }),
    )
  }
  assert.equal(db.papers().length, 0)
  const send = async (
    index: number,
    action: string,
    data: Record<string, unknown>,
    id = papers[index].id,
  ) => {
    const { nonce, expires } = await post('challenge', {}).then((r) => r.json())
    const request = { id, action, version: 0, op: randomID(), data }
    const author = papers[index]
    return post('message', {
      request,
      nonce,
      ...signed(authorization(author.key, nonce, expires, request), author.privateKey),
    })
  }
  const draft = { ...blank(), title: '合成稿', markdown: '只用於順序測試' }
  // Compare fixed orders while keeping the number of outstanding credits constant.
  for (const i of order) {
    assert.equal((await send(i, 'submit', { draft, invite: credits[i] })).status, 201)
  }
  const result = orderProbe(
    received,
    db,
    papers.map((p) => p.id),
  )
  assert.deepEqual(result, { outstanding: [3, 2, 1], matches })
  t.diagnostic('Three credits issued first. Joint observer matched ' + matches + '/3 by order.')
  assert.equal((await send(0, 'read', {}, papers[1].id)).status, 404)
  assert.equal((await send(0, 'read', {})).status, 200)
  papers.push({ id: randomID(), ...keypair() })
  assert.equal((await send(3, 'submit', { draft, invite: credits[0] })).status, 403)
  assert.equal(db.papers().length, 3)
}

test('pre-issuing three credits preserves all matches in ABC order', (t) => compareOrder(t, [0, 1, 2], 3))
test('pre-issuing three credits allows a CAB counterexample', (t) => compareOrder(t, [2, 0, 1], 0))
