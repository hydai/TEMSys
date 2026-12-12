import test from 'node:test'
import assert from 'node:assert/strict'
import { keypair, signed } from '../../packages/proofs.ts'
import { redeem, type Credit } from '../../packages/quota.ts'
import { authorization, blank, randomID } from '../../packages/shared.ts'
import { fixture, orderProbe } from './fixture.ts'

test('deferred submission changes what a joint observer can infer from order alone', async (t) => {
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
  // An explicit counterexample to chronological matching, not a random sample.
  for (const i of [2, 0, 1]) {
    assert.equal((await send(i, 'submit', { draft, invite: credits[i] })).status, 201)
  }
  const result = orderProbe(
    received,
    db,
    papers.map((p) => p.id),
  )
  assert.deepEqual(result, { outstanding: [3, 2, 1], matches: 0 })
  t.diagnostic(
    'Three credits issued first, submitted C/A/B. Joint observer matched 0/3 by order in this fixed example.',
  )
  assert.equal((await send(0, 'read', {}, papers[1].id)).status, 404)
  assert.equal((await send(0, 'read', {})).status, 200)
  papers.push({ id: randomID(), ...keypair() })
  assert.equal((await send(3, 'submit', { draft, invite: credits[0] })).status, 403)
  assert.equal(db.papers().length, 3)
})
