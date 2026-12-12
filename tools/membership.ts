// Offline, disposable identities. No wallet, contract, RPC or remote artifact lookup.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Group } from '@semaphore-protocol/group'
import { Identity } from '@semaphore-protocol/identity'
import { generateProof, verifyProof } from '@semaphore-protocol/proof'
import { replay, royaltyTitle, type Event } from '../packages/royalty.ts'
import { sha } from '../packages/proofs.ts'

const wasm = 'artifacts/semaphore-2.wasm',
  zkey = 'artifacts/semaphore-2.zkey'
assert.equal(sha(readFileSync(wasm)), '877a989a8881ff6651866cfa32088f60e4abcb02a26f2e995868dfabd7f9385b')
assert.equal(sha(readFileSync(zkey)), '110e2d9de78730aa4f5c78c75017cfe4d769b4b7ce60f58484fb14733d7b0f35')
const writers = Array.from({ length: 4 }, () => new Identity())
const group = new Group(writers.map((w) => w.commitment))
const editors = new Group(Array.from({ length: 4 }, () => new Identity().commitment))
const message = BigInt('0x' + sha('fixture:synthetic-root:challenge-01'))
const scope = BigInt('0x' + sha('tem:synthetic:authors:publication-01'))
const spent = new Set<string>()
async function accept(
  proof: Awaited<ReturnType<typeof generateProof>>,
  validGroup: Group,
  expiration: number,
  expected = message,
  domain = scope,
) {
  if (
    validGroup.size < 4 ||
    proof.merkleTreeDepth !== 2 ||
    proof.merkleTreeRoot !== String(validGroup.root) ||
    Date.now() >= expiration ||
    proof.scope !== String(domain) ||
    proof.message !== String(expected) ||
    spent.has(proof.nullifier)
  )
    return false
  if (!(await verifyProof(proof))) return false
  spent.add(proof.nullifier)
  return true
}
const p = await generateProof(writers[0], group, message, scope, 2, { wasm, zkey })
const validUntil = Date.now() + 60000
assert.equal(await accept(p, editors, validUntil), false)
assert.equal(await accept(p, group, 0), false)
assert.equal(await accept({ ...p, message: '1' }, group, validUntil), false)
assert.equal(await accept(p, group, validUntil), true)
assert.equal(await accept(p, group, validUntil), false)
spent.clear()
group.removeMember(0)
assert.equal(await accept(p, group, validUntil), false)
console.log(
  'Synthetic Semaphore membership verified. Rejected wrong group, stale proof, substitution and replay.',
)
// Use a separate four-member test group for simulated ratings. The encoding
// below is intentionally local. It does not produce calldata for the v2 verifier.
const reviewers = Array.from({ length: 4 }, () => new Identity())
const jury = new Group(reviewers.map((w) => w.commitment))
const title = 'Demo by Anonymous'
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
  const vote = await generateProof(reviewers[i], jury, BigInt(level), domain, 2, { wasm, zkey })
  assert.equal(await accept(vote, jury, validUntil, BigInt(level), domain + 1n), false)
  assert.equal(await accept(vote, jury, validUntil, BigInt(level + 20), domain), false)
  assert.ok(await accept(vote, jury, validUntil, BigInt(level), domain))
  assert.ok(!(await accept(vote, jury, validUntil, BigInt(level), domain)))
  events.push({ ...base, type: 'review', level, index: i + 1, nullifier: vote.nullifier })
}
const [result] = replay(events, new Map([[1, 'local']]))
assert.equal(result.units, '50000000')
assert.equal(result.status, '模擬可領')
console.log('Two synthetic reviewer proofs verified in a distinct group. No transaction sent.')
// snarkjs maintains a worker pool after final verification.
process.exit(0)
