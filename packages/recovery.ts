import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { mkdirSync, writeFileSync, readFileSync, existsSync, mkdtempSync, rmSync, renameSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { zipSync, unzipSync } from 'fflate'
import { Store, ensure, hour } from './store.ts'
import {
  git,
  here,
  mainTip,
  createPublicationBundle,
  verifyHistory,
  buildSite,
  verifyLibrary,
  verifyRestoredLibrary,
} from './publisher.ts'
import { sha } from './proofs.ts'
import { canonical, randomID } from './shared.ts'
import { verifyIsolatedStore } from './issuer.ts'
import { z } from 'zod'

const editorialMarker = Buffer.from('TEM1')
const issuerMarker = Buffer.from('TEMI')
function encrypt(data: Buffer, password: string, marker = editorialMarker) {
  ensure(password.length >= 16, '備份密碼不足 16 字元')
  const salt = randomBytes(16),
    iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', scryptSync(password, salt, 32), iv)
  cipher.setAAD(marker)
  const body = Buffer.concat([cipher.update(data), cipher.final()])
  return Buffer.concat([marker, salt, iv, cipher.getAuthTag(), body])
}
function decrypt(bytes: Buffer, password: string, marker = editorialMarker) {
  ensure(bytes.subarray(0, 4).equals(marker), '無效的備份格式')
  const cipher = createDecipheriv(
    'aes-256-gcm',
    scryptSync(password, bytes.subarray(4, 20), 32),
    bytes.subarray(20, 32),
  )
  cipher.setAAD(marker)
  cipher.setAuthTag(bytes.subarray(32, 48))
  return Buffer.concat([cipher.update(bytes.subarray(48)), cipher.final()])
}
function quarantineStamp(db: DatabaseSync) {
  // Read both keys in one statement so a second hold cannot look unchanged.
  return canonical(
    db.prepare("SELECT k,v FROM settings WHERE k IN ('quarantine','quarantine-id') ORDER BY k").all(),
  )
}
// A separate copy of the latest checkpoint is needed to detect rollback.
function checkpoint(db: Store, head = mainTip(db)) {
  const receipts = db.all('SELECT digest,expires FROM issue_receipts ORDER BY digest')
  return canonical({
    head,
    staff: db.all('SELECT name,role,active,salt,passkey FROM staff ORDER BY name'),
    papers: db.all('SELECT id,author_key,doc FROM papers ORDER BY id').map((r) => sha(canonical(r))),
    ...(db.one('SELECT 1 FROM authors')
      ? {
          accounts: ['authors', 'author_papers', 'drafts', 'payouts'].map((table) =>
            sha(canonical(db.all('SELECT * FROM ' + table + ' ORDER BY rowid'))),
          ),
        }
      : {}),
    ...(db.one('SELECT 1 FROM telegram')
      ? { telegram: sha(canonical(db.all('SELECT * FROM telegram ORDER BY uid'))) }
      : {}),
    spent: db.all('SELECT digest FROM spent ORDER BY digest'),
    invites: db.all('SELECT digest FROM invites ORDER BY digest'),
    // A pre-v4 checkpoint has no retry records.
    ...(receipts.length ? { receipts } : {}),
    access: db.get('public'),
  })
}
export async function snapshot(db: Store, target: string, password: string) {
  ensure(!existsSync(target), '備份目的地已存在')
  ensure(
    db.papers().every((r) => r.status !== 'Publishing'),
    '請等出刊完成',
  )
  const dir = here(db),
    tmp = mkdtempSync(join(db.dir, 'backup-'))
  try {
    const tip = mainTip(db)
    const before = checkpoint(db, tip)
    const quarantine = quarantineStamp(db.db)
    verifyLibrary(db)
    ensure(!git(dir, 'status', '--porcelain'), '出版庫有待處理變更')
    ensure(!db.one("SELECT 1 FROM outbox WHERE dest='retract' AND state<>'done'"), '請先完成撤稿同步')
    await backup(db.db, join(tmp, 'data'))
    createPublicationBundle(db, resolve(tmp, 'history'), tip)
    // Verify the objects and ledger that will actually travel together.
    const repo = resolve(tmp, 'verify.git')
    git(tmp, 'clone', '--bare', '--quiet', '--branch', 'main', resolve(tmp, 'history'), repo)
    git(repo, 'fsck', '--full', '--strict', '--no-dangling')
    ensure(git(repo, 'rev-parse', 'HEAD') === tip, '備份套件版本不符')
    const ledger = new DatabaseSync(join(tmp, 'data'), { readOnly: true })
    try {
      ensure(quarantineStamp(ledger) === quarantine, '資料異動，請重試')
      verifyHistory(db, repo, tip, ledger)
    } finally {
      ledger.close()
    }
    const mark = checkpoint(db)
    ensure(before === mark && quarantineStamp(db.db) === quarantine, '資料異動，請重試')
    const pack = encrypt(
      Buffer.from(
        zipSync({ db: readFileSync(join(tmp, 'data')), bundle: readFileSync(join(tmp, 'history')) }),
      ),
      password,
    )
    const gate = encrypt(
      Buffer.from(JSON.stringify({ at: db.clock(), fingerprint: sha(mark), digest: sha(pack), quarantine })),
      password,
    )
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, pack, { mode: 0o600, flag: 'wx' })
    try {
      // Serialize only the final checkpoint with emergency hold requests,
      // leaving the large archive write outside the SQLite writer lock.
      db.tx(() => {
        ensure(quarantineStamp(db.db) === quarantine, '資料異動，請重試')
        writeFileSync(target + '.checkpoint', gate, { mode: 0o600, flag: 'wx' })
      })
    } catch (error) {
      rmSync(target, { force: true })
      throw error
    }
    return sha(pack)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}
export type IsolatedPoint = { issuerId: string; digest: string }

// An isolated issuer owns no publication repository. Only copy signing
// material and the two single-use ledgers, never the whole shared schema.
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const issuerBackup = z.strictObject({
  schema: z.literal('tem-issuer-v1'),
  key: z.string(),
  invites: z.array(z.strictObject({ digest })),
  receipts: z.array(z.strictObject({ digest, expires: z.int().positive() })),
})

function issuerState(db: Store, issuerId: string) {
  verifyIsolatedStore(db, 'issuer', issuerId)
  return canonical(
    issuerBackup.parse({
      schema: 'tem-issuer-v1',
      key: db.get('issuer'),
      invites: db.all('SELECT digest FROM invites ORDER BY digest'),
      receipts: db.all('SELECT digest,expires FROM issue_receipts ORDER BY digest'),
    }),
  )
}

export function snapshotIssuer(db: Store, target: string, password: string, issuerId: string) {
  ensure(db.get('restored') !== 'hold', '復原尚未核對')
  const data = db.tx(() => issuerState(db, issuerId))
  const bytes = encrypt(Buffer.from(data), password, issuerMarker)
  mkdirSync(dirname(target), { recursive: true })
  db.tx(() => {
    ensure(issuerState(db, issuerId) === data, '簽發資料異動，請重試')
    writeFileSync(target, bytes, { mode: 0o600, flag: 'wx' })
  })
  return sha(bytes)
}

export function recoverIssuer(target: string, archive: string, password: string, point: IsolatedPoint) {
  ensure(!existsSync(target), '拒絕覆蓋現有執行環境')
  const bytes = readFileSync(archive)
  ensure(sha(bytes) === point.digest, '簽發備份與最新摘要不符')
  const data = issuerBackup.parse(JSON.parse(decrypt(bytes, password, issuerMarker).toString()))
  const tmp = mkdtempSync(resolve(dirname(target), 'restore-issuer-'))
  try {
    const db = new Store(tmp)
    try {
      db.tx(() => {
        db.set('issuer', data.key)
        verifyIsolatedStore(db, 'issuer', point.issuerId)
        for (const item of data.invites) db.run('INSERT INTO invites VALUES(?)', item.digest)
        for (const item of data.receipts)
          db.run('INSERT INTO issue_receipts VALUES(?,?)', item.digest, item.expires)
        db.set('isolated-role', 'issuer')
        db.set('issuer-restore', sha(canonical(data)))
        db.set('restored', 'hold')
      })
    } finally {
      db.close()
    }
    renameSync(tmp, target)
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true })
    throw e
  }
}

export function resumeIssuer(db: Store, issuerId: string) {
  db.tx(() => {
    ensure(
      db.get('isolated-role') === 'issuer' && db.get('restored') === 'hold',
      '此環境並未等待簽發端復原確認',
    )
    ensure(sha(issuerState(db, issuerId)) === db.get('issuer-restore'), '簽發復原資料異動')
    db.run("DELETE FROM settings WHERE k='issuer-restore'")
    db.set('restored', 'checked')
  })
}

export function recover(
  target: string,
  archive: string,
  latest: string,
  password: string,
  point?: IsolatedPoint,
) {
  ensure(!existsSync(target), '拒絕覆蓋現有執行環境')
  const record = JSON.parse(decrypt(readFileSync(latest), password).toString())
  const bytes = readFileSync(archive)
  ensure(
    sha(bytes) === record.digest && (!point || point.digest === record.digest),
    '備份與最新處置紀錄不符，停止復原',
  )
  const data = unzipSync(decrypt(bytes, password))
  const tmp = mkdtempSync(resolve(dirname(target), 'restore-'))
  try {
    writeFileSync(join(tmp, 'journal.db'), data.db, { mode: 0o600 })
    const raw = new DatabaseSync(join(tmp, 'journal.db'), { readOnly: true })
    try {
      ensure(raw.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok')
    } finally {
      raw.close()
    }
    writeFileSync(join(tmp, 'history.bundle'), data.bundle)
    git(tmp, 'clone', '--no-local', '--quiet', '--branch', 'main', resolve(tmp, 'history.bundle'), 'library')
    git(join(tmp, 'library'), 'remote', 'remove', 'origin')
    rmSync(join(tmp, 'history.bundle'))
    const db = new Store(tmp)
    try {
      ensure(record.fingerprint === sha(checkpoint(db)), '處置或權限不一致')
      ensure(!db.get('isolated-role') || point, '隔離復原需要獨立保管的最新摘要')
      if (point) verifyIsolatedStore(db, 'editorial', point.issuerId)
      // Older authenticated checkpoints only have the fingerprint and pack digest.
      ensure(
        record.quarantine === undefined || record.quarantine === quarantineStamp(db.db),
        '暫停紀錄不一致',
      )
      db.tx(() => {
        db.run('DELETE FROM sessions')
        db.run('DELETE FROM author_sessions')
        db.run('DELETE FROM login_codes')
        db.run('DELETE FROM bot_buttons')
        db.run("UPDATE payouts SET state='check' WHERE network<>'local' AND state='pending'")
        db.run("UPDATE mail SET state='uncertain' WHERE state IN ('pending','sending')")
        db.run('DELETE FROM challenges')
        if (point) db.set('isolated-role', 'editorial')
        db.set('worker', '0')
        db.set('restored', 'hold')
        db.run("UPDATE outbox SET state='pending',until_at=0 WHERE state='running'")
      })
      verifyRestoredLibrary(db)
    } finally {
      db.close()
    }
    renameSync(tmp, target)
  } catch (e) {
    rmSync(tmp, { force: true, recursive: true })
    throw e
  }
}
export function resume(db: Store) {
  ensure(db.get('isolated-role') !== 'issuer', '簽發端不可啟動出版工作')
  ensure(db.get('restored') === 'hold', '此環境並未等待復原確認')
  verifyLibrary(db)
  buildSite(db)
  db.tx(() => {
    ensure(db.get('restored') === 'hold', '此環境並未等待復原確認')
    // Completed deliveries belong to the source installation. Even an
    // unchanged tip needs a fresh verified bundle at the restored destination.
    db.enqueue('restore/' + randomID() + '/mirror', '', 'mirror', '同步復原鏡像')
    db.set('restored', 'checked')
  })
}
export function purge(db: Store, days: number, apply = false) {
  ensure(Number.isSafeInteger(days) && days >= 1, '請明確指定保留天數')
  function candidates() {
    const cutoff = db.clock() - days * 24 * hour
    return db
      .papers()
      .filter((r) => !r.releases.length && ['Rejected', 'Withdrawn'].includes(r.status) && r.updated < cutoff)
  }
  if (!apply) return { candidates: candidates().length, applied: false }
  return db.tx(() => {
    const expired = candidates()
    for (const r of expired) {
      const key = db.getPaper(r.id)!.key
      db.run('INSERT OR IGNORE INTO old_keys VALUES(?)', sha(key))
      db.run(
        'DELETE FROM drafts WHERE id=? AND owner=(SELECT owner FROM author_papers WHERE id=?)',
        r.id,
        r.id,
      )
      db.run('DELETE FROM papers WHERE id=?', r.id)
      db.run('DELETE FROM audit WHERE id=?', r.id)
      db.run('DELETE FROM outbox WHERE id=?', r.id)
      db.run('DELETE FROM operations WHERE scope LIKE ?', '%/' + r.id)
      db.run('DELETE FROM settings WHERE k LIKE ?', 'author/' + r.id + '/%')
    }
    return { candidates: expired.length, applied: true }
  })
}
