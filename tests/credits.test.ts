import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { issue, publicIssuer, spend, verifyIsolatedStore } from '../packages/issuer.ts'
import { canonical } from '../packages/shared.ts'
import { prepareCredit, finishCredit, restorePacket } from '../packages/quota.ts'
import { buildSite } from '../packages/publisher.ts'
import { sha } from '../packages/proofs.ts'
import {
  snapshot,
  recover,
  resume,
  snapshotIssuer,
  recoverIssuer,
  resumeIssuer,
} from '../packages/recovery.ts'
import { Store, secret } from '../packages/store.ts'

function fixture(t: TestContext) {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'credits-'))
  const opened: Store[] = []
  t.after(() => {
    for (const db of opened) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let now = Date.UTC(2026, 11, 12, 23, 59)
  function open(name = 'source') {
    const db = new Store(join(dir, name), () => now)
    opened.push(db)
    return db
  }
  const db = open()
  return { db, dir, open, set: (time: number) => (now = time), issuer: publicIssuer(db), grant: db.invite() }
}

test('only an exact retry recovers a lost signature, including across issuer connections', async (t) => {
  const { db, open, issuer, grant } = fixture(t)
  const other = open()
  const pending = await prepareCredit(grant, issuer)
  const [a, b] = await Promise.all([issue(db, pending.request), issue(other, pending.request)])
  assert.equal(a, b)
  await assert.rejects(
    finishCredit(pending, async () => ''),
    /不完整/,
  )
  const packet = await restorePacket(JSON.parse(JSON.stringify({ pending })), issuer)
  assert.ok('pending' in packet)
  const credit = await finishCredit(packet.pending, (request) => issue(other, request))
  assert.deepEqual(credit, await finishCredit(pending, async () => a))
  assert.deepEqual(await restorePacket({ credit }, issuer), { credit })
  assert.equal(db.all('SELECT * FROM invites').length, 0)
  const rows = db.all('SELECT * FROM issue_receipts')
  assert.equal(rows.length, 1)
  const records = JSON.stringify(rows)
  for (const value of [
    grant,
    sha(grant),
    pending.request.blinded,
    pending.inv,
    credit.message,
    credit.proof,
    a,
  ])
    assert.ok(!records.includes(value))
  db.tx(() => spend(db, credit))
  const copy = await finishCredit(pending, (request) => issue(db, request))
  assert.throws(() => other.tx(() => spend(other, copy)), /已使用/)
  assert.equal(db.all('SELECT * FROM spent').length, 1)
  await assert.rejects(issue(db, (await prepareCredit(grant, issuer)).request), /其他請求/)
})

test('competing blinded requests cannot both consume a grant and a failed transaction consumes nothing', async (t) => {
  const { db, open, issuer, grant } = fixture(t)
  const other = open()
  const a = await prepareCredit(grant, issuer)
  const b = await prepareCredit(grant, issuer)
  await assert.rejects(issue(db, { ...a.request, inv: a.inv }))
  db.db.exec(
    "CREATE TRIGGER fail_receipt BEFORE INSERT ON issue_receipts BEGIN SELECT RAISE(ABORT,'interrupted'); END",
  )
  await assert.rejects(issue(db, a.request), /interrupted/)
  assert.equal(db.all('SELECT * FROM invites').length, 1)
  db.db.exec('DROP TRIGGER fail_receipt')
  const results = await Promise.allSettled([issue(db, a.request), issue(other, b.request)])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(db.all('SELECT * FROM issue_receipts').length, 1)
  const [winner, loser] = results[0].status === 'fulfilled' ? [a, b] : [b, a]
  await assert.rejects(issue(db, loser.request), /其他請求/)
  const credit = await finishCredit(winner, (request) => issue(db, request))
  db.tx(() => spend(db, credit))
})

test('the recovery window ends at the second UTC midnight, even with a recent retry', async (t) => {
  const { db, issuer, grant, set } = fixture(t)
  const pending = await prepareCredit(grant, issuer)
  const sig = await issue(db, pending.request)
  const end = Date.UTC(2026, 11, 14)
  set(end - 1)
  assert.equal(await issue(db, pending.request), sig)
  set(end)
  await assert.rejects(issue(db, pending.request), /期限/)
  assert.equal(db.all('SELECT * FROM issue_receipts').length, 0)
  assert.equal(db.all('SELECT * FROM invites').length, 0)
  // Expiry bounds retry state, not the lifetime of an already obtained credit.
  const credit = await finishCredit(pending, async () => sig)
  db.tx(() => spend(db, credit))
})

test('a changed issuer cannot consume an unused grant prepared with the previous key', async (t) => {
  const { db, issuer, grant, open } = fixture(t)
  const prior = db.get('issuer')!
  const other = open('other')
  publicIssuer(other)
  const pending = await prepareCredit(grant, issuer)
  const unbound = { grant, blinded: pending.request.blinded }
  await assert.rejects(issue(db, unbound))
  // A legacy file may be upgraded locally, never an unbound network request.
  const legacy = { pending: { ...pending, request: unbound } }
  assert.deepEqual(await restorePacket(legacy, issuer), { pending })
  await assert.rejects(restorePacket(legacy, publicIssuer(other)), /公鑰/)
  const signing = issue(db, pending.request)
  db.set('issuer', other.get('issuer')!)
  await assert.rejects(signing, /公鑰/)
  await assert.rejects(issue(db, pending.request), /公鑰/)
  assert.equal(db.all('SELECT * FROM invites').length, 1)
  assert.equal(db.all('SELECT * FROM issue_receipts').length, 0)
  db.set('issuer', prior)
  const credit = await finishCredit(pending, (request) => issue(db, request))
  db.tx(() => spend(db, credit))
})

test('packet validation rejects another issuer, invalid proofs and mixed secrets', async (t) => {
  const { db, issuer, grant, open } = fixture(t)
  const other = open('other')
  const pending = await prepareCredit(grant, issuer)
  const credit = await finishCredit(pending, (request) => issue(db, request))
  await assert.rejects(restorePacket({ pending }, publicIssuer(other)))
  await assert.rejects(restorePacket({ credit }, publicIssuer(other)))
  await assert.rejects(restorePacket({ credit: { ...credit, proof: pending.inv } }, issuer))
  await assert.rejects(restorePacket({ pending, credit }, issuer))
  await assert.rejects(restorePacket({ credit: { ...credit, grant } }, issuer))
  db.set('issuer', other.get('issuer')!)
  await assert.rejects(issue(db, pending.request), /公鑰/)
})

test('an encrypted checkpoint preserves a pending response without reviving its grant', async (t) => {
  const { db, dir, issuer, grant, open } = fixture(t)
  const pending = await prepareCredit(grant, issuer)
  const sig = await issue(db, pending.request)
  buildSite(db)
  const file = join(dir, 'archive.tem')
  const password = secret()
  await snapshot(db, file, password)
  recover(join(dir, 'recovered'), file, file + '.checkpoint', password)
  const recovered = open('recovered')
  await assert.rejects(issue(recovered, pending.request), /復原尚未核對/)
  resume(recovered)
  assert.equal(await issue(recovered, pending.request), sig)
  await assert.rejects(issue(recovered, (await prepareCredit(grant, issuer)).request), /其他請求/)
})

test('issuer recovery requires a separate pinned snapshot and a verified signing role', async (t) => {
  const { db, dir, open, issuer, grant, set } = fixture(t)
  const pin = sha(canonical(issuer))
  const pass = secret()
  const archive = join(dir, 'issuer.tem')
  const target = join(dir, 'target')
  const missing = open('empty')
  assert.throws(() => verifyIsolatedStore(missing, 'issuer', pin), /缺少/)
  assert.equal(missing.get('issuer'), undefined)
  missing.set('issuer', JSON.stringify(issuer))
  assert.throws(() => snapshotIssuer(missing, archive, pass, pin), /簽發端/)
  assert.throws(() => verifyIsolatedStore(db, 'editorial', pin), /收稿端/)
  missing.invite()
  assert.throws(() => verifyIsolatedStore(missing, 'editorial', pin), /收稿端/)
  const pending = await prepareCredit(grant, issuer)
  const signature = await issue(db, pending.request)
  db.set('PRIVATE_CANARY', secret())
  db.challenge('author')
  const point = { digest: snapshotIssuer(db, archive, pass, pin), issuerId: pin }
  assert.throws(() => snapshotIssuer(db, archive, pass, pin))
  assert.throws(() => recoverIssuer(target, archive, secret(), point))
  assert.throws(() => recoverIssuer(target, archive, pass, { ...point, issuerId: '0'.repeat(64) }), /公鑰/)
  const damaged = readFileSync(archive)
  damaged[damaged.length - 1] ^= 1
  writeFileSync(archive + '.bad', damaged)
  assert.throws(() => recoverIssuer(target, archive + '.bad', pass, { ...point, digest: sha(damaged) }))
  assert.ok(!existsSync(target))
  // The restore and the retry must not move the original expiration.
  const end = Date.UTC(2026, 11, 14)
  set(end - 1)
  recoverIssuer(target, archive, pass, point)
  assert.throws(() => recoverIssuer(target, archive, pass, point), /覆蓋/)
  const restored = open('target')
  assert.equal(restored.get('PRIVATE_CANARY'), undefined)
  assert.equal(restored.all('SELECT * FROM challenges').length, 0)
  await assert.rejects(issue(restored, pending.request), /尚未核對/)
  assert.throws(() => resume(restored), /不可啟動/)
  assert.throws(() => resumeIssuer(restored, '0'.repeat(64)), /公鑰/)
  restored.invite()
  assert.throws(() => resumeIssuer(restored, pin), /異動/)
  restored.run('DELETE FROM invites')
  resumeIssuer(restored, pin)
  assert.equal(await issue(restored, pending.request), signature)
  set(end)
  await assert.rejects(issue(restored, pending.request), /期限/)
  assert.throws(() => resumeIssuer(restored, pin))
})
