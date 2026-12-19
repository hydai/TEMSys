import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha } from './proofs.ts'
import { randomID, roles, staffPassword, type Row, type Role, type Staff, type Term } from './shared.ts'
export class Problem extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export function ensure(value: unknown, msg = '不允許這項操作', status = 403): asserts value {
  if (!value) throw new Problem(status, msg)
}
export const hidden = '找不到稿件'
export const conflict = '稿件已更新，請重新整理並比較版本'
export const secret = () => randomBytes(32).toString('base64url')
export const hour = 3600000
export type User = Staff & {
  digest: string | null
  salt: string | null
  passkey: string | null
  github_id: number | null
}
// Names the system writes as actors or outbox destinations. `github` records
// changes applied from team membership.
export const reservedNames = ['author', 'system', 'publish', 'site', 'mirror', 'retract', 'github']
export const staffName = /^[a-z][a-z0-9_-]{2,31}$/
export class Store {
  db: DatabaseSync
  dir: string
  clock: () => number
  private operationKey: Buffer
  // Roles that may use a local password or passkey. With GitHub teams enabled
  // only the break-glass administrators stay local.
  localRoles: readonly Role[] = roles
  // Sessions of GitHub accounts end when membership has not been confirmed
  // within this period. Unset when GitHub teams are disabled.
  githubStaleMs?: number
  constructor(dir: string, clock = Date.now) {
    this.dir = dir
    this.clock = clock
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(dir, 'journal.db'))
    try {
      this.db.exec(
        `PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;`,
      )
      if (this.one<{ user_version: number }>('PRAGMA user_version')!.user_version > 5)
        throw Error('資料庫版本過新')
      this.db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS staff(name TEXT PRIMARY KEY,role TEXT NOT NULL,active INTEGER NOT NULL,digest TEXT,salt TEXT,passkey TEXT);
 CREATE TABLE IF NOT EXISTS sessions(digest TEXT PRIMARY KEY,name TEXT REFERENCES staff,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS challenges(nonce TEXT PRIMARY KEY,purpose TEXT NOT NULL,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS invites(digest TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS issue_receipts(digest TEXT PRIMARY KEY,expires INTEGER NOT NULL) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS issue_expiry ON issue_receipts(expires);
 CREATE TABLE IF NOT EXISTS spent(digest TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS papers(id TEXT PRIMARY KEY,author_key TEXT NOT NULL UNIQUE,doc TEXT NOT NULL CHECK(json_valid(doc)));
 CREATE TABLE IF NOT EXISTS old_keys(digest TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS operations(scope TEXT,op TEXT,digest TEXT,PRIMARY KEY(scope,op));
 CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY,at INTEGER,actor TEXT,id TEXT,action TEXT,state TEXT);
 CREATE TABLE IF NOT EXISTS outbox(k TEXT PRIMARY KEY,id TEXT,dest TEXT,message TEXT,due INTEGER,
  tries INTEGER DEFAULT 0,state TEXT DEFAULT 'pending',until_at INTEGER DEFAULT 0);
 CREATE INDEX IF NOT EXISTS ready ON outbox(state,due);
 CREATE TABLE IF NOT EXISTS terms(version INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT,approved INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);
 CREATE TABLE IF NOT EXISTS quotas(bucket TEXT PRIMARY KEY,n INTEGER,expires INTEGER);
 `)
      // Keep the idempotency key out of SQLite and database snapshots. The write
      // transaction serializes first startup between the web and job processes.
      const keyPath = join(dir, 'operations.key')
      if (!existsSync(keyPath)) writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: 'wx' })
      this.operationKey = readFileSync(keyPath)
      ensure(this.operationKey.length === 32, '操作驗證金鑰無效')
      if (this.one<{ user_version: number }>('PRAGMA user_version')!.user_version === 1) {
        // v1 did not record action types. Protect every old staff digest.
        for (const row of this.all<{ rowid: number; digest: string }>(
          "SELECT rowid,digest FROM operations WHERE scope LIKE 'staff/%' AND length(digest)=64",
        )) {
          this.run(
            'UPDATE operations SET digest=? WHERE rowid=?',
            this.protectOperation(row.digest),
            row.rowid,
          )
        }
      }
      if (!this.one("SELECT 1 FROM pragma_table_info('staff') WHERE name='accountVersion'"))
        this.db.exec('ALTER TABLE staff ADD COLUMN accountVersion INTEGER NOT NULL DEFAULT 1')
      // v5: accounts whose role comes from GitHub team membership. `github_state`
      // is member, removed or conflict. `held` is a local suspension that
      // membership changes cannot lift.
      if (!this.one("SELECT 1 FROM pragma_table_info('staff') WHERE name='github_id'"))
        this.db.exec(`ALTER TABLE staff ADD COLUMN github_id INTEGER;
 ALTER TABLE staff ADD COLUMN github_login TEXT;
 ALTER TABLE staff ADD COLUMN github_state TEXT;
 ALTER TABLE staff ADD COLUMN held INTEGER NOT NULL DEFAULT 0;
 CREATE UNIQUE INDEX staff_github ON staff(github_id) WHERE github_id IS NOT NULL;`)
      this.db.exec('PRAGMA user_version=5; COMMIT;')
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      this.db.close()
      throw error
    }
  }
  protectOperation(digest: string) {
    return 'hmac:' + createHmac('sha256', this.operationKey).update(digest).digest('hex')
  }
  all<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[]
  }
  one<T>(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined
  }
  run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args)
  }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const v = fn()
      this.db.exec('COMMIT')
      return v
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  get(k: string) {
    return this.one<{ v: string }>('SELECT v FROM settings WHERE k=?', k)?.v
  }
  set(k: string, v: string) {
    this.run('INSERT OR REPLACE INTO settings VALUES (?,?)', k, v)
  }
  manage(name: string, role: Role, password: string, active = true) {
    ensure(
      staffName.test(name) &&
        !reservedNames.includes(name) &&
        !/^gh-[0-9]+$/.test(name) &&
        staffPassword.safeParse(password).success,
      '帳號或密碼格式不符',
      422,
    )
    ensure(
      !this.one('SELECT 1 FROM staff WHERE name=? AND github_id IS NOT NULL', name),
      'GitHub 帳號不使用本機密碼',
      409,
    )
    ensure(this.localRoles.includes(role), '啟用 GitHub 團隊後，本機帳號僅限管理員', 409)
    const salt = secret()
    const digest = scryptSync(password, salt, 32).toString('hex')
    this.run(
      `INSERT INTO staff(name,role,active,digest,salt) VALUES(?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET
 role=excluded.role,active=excluded.active,salt=excluded.salt,digest=excluded.digest,passkey=NULL,
 accountVersion=staff.accountVersion+1`,
      name,
      role,
      +active,
      digest,
      salt,
    )
    this.run('DELETE FROM sessions WHERE name=?', name)
  }
  staff() {
    return this.all<
      Staff & {
        accountVersion: number
        github_login: string | null
        github_state: string | null
        held: number
      }
    >('SELECT name,role,active,accountVersion,github_login,github_state,held FROM staff ORDER BY name').map(
      ({ github_login, github_state, held, ...s }) => ({
        ...s,
        active: !!s.active,
        ...(github_login ? { github: github_login, githubState: github_state ?? '', held: !!held } : {}),
      }),
    )
  }
  // Local credentials apply only to local accounts in a role still allowed
  // to sign in locally.
  local(user: User | undefined): user is User & { digest: string; salt: string } {
    return !!user && user.github_id === null && !!user.digest && this.localRoles.includes(user.role)
  }
  // An active account in this role that can still sign in. Local editors and
  // reviewers left from before GitHub teams were enabled cannot.
  usable(name: string, role: Role) {
    const u = this.user(name)
    return !!u && u.role === role && (u.github_id !== null || this.localRoles.includes(u.role))
  }
  user(name: string) {
    return this.one<User>('SELECT * FROM staff WHERE name=? AND active=1', name)
  }
  token(name: string) {
    ensure(this.user(name))
    const value = secret()
    this.run('INSERT INTO sessions VALUES (?,?,?)', sha(value), name, this.clock() + 8 * hour)
    return value
  }
  limit(bucket: string, max: number, seconds: number) {
    this.run('DELETE FROM quotas WHERE expires<=?', this.clock())
    const row = this.one<{ n: number }>(
      'INSERT INTO quotas VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET n=n+1 RETURNING n',
      bucket,
      this.clock() + seconds * 1000,
    )!
    ensure(row.n <= max, '請稍後再試', 429)
  }
  login(name: string, password: string) {
    this.limit('staff:' + sha(name), 10, 60)
    const user = this.user(name)
    const pass = scryptSync(password, user?.salt ?? 'missing', 32)
    ensure(
      this.local(user) && timingSafeEqual(pass, Buffer.from(user.digest, 'hex')),
      '無效的工作人員憑證',
      401,
    )
    return this.token(name)
  }
  session(token: string): Staff {
    const s = this.one<Staff & { github_id: number | null }>(
      'SELECT s.name,s.role,s.active,s.github_id FROM staff s JOIN sessions t ON s.name=t.name WHERE s.active=1 AND t.digest=? AND t.expires>?',
      sha(token),
      this.clock(),
    )
    ensure(s, '請重新登入', 401)
    if (s.github_id === null) ensure(this.localRoles.includes(s.role), '請改用 GitHub 登入', 401)
    else
      ensure(
        this.githubStaleMs !== undefined &&
          Number(this.get('github-synced') ?? 0) + this.githubStaleMs > this.clock(),
        '暫時無法確認 GitHub 團隊，請稍後重新登入',
        401,
      )
    return { name: s.name, role: s.role, active: true }
  }
  invite() {
    const v = secret()
    this.run('INSERT INTO invites VALUES (?)', sha(v))
    return v
  }
  challenge(purpose: string, nonce: string = randomID(), ttl = 90000) {
    const expires = this.clock() + ttl
    this.run('DELETE FROM challenges WHERE expires<=?', this.clock())
    this.run('INSERT INTO challenges VALUES(?,?,?)', nonce, purpose, expires)
    return { expires, nonce }
  }
  consume(nonce: string, purpose: string) {
    const c = this.one<{ expires: number }>(
      'DELETE FROM challenges WHERE nonce=? AND purpose=? RETURNING expires',
      nonce,
      purpose,
    )
    ensure(c && c.expires > this.clock(), '挑戰碼已失效', 401)
    return c.expires
  }
  getPaper(id: string) {
    const r = this.one<{ author_key: string; doc: string }>(
      'SELECT author_key,doc FROM papers WHERE id=?',
      id,
    )
    return r ? { key: r.author_key, row: JSON.parse(r.doc) as Row } : undefined
  }
  papers() {
    return this.all<{ doc: string }>('SELECT doc FROM papers').map((o) => JSON.parse(o.doc) as Row)
  }
  // Published papers retain their normalized first-edition key, even after
  // correction or retraction. Compare the entire key under the writer lock.
  royaltyTitleTaken(id: string, title: string) {
    return !!this.one(
      "SELECT 1 FROM papers WHERE id<>? AND json_extract(doc, '$.royaltyTitle')=? LIMIT 1",
      id,
      title,
    )
  }
  save(row: Row) {
    this.run('UPDATE papers SET doc=? WHERE id=?', JSON.stringify(row), row.id)
  }
  record(actor: string, id: string, action: string, state = '') {
    this.run(
      'INSERT INTO audit(at,actor,id,action,state) VALUES(?,?,?,?,?)',
      this.clock(),
      actor,
      id,
      action,
      state,
    )
  }
  enqueue(k: string, id: string, dest: string, message: string, due = this.clock()) {
    this.run(
      'INSERT OR IGNORE INTO outbox(k,id,dest,message,due) VALUES(?,?,?,?,?)',
      k,
      id,
      dest,
      message,
      due,
    )
  }
  terms(pending = false) {
    const items = this.all<{ value: string; version: number; approved: number }>(
      'SELECT * FROM terms ORDER BY version DESC',
    )
    const seen = new Set<string>(),
      result: Term[] = []
    for (const item of items) {
      const t = JSON.parse(item.value) as Term
      const k = t.language + ':' + t.from
      if (seen.has(k) || (!item.approved && !pending)) continue
      if (item.approved) seen.add(k)
      if ((t as Term & { deleted?: boolean }).deleted) continue
      result.push({ ...t, version: item.version, approved: !!item.approved })
    }
    return result
  }
  close() {
    this.db.close()
  }
}
