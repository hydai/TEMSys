import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { staffAction } from '../../packages/editorial.ts'
import { verifyIsolatedStore } from '../../packages/issuer.ts'
import { git, here, work } from '../../packages/publisher.ts'
import { finishCredit, prepareCredit, type Pending } from '../../packages/quota.ts'
import { recover, recoverIssuer, resume, resumeIssuer } from '../../packages/recovery.ts'
import {
  advanceRecipient,
  checkReceipt,
  recipientCheckpoint,
  verifyRecipientHistory,
} from '../../packages/recipients.ts'
import { reconcileRegistration, simulationEvents } from '../../packages/royalty.ts'
import { blank, eligibility, randomID, type Row } from '../../packages/shared.ts'
import { Store } from '../../packages/store.ts'
import { fixture, scratch } from './fixture.ts'
import { author, type capture, consent, envelope } from './replacement.ts'

export async function rehearse(
  t: TestContext,
  archives: string,
  material: Awaited<ReturnType<typeof capture>>,
) {
  // The source stores and their keys on disk are gone before the first restore.
  const { issuerId, signerPass, editorialPass, signerDigest, editorialDigest, published, inReview } = material
  const parent = scratch()
  const issuerPath = join(parent, 'issuer', 'data'),
    editorPath = join(parent, 'editorial', 'data')
  mkdirSync(join(parent, 'issuer'))
  mkdirSync(join(parent, 'editorial'))
  const signerPoint = { issuerId, digest: signerDigest },
    editorPoint = { issuerId, digest: editorialDigest }
  const from = (name: string) => join(archives, name + '.tem')
  const editorial = (file: string, point = editorPoint) =>
    recover(editorPath, file, file + '.checkpoint', editorialPass, point)
  try {
    assert.throws(() => recoverIssuer(issuerPath, from('old-issuer'), signerPass, signerPoint), /最新摘要/)
    // Even an old editorial archive paired with its own valid checkpoint is stale.
    assert.throws(() => editorial(from('old-editorial')), /最新處置/)
    assert.throws(
      () => recover(editorPath, from('editorial'), from('editorial') + '.checkpoint', editorialPass),
      /最新摘要/,
    )
    assert.throws(() => editorial(from('editorial'), { ...editorPoint, issuerId: '0'.repeat(64) }), /公鑰/)
    assert.ok(!existsSync(issuerPath) && !existsSync(editorPath))

    // Pair the actual first registration snapshot with the matching old
    // operator checkpoint and old author file. Leave that restore on hold.
    const { earlier, checkpoint } = material
    const archive = from('first-recipient')
    assert.throws(() => editorial(archive), /最新處置/)
    const oldPath = join(parent, 'before-change')
    recover(oldPath, archive, archive + '.checkpoint', editorialPass, { issuerId, digest: earlier.digest })
    const old = new Store(oldPath)
    try {
      assert.equal(old.get('restored'), 'hold')
      const row = old.getPaper(published.id)!.row
      const history = { article: row.article, title: row.royaltyTitle, recipients: [row.fixtureRecipient] }
      assert.equal(row.fixtureRecipient, material.addresses.at(-1))
      assert.deepEqual(checkReceipt(row, earlier.receipt), earlier.receipt)
      assert.equal(verifyRecipientHistory(earlier.receipt, history), 1)
      assert.equal(checkReceipt(row, earlier.receipt, checkpoint), undefined)
      assert.throws(() => verifyRecipientHistory(earlier.receipt, history, checkpoint), /核對碼/)
      // If the author's independent code also rolls back, the old set agrees.
      assert.equal(verifyRecipientHistory(earlier.receipt, history, recipientCheckpoint(earlier.receipt)), 1)
    } finally {
      old.close()
    }

    const start = performance.now()
    recoverIssuer(issuerPath, from('issuer'), signerPass, signerPoint)
    editorial(from('editorial'))
    const issuer = new Store(issuerPath)
    const editor = new Store(editorPath)
    try {
      for (const db of [issuer, editor]) assert.equal(db.get('restored'), 'hold')
      verifyIsolatedStore(issuer, 'issuer', issuerId)
      verifyIsolatedStore(editor, 'editorial', issuerId)
      assert.throws(() => editor.session(material.session), /重新登入/)
      assert.throws(() => editor.consume(material.challenge.nonce, 'author'), /失效/)
      assert.throws(() => work(editor), /復原/)
      assert.equal(issuer.all('SELECT * FROM issue_receipts').length, 3)
      assert.equal(issuer.all('SELECT * FROM invites').length, 1)
      assert.equal(editor.all('SELECT * FROM spent').length, 2)
      assert.ok(!existsSync(join(issuerPath, 'library')))
      resume(editor)
      resumeIssuer(issuer, issuerId)
      work(editor)
      assert.equal(
        readFileSync(join(editorPath, 'mirror', 'LATEST'), 'utf8'),
        git(here(editor), 'rev-parse', 'HEAD'),
      )
      for (const name of ['source.zip', 'offline.zip']) {
        const files = unzipSync(readFileSync(join(editorPath, 'site', name)))
        for (const data of Object.values(files)) {
          const bytes = Buffer.from(data)
          for (const marker of [
            ...material.addresses,
            material.receipt.digest,
            material.receipt.previous!,
            checkpoint,
          ])
            assert.ok(!bytes.includes(marker), 'private recipient evidence in public archive')
        }
      }
    } finally {
      issuer.close()
      editor.close()
    }

    // Restoration must reuse the approved release, never mint a replacement.
    const { edition } = material
    await assert.rejects(
      fixture(t, {
        parent,
        issuerId,
        edition: { ...edition, approval: { ...edition.approval, releaseId: '0'.repeat(64) } },
      }),
      /指定發行版本/,
    )
    const { origin, db, trust, logBytes } = await fixture(t, { parent, issuerId, edition })
    const elapsed = Math.round(performance.now() - start)
    const post = (path: string, body: unknown) =>
      fetch(origin + '/api/' + path, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const send = async (
      person: ReturnType<typeof author>,
      action: string,
      data = {},
      version = 0,
      id = person.id,
    ) => {
      const challenge = await post('challenge', {}).then((r) => r.json())
      const request = { id, version, action, data, op: randomID() }
      return post('message', envelope(person, request, challenge))
    }
    const read = async (who: ReturnType<typeof author>) => {
      const res = await send(who, 'read')
      assert.equal(res.status, 200)
      return (await res.json()) as Row
    }
    assert.equal((await send(published, 'read', {}, 0, inReview.id)).status, 404)
    assert.equal((await send(inReview, 'read', {}, 0, published.id)).status, 404)
    const release = await read(published)
    assert.equal(release.status, 'Published')
    assert.equal(eligibility(release.revision), '可模擬評級')
    const { receipt, addresses } = material
    assert.deepEqual(checkReceipt(release, receipt, checkpoint), receipt)
    assert.ok(!JSON.stringify(release).includes(checkpoint))
    assert.equal(checkReceipt(await read(inReview), receipt), undefined)
    const { article, royaltyTitle: title } = release
    assert.ok(title)
    const compare = (history: string[]) =>
      reconcileRegistration(simulationEvents(title, 'admin', [20, 80], true, history), new Map([[1, 'x']]), {
        article,
        title,
        route: 'admin',
        receipt,
        checkpoint,
      })
    assert.equal(compare(addresses).status, '模擬已領')
    assert.throws(() => compare([addresses[0]]), /核對檔/)
    assert.throws(() => compare([addresses[0], 'wallet:' + randomID(), addresses[0]]), /核對檔/)
    const editorToken = db.login('editor', material.password)
    const simulation = { route: 'admin', levels: [20, 80], claim: true }
    const payment = staffAction(db, editorToken, {
      id: published.id,
      version: release.version,
      action: 'simulation',
      op: randomID(),
      data: simulation,
    }) as { units: string; status: string }
    assert.equal(payment.status, '模擬已領')
    assert.equal(payment.units, '50000000')
    const address = 'wallet:' + randomID()
    const change = await send(
      published,
      'recipient',
      { address, previous: release.fixtureRecipient },
      release.version,
    )
    assert.equal(change.status, 200)
    const updated = await read(published)
    const fresh = advanceRecipient(article, title, address, receipt)
    assert.equal(checkReceipt(updated, fresh, checkpoint), undefined)
    assert.deepEqual(checkReceipt(updated, fresh, recipientCheckpoint(fresh)), fresh)
    assert.equal(checkReceipt(updated, receipt), undefined)
    const revision = await read(inReview)
    assert.equal(revision.status, 'ChangesRequested')
    assert.equal(revision.threads[0].state, 'open')
    assert.equal(revision.revision.source, material.prior.source)
    const revise = {
      seq: revision.revision.seq,
      draft: { ...material.prior, markdown: '以兩個獨立目錄模擬備份與還原。' },
    }
    assert.equal((await send(inReview, 'revise', revise, revision.version)).status, 409)
    const reply = await send(
      inReview,
      'reply',
      { thread: revision.threads[0].id, body: '已補上測試條件' },
      revision.version,
    )
    assert.equal(reply.status, 200)
    const answered = await read(inReview)
    assert.equal(answered.threads[0].state, 'answered')
    assert.equal((await send(inReview, 'revise', revise, answered.version)).status, 200)
    const staff = (token: string, action: string, data = {}) =>
      staffAction(db, token, {
        id: inReview.id,
        version: db.getPaper(inReview.id)!.row.version,
        action,
        op: randomID(),
        data,
      })
    const reviewer = db.token('reviewer')
    staff(editorToken, 'assign', { reviewers: ['reviewer'] })
    assert.throws(() => staff(reviewer, 'vote'), /必要討論/)
    staff(reviewer, 'resolve', { thread: revision.threads[0].id })
    assert.throws(() => staff(editorToken, 'accept'), /獨立審查/)
    staff(reviewer, 'vote')
    staff(editorToken, 'accept')
    const accepted = await read(inReview)
    assert.equal(accepted.status, 'Accepted')
    assert.equal((await send(inReview, 'consent', consent(accepted), accepted.version)).status, 200)
    staff(editorToken, 'schedule', { when: 0 })
    work(db)
    const prior = await read(inReview)
    assert.equal(prior.status, 'Published')
    assert.equal(prior.revision.reward, '領取')
    assert.equal(eligibility(prior.revision), '既刊不列獎勵')
    assert.equal(prior.royaltyTitle, undefined)
    assert.equal(prior.fixtureRecipient, undefined)
    assert.equal(db.one("SELECT 1 FROM outbox WHERE id=? AND dest='system/royalty'", inReview.id), undefined)
    assert.equal(
      (await send(inReview, 'recipient', { address: 'wallet:' + randomID(), previous: null }, prior.version))
        .status,
      403,
    )
    assert.throws(() => staff(editorToken, 'simulation', simulation), /無模擬領款資格/)

    const newPaper = author()
    const draft = { ...blank(), title: '復原後新稿', markdown: '全新合成稿' }
    for (const invite of material.spent)
      assert.equal((await send(newPaper, 'submit', { draft, invite })).status, 403)
    const other = await prepareCredit(material.usedGrant, trust.publicKey)
    assert.equal((await post('issue', other.request)).status, 403)
    const issue = async (request: Pending['request']) => {
      const res = await post('issue', request)
      assert.equal(res.status, 200)
      return (await res.json()).signature
    }
    const invite = await finishCredit(material.pending, issue)
    assert.equal((await send(newPaper, 'submit', { draft, invite })).status, 201)
    const duplicate = await finishCredit(material.pending, issue)
    assert.equal((await send(author(), 'submit', { draft, invite: duplicate })).status, 403)
    await finishCredit(await prepareCredit(material.unusedGrant, trust.publicKey), issue)
    assert.equal(db.all('SELECT * FROM spent').length, 3)
    assert.equal(db.papers().length, 3)
    assert.equal(db.getPaper(newPaper.id)!.row.status, 'Submitted')
    assert.equal(logBytes(), 0)
    t.diagnostic(
      'Recovered both services and verified the mirror in ' +
        elapsed +
        ' ms. Detected a joint recipient rollback with a separately kept code. One interrupted issuance recovered, three total spends.',
    )
    return { db, elapsed, payment, fresh }
  } finally {
    t.after(() => rmSync(parent, { force: true, recursive: true }))
  }
}
