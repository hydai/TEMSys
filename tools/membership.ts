// Offline, disposable identities. No wallet, contract, RPC or remote artifact lookup.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Group } from '@semaphore-protocol/group'
import { Identity } from '@semaphore-protocol/identity'
import { generateProof } from '@semaphore-protocol/proof'
import { replay, royaltyTitle, type Event } from '../packages/royalty.ts'
import { sha } from '../packages/proofs.ts'
import { verifyPublication } from '../packages/archive.ts'
import { LocalGroups, QualificationLab, signals, statement, verifiedNullifier } from './qualification.ts'
import { samplePublications } from './qualification-sample.ts'

const wasm = 'artifacts/semaphore-2.wasm',
  zkey = 'artifacts/semaphore-2.zkey'
assert.equal(sha(readFileSync(wasm)), '877a989a8881ff6651866cfa32088f60e4abcb02a26f2e995868dfabd7f9385b')
assert.equal(sha(readFileSync(zkey)), '110e2d9de78730aa4f5c78c75017cfe4d769b4b7ce60f58484fb14733d7b0f35')
const artifacts = { wasm, zkey }
const roster = () => Array.from({ length: 4 }, () => new Identity())
const members = (people: Identity[]) => new Group(people.map((p) => p.commitment))
async function demonstrate() {
  const sample = samplePublications()
  try {
    const [first, target, last] = sample.articles
    const counts = sample.articles.map(
      ({ article }) => verifyPublication(sample.source.dir, sample.source.publisher, article, 1).zkCount,
    )
    assert.deepEqual(counts, [99, 100, 101])
    let now = Date.now()
    const groups = new LocalGroups()
    const lab = new QualificationLab(sample.source, groups.lookup, () => now)
    const writers = roster(),
      editors = roster()
    const authors = members(writers),
      desk = members(editors)
    const expires = now + 300_000
    groups.install('author', 1, expires, authors.members)
    groups.install('editor', 1, expires, desk.members)
    const prove = (ticket: ReturnType<typeof lab.issue>, identity: Identity, group: Group) => {
      const { message, scope } = signals(ticket)
      return generateProof(identity, group, message, scope, 2, artifacts)
    }

    // Only a public edition and a fresh challenge cross the verifier boundary.
    const a = lab.issue('author', target.article, 1)
    const e = lab.issue('editor', target.article, 1)
    const proof = await prove(a, writers[0], authors)
    const another = lab.issue('author', target.article, 1)
    assert.equal(await lab.accept(e.nonce, proof), false)
    assert.equal(await lab.accept(another.nonce, proof), false)
    assert.equal(await lab.accept(a.nonce, { ...proof, message: '1' }), false)
    assert.equal(await lab.accept(a.nonce, { ...proof, scope: '1' }), false)
    assert.equal(await lab.accept(a.nonce, { ...proof, nullifier: '0' + proof.nullifier }), false)
    assert.equal(await lab.accept(a.nonce, { ...proof, points: [...proof.points].reverse() }), false)
    const wrong = await prove(a, editors[0], desk)
    assert.equal(await lab.accept(a.nonce, wrong), false)
    // A retry with a different nonce still uses the same scope. Concurrent
    // valid responses can spend this membership only once per edition.
    const again = await prove(another, writers[0], authors)
    assert.equal(again.nullifier, proof.nullifier)
    const results = await Promise.all([lab.accept(a.nonce, proof), lab.accept(another.nonce, again)])
    assert.equal(results.filter(Boolean).length, 1)
    assert.equal(await lab.accept(a.nonce, proof), false)
    assert.equal(await lab.accept(another.nonce, again), false)
    assert.ok(await lab.accept(e.nonce, await prove(e, editors[0], desk)))

    const b = lab.issue('author', first.article, 1)
    const independent = await prove(b, writers[0], authors)
    assert.notEqual(independent.nullifier, proof.nullifier)
    assert.ok(await lab.accept(b.nonce, independent))
    const stale = lab.issue('author', last.article, 1)
    const old = await prove(stale, writers[0], authors)
    const checking = lab.accept(stale.nonce, old)
    authors.removeMember(0)
    groups.install('author', 2, expires, authors.members)
    assert.equal(await checking, false)
    assert.throws(() => lab.issue('author', last.article, 1))
    const replacement = new Identity()
    const renewed = members([...writers.slice(1), replacement])
    groups.install('author', 3, expires, renewed.members)
    assert.equal(await lab.accept(stale.nonce, old), false)
    const fresh = lab.issue('author', last.article, 1)
    assert.equal(await lab.accept(fresh.nonce, old), false)
    assert.ok(await lab.accept(fresh.nonce, await prove(fresh, replacement, renewed)))
    const timed = lab.issue('editor', last.article, 1)
    const timedProof = await prove(timed, editors[1], desk)
    now = timed.expires
    assert.equal(await lab.accept(timed.nonce, timedProof), false)
    console.log(
      'Author and editor proofs verified. Rejected wrong group, replay, expiry, tampering and revocation. Separate editions used different nullifiers.',
    )

    // Demonstrate publication key control separately from anonymous membership.
    assert.throws(() => lab.issue('zk-100', first.article, 1))
    assert.throws(() => lab.issue('zk-100', last.article, 1))
    const count = lab.issue('zk-100', target.article, 1)
    const signature = target.sign(statement(count))
    assert.equal(await lab.accept(count.nonce, first.sign(statement(count))), false)
    assert.ok(await lab.accept(count.nonce, signature))
    assert.equal(await lab.accept(count.nonce, signature), false)
    console.log(
      'One of three public editions matched exactly 100 occurrences of zk. Signing key control verified. The matching article is identifiable.',
    )

    const closing = lab.issue('editor', first.article, 1)
    const response = await prove(closing, editors[1], desk)
    const pending = lab.accept(closing.nonce, response)
    sample.update(first.article, 'retract')
    assert.equal(await pending, false)
    assert.throws(() => lab.issue('editor', first.article, 1))
  } finally {
    sample.cleanup()
  }
}
await demonstrate()

// Use a separate four-member test group for simulated ratings. The encoding
// below is intentionally local. It does not produce calldata for the v2 verifier.
async function rate(title: string) {
  const reviewers = roster()
  const jury = members(reviewers)
  const spent = new Set<string>()
  const validUntil = Date.now() + 60_000
  async function accept(proof: Awaited<ReturnType<typeof generateProof>>, expected: bigint, scope: bigint) {
    const nullifier = await verifiedNullifier(proof, String(jury.root), expected, scope)
    if (nullifier === null || spent.has(nullifier) || Date.now() >= validUntil) return false
    spent.add(nullifier)
    return true
  }
  const domain = BigInt(royaltyTitle(title).id)
  const base = {
    title,
    network: 'local',
    contract: 'fixture-v2',
    block: 1,
    order: 0,
    tx: 'synthetic',
    hash: 'local',
  } as const
  const events: Event[] = [{ ...base, type: 'register', route: 'admin', recipient: 'wallet:demo', index: 0 }]
  for (const [i, level] of [20, 80].entries()) {
    const vote = await generateProof(reviewers[i], jury, BigInt(level), domain, 2, artifacts)
    assert.equal(await accept(vote, BigInt(level), domain + 1n), false)
    assert.equal(await accept(vote, BigInt(level + 20), domain), false)
    assert.ok(await accept(vote, BigInt(level), domain))
    assert.ok(!(await accept(vote, BigInt(level), domain)))
    events.push({ ...base, type: 'review', level, index: i + 1, nullifier: vote.nullifier })
  }
  const [result] = replay(events, new Map([[1, 'local']]))
  assert.equal(result.units, '50000000')
  assert.equal(result.status, '模擬可領')
  return result.count
}
await rate('Demo by Anonymous')
if (process.argv.includes('--rate-local')) {
  const { Store } = await import('../packages/store.ts')
  const { registrations, observe, network } = await import('../packages/payouts.ts')
  const db = new Store(process.env.TEM_DATA ?? '.local/runtime')
  try {
    assert.ok(network() === 'local' && !db.get('isolated-role') && db.get('restored') !== 'hold')
    let count = 0
    for (const p of registrations(db, 'local')) {
      if (p.state !== 'rating') continue
      const votes = await rate(p.title)
      db.tx(() => {
        const current = registrations(db, 'local').find((c) => c.paper === p.paper)
        assert.ok(
          current?.state === 'rating' && current.title === p.title && current.recipient === p.recipient,
        )
        observe(db, p.paper, 'local', { votes, recipient: p.recipient, claimed: !!p.donation })
      })
      count++
    }
    console.log('本機模擬完成評級的稿件數', count)
  } finally {
    db.close()
  }
}
console.log('Two synthetic reviewer proofs verified in a distinct group. No transaction sent.')
// snarkjs maintains a worker pool after final verification.
process.exit(0)
