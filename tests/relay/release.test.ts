import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { cpSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { verifyAuthorRelease } from '../../packages/author-release.ts'
import { keypair, sha, signed } from '../../packages/proofs.ts'
import { canonical } from '../../packages/shared.ts'
import { labEdition, openEdition } from './edition.ts'
import { authorDir, pin, scratch } from './fixture.ts'

function issuer() {
  return generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' })
}

test('a release binds the author build and the same shared issuer for every profile', () => {
  const shared = issuer()
  const authority = keypair()
  const first = labEdition(pin, shared, authority)
  const issuerId = sha(canonical(shared))
  const verified = openEdition(authorDir, first, pin, issuerId)
  assert.deepEqual(verified.publicKey, shared)
  assert.ok(verified.files.get('index.html')?.length)
  assert.ok(Object.isFrozen(verified.publicKey))
  const other = issuer()
  const personalized = labEdition(pin, other, authority)
  // The publisher itself could sign a different key for one author.
  assert.throws(() => verifyAuthorRelease(authorDir, personalized.record, first.approval), /指定發行版本/)
  assert.throws(() => openEdition(authorDir, personalized, pin, issuerId), /簽發公鑰/)
  assert.throws(() => openEdition(authorDir, first, '0'.repeat(64), issuerId), /指定版本/)
  const replaced = labEdition(pin, shared)
  assert.equal(first.approval.releaseId, replaced.approval.releaseId)
  assert.throws(() => verifyAuthorRelease(authorDir, replaced.record, first.approval), /簽章/)
  const changed = JSON.parse(first.record)
  changed.release.issuer = other
  assert.throws(() => verifyAuthorRelease(authorDir, canonical(changed), personalized.approval), /簽章/)
})

test('an earlier signed build and a locally rewritten checksum list cannot replace the approved build', (t) => {
  const dir = join(scratch(t), 'client')
  cpSync(authorDir, dir, { recursive: true })
  const shared = issuer()
  const signer = keypair()
  const first = labEdition(pin, shared, signer)
  const app = join(dir, 'app.js')
  const sums = join(dir, 'checksums.txt')
  const before = readFileSync(app)
  const snapshot = verifyAuthorRelease(dir, first.record, first.approval)
  writeFileSync(app, 'changed')
  writeFileSync(sums, readFileSync(sums, 'utf8').replace(sha(before), sha('changed')))
  assert.ok(snapshot.files.get('app.js')?.equals(before))
  assert.throws(() => verifyAuthorRelease(dir, first.record, first.approval), /指定版本/)
  const next = labEdition(sha(readFileSync(sums)), shared, signer)
  assert.ok(
    verifyAuthorRelease(dir, next.record, next.approval).files.get('app.js')?.equals(Buffer.from('changed')),
  )
  assert.throws(() => verifyAuthorRelease(authorDir, first.record, next.approval), /指定發行版本/)
  unlinkSync(app)
  assert.throws(() => verifyAuthorRelease(dir, next.record, next.approval), /缺少/)
})

test('only the exact public release format is accepted, even under a valid signature', () => {
  const shared = issuer()
  const signer = keypair()
  const { record, approval } = labEdition(pin, shared, signer)
  const original = JSON.parse(record)
  assert.throws(() => verifyAuthorRelease(authorDir, record + '\n', approval), /格式/)
  assert.throws(() =>
    verifyAuthorRelease(authorDir, canonical({ ...original, publisher: signer.key }), approval),
  )
  for (const release of [
    { ...original.release, purpose: 'tem-local-author-v1' },
    { ...original.release, issuer: { ...shared, d: 'PRIVATE_CANARY' } },
    { ...original.release, profile: 'PROFILE_CANARY' },
  ]) {
    const message = canonical(release)
    const { signature } = signed(message, signer.privateKey)
    assert.throws(() =>
      verifyAuthorRelease(authorDir, canonical({ release, signature }), {
        ...approval,
        releaseId: sha(message),
      }),
    )
  }
})

test('the offline verifier checks a separate directory without executing the supplied program', (t) => {
  const root = scratch(t)
  const dir = join(root, 'client')
  cpSync(authorDir, dir, { recursive: true })
  const app = join(dir, 'app.js')
  const sums = join(dir, 'checksums.txt')
  const sentinel = 'throw Error("NEVER_RUN_THIS")'
  writeFileSync(sums, readFileSync(sums, 'utf8').replace(sha(readFileSync(app)), sha(sentinel)))
  writeFileSync(app, sentinel)
  const releaseFile = join(root, 'release.json')
  const shared = issuer()
  const authorSha256 = sha(readFileSync(sums))
  const { record, approval } = labEdition(authorSha256, shared)
  writeFileSync(releaseFile, record)
  const verify = (...pins: string[]) =>
    spawnSync(process.execPath, [resolve('tools/verify-author.ts'), dir, releaseFile, ...pins], {
      cwd: root,
      encoding: 'utf8',
    })
  const args = [approval.publisher, approval.releaseId]
  const ok = verify(...args)
  assert.equal(ok.status, 0)
  assert.deepEqual(JSON.parse(ok.stdout), {
    releaseId: approval.releaseId,
    authorSha256,
    issuerId: sha(canonical(shared)),
  })
  assert.equal(verify().status, 2)
  assert.equal(verify(approval.publisher, '0'.repeat(64)).status, 1)
  writeFileSync(releaseFile, 'PROFILE_CANARY')
  const failure = verify(...args)
  assert.equal(failure.status, 1)
  assert.equal(failure.stdout, '')
  assert.doesNotMatch(failure.stderr, /PROFILE_CANARY|NEVER_RUN_THIS/)
})
