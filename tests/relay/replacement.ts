// Only the synthetic controller can see both roles and the test authors.
// Never put this in the author package or persist the controller's secrets.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { staffAction, writerAction } from '../../packages/editorial.ts'
import { issue, publicIssuer } from '../../packages/issuer.ts'
import { keypair, sha, signed } from '../../packages/proofs.ts'
import { buildSite, work } from '../../packages/publisher.ts'
import { finishCredit, prepareCredit } from '../../packages/quota.ts'
import { snapshot, snapshotIssuer } from '../../packages/recovery.ts'
import { advanceRecipient, recipientCheckpoint } from '../../packages/recipients.ts'
import { authorization, blank, canonical, policy, randomID, type Action } from '../../packages/shared.ts'
import { secret, Store } from '../../packages/store.ts'
import { pin, scratch } from './fixture.ts'
import { labEdition } from './edition.ts'

export function author() {
  return { id: randomID(), ...keypair() }
}
export function envelope(
  person: ReturnType<typeof author>,
  request: Action,
  challenge: { nonce: string; expires: number },
) {
  const { nonce, expires } = challenge
  return { nonce, request, ...signed(authorization(person.key, nonce, expires, request), person.privateKey) }
}

export async function capture(out: string) {
  const source = scratch()
  const issuer = new Store(join(source, 'issuer'))
  const db = new Store(join(source, 'editorial'))
  try {
    issuer.set('isolated-role', 'issuer')
    db.set('isolated-role', 'editorial')
    const key = publicIssuer(issuer)
    const issuerId = sha(canonical(key))
    const edition = labEdition(pin, key)
    db.set('issuer', JSON.stringify(key))
    const password = secret()
    db.manage('editor', 'editor', password)
    db.manage('reviewer', 'reviewer', secret())
    const session = db.login('editor', password)
    const reviewer = db.token('reviewer')
    const grants = Array.from({ length: 4 }, () => issuer.invite())
    const signerPass = secret(),
      editorialPass = secret()
    // The old snapshots are valid, but predate all issuances and spends.
    buildSite(db)
    snapshotIssuer(issuer, join(out, 'old-issuer.tem'), signerPass, issuerId)
    await snapshot(db, join(out, 'old-editorial.tem'), editorialPass)
    const pending = await Promise.all(grants.slice(0, 3).map((grant) => prepareCredit(grant, key)))
    const credits = await Promise.all(
      pending.slice(0, 2).map((p) => finishCredit(p, (req) => issue(issuer, req))),
    )
    await issue(issuer, pending[2].request) // successful blind signature, response lost
    const published = author(),
      inReview = author()
    const act = (person: ReturnType<typeof author>, action: string, data = {}, token?: string) => {
      const id = person.id
      const cmd = { id, op: randomID(), version: db.getPaper(id)?.row.version ?? 0, action, data }
      return token
        ? staffAction(db, token, cmd)
        : writerAction(db, envelope(person, cmd, db.challenge('author')))
    }
    const draft = { ...blank(), title: '合成出刊稿', markdown: '一篇供復原演練使用的文章。', reward: '領取' }
    act(published, 'submit', { invite: credits[0], draft })
    act(published, 'assign', { reviewers: ['reviewer'] }, session)
    act(published, 'vote', {}, reviewer)
    act(published, 'accept', {}, session)
    act(published, 'consent', {
      root: db.getPaper(published.id)!.row.revision.root,
      policy,
      permissions: [],
      rights: '本人擁有權利',
    })
    act(published, 'schedule', { when: 0 }, session)
    work(db)
    assert.equal(db.getPaper(published.id)?.row.status, 'Published')
    // The test author and the synthetic event source keep separate records.
    // The author retains only a rolling digest, outside both backups.
    const { article, royaltyTitle } = db.getPaper(published.id)!.row
    const first = 'wallet:' + randomID()
    const next = 'wallet:' + randomID()
    let receipt
    let earlier
    const addresses: string[] = []
    for (const address of [first, next, first]) {
      act(published, 'recipient', { address, previous: addresses.at(-1) ?? null })
      receipt = advanceRecipient(article, royaltyTitle!, address, receipt)
      addresses.push(address)
      if (addresses.length === 1) {
        const digest = await snapshot(db, join(out, 'first-recipient.tem'), editorialPass)
        earlier = { receipt, digest }
      }
    }
    assert.ok(receipt && earlier)
    const checkpoint = recipientCheckpoint(receipt)
    act(inReview, 'submit', { invite: credits[1], draft: { ...draft, title: '待修訂合成稿' } })
    act(inReview, 'assign', { reviewers: ['reviewer'] }, session)
    act(
      inReview,
      'comment',
      { required: true, internal: false, body: '請補上測試條件', anchor: null },
      reviewer,
    )
    act(inReview, 'return', {}, session)
    assert.equal(db.getPaper(inReview.id)?.row.status, 'ChangesRequested')
    const challenge = db.challenge('author')
    const signerDigest = snapshotIssuer(issuer, join(out, 'issuer.tem'), signerPass, issuerId)
    const editorialDigest = await snapshot(db, join(out, 'editorial.tem'), editorialPass)
    return {
      issuerId,
      edition,
      signerDigest,
      editorialDigest,
      signerPass,
      editorialPass,
      session,
      password,
      challenge,
      published,
      receipt,
      earlier,
      checkpoint,
      addresses,
      inReview,
      spent: credits,
      pending: pending[2],
      usedGrant: grants[0],
      unusedGrant: grants[3],
    }
  } finally {
    issuer.close()
    db.close()
    rmSync(source, { force: true, recursive: true })
  }
}
