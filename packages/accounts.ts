import { randomInt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { sha } from './proofs.ts'
import { ensure, hidden, hour, secret, type Store } from './store.ts'
import { randomID, id, type Row } from './shared.ts'
import { savedDraft } from './draft.ts'

const emailSchema = z.email().max(254).toLowerCase()
const minutes = 60_000
const local = () => !process.env.TEM_MAIL_URL
const address = (input: unknown) => {
  const email = emailSchema.parse(input)
  ensure(!local() || email.endsWith('.test'), '本機信箱請使用 example.test 網域', 422)
  return email
}

async function sendMail(to: string, subject: string, text: string, key: string) {
  const { TEM_MAIL_URL: url, TEM_MAIL_FROM: from, TEM_MAIL_TOKEN: token } = process.env
  ensure(url && from && token && new URL(url).protocol === 'https:', '郵件服務尚未設定', 503)
  try {
    const result = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
        'Idempotency-Key': key,
      },
      body: JSON.stringify({ from, to: [to], subject, text }),
    })
    await result.body?.cancel()
    ensure(result.ok, '郵件服務未接收', 503)
  } catch {
    ensure(false, '郵件服務暫時無法使用', 503)
  }
}
export async function requestLogin(db: Store, input: unknown) {
  const email = address(input)
  db.limit('code/total', 100, 60)
  db.limit('code/' + sha(email), 4, 600)
  const code = String(randomInt(10000000, 100000000))
  const digest = db.protectOperation('login/' + email + '/' + code)
  db.run(
    'INSERT OR REPLACE INTO login_codes(email,digest,expires,preview) VALUES(?,?,?,?)',
    email,
    digest,
    db.clock() + 10 * minutes,
    local() ? code : null,
  )
  if (!local()) {
    try {
      await sendMail(
        email,
        'TEMSys 登入驗證碼',
        '驗證碼為 ' + code + '，十分鐘內有效。若您未要求登入，請忽略這封信。',
        randomID(),
      )
    } catch (e) {
      db.run('DELETE FROM login_codes WHERE email=? AND digest=?', email, digest)
      throw e
    }
  }
  return { ok: true, local: local() }
}
export function loginAuthor(db: Store, input: unknown) {
  const form = z.strictObject({ email: emailSchema, code: z.string().regex(/^\d{8}$/) }).parse(input)
  const email = address(form.email)
  db.limit('verify/' + sha(email), 15, 600)
  // Commit failed attempts too. Only one transaction may consume the code.
  const token = db.tx(() => {
    const row = db.one<{ digest: string }>(
      'UPDATE login_codes SET attempts=attempts+1 WHERE email=? AND expires>? AND attempts<5 RETURNING digest',
      email,
      db.clock(),
    )
    if (
      !row ||
      !timingSafeEqual(
        Buffer.from(row.digest),
        Buffer.from(db.protectOperation('login/' + email + '/' + form.code)),
      )
    )
      return
    db.run('DELETE FROM login_codes WHERE email=?', email)
    db.run('INSERT OR IGNORE INTO authors VALUES(?,?)', randomID(), email)
    const value = secret()
    db.run(
      'INSERT INTO author_sessions SELECT ?,id,? FROM authors WHERE email=?',
      sha(value),
      db.clock() + 24 * hour,
      email,
    )
    return value
  })
  ensure(token, '驗證碼無效或過期', 401)
  return { token }
}
export function authorSession(db: Store, token: string) {
  const record = db.one<{ owner: string; email: string }>(
    'SELECT owner,email FROM author_sessions JOIN authors ON id=owner WHERE digest=? AND expires>?',
    sha(token),
    db.clock(),
  )
  ensure(record, '請重新登入', 401)
  return record
}
export function owns(db: Store, owner: string, paper: string) {
  return !!db.one('SELECT 1 FROM author_papers WHERE owner=? AND id=?', owner, paper)
}
export function library(db: Store, token: string) {
  const { owner, email } = authorSession(db, token)
  const rows = db.all(
    `SELECT id,json_extract(doc,'$.revision.title') title,json_extract(doc,'$.status') status,
      json_extract(doc,'$.updated') updated,json_extract(doc,'$.inbox[0].message') latest
    FROM papers JOIN author_papers USING(id) WHERE owner=? ORDER BY updated DESC`,
    owner,
  )
  const drafts = db.all(
    "SELECT id,base,updated,json_extract(content,'$.title') title FROM drafts WHERE owner=? AND content IS NOT NULL ORDER BY updated DESC",
    owner,
  )
  return { email, rows, drafts }
}

export function openDraft(db: Store, token: string, raw: unknown) {
  const { owner } = authorSession(db, token)
  const paper = id.parse(raw)
  const found = db.getPaper(paper)
  if (found) ensure(owns(db, owner, paper) && !found.row.locked, hidden, 404)
  const entries = db.all<{ base: number; content: string | null; version: number }>(
    'SELECT base,content,version FROM drafts WHERE owner=? AND id=?',
    owner,
    paper,
  )
  return {
    drafts: entries.map(({ base, content, version }) => ({
      base,
      version,
      draft: content ? JSON.parse(content) : null,
    })),
  }
}
export function draftVersion(db: Store, owner: string, paper: string, base: number) {
  return (
    db.one<{ version: number }>(
      'SELECT version FROM drafts WHERE owner=? AND id=? AND base=?',
      owner,
      paper,
      base,
    )?.version ?? 0
  )
}
export const changedDraft = '另一個分頁已更新草稿，請先匯出本頁內容再重新整理'
export function saveDraft(db: Store, token: string, input: unknown) {
  const {
    id: paper,
    base,
    version,
    draft,
  } = z
    .strictObject({
      id,
      base: z.int().nonnegative(),
      version: z.int().nonnegative(),
      draft: savedDraft.nullable(),
    })
    .parse(input)
  return db.tx(() => {
    const { owner } = authorSession(db, token)
    const found = db.getPaper(paper)
    if (base) {
      ensure(found && owns(db, owner, paper) && !found.row.locked, hidden, 404)
      ensure(
        !draft || (found.row.status === 'ChangesRequested' && found.row.revision.seq === base),
        '稿件已更新，請核對修訂版本',
        409,
      )
    } else ensure(!found, '已送出或識別碼已使用，請回稿件清單確認', 409)
    const content = draft ? JSON.stringify(draft) : null
    const current = db.one<{ version: number; content: string | null }>(
      'SELECT version,content FROM drafts WHERE owner=? AND id=? AND base=?',
      owner,
      paper,
      base,
    )
    if (current && current.version === version + 1 && current.content === content)
      return { version: current.version }
    ensure((current?.version ?? 0) === version, changedDraft, 409)
    db.run(
      'INSERT OR REPLACE INTO drafts VALUES(?,?,?,?,?,?)',
      owner,
      paper,
      base,
      version + 1,
      content,
      db.clock(),
    )
    return { version: version + 1 }
  })
}

export function queueMail(db: Store, r: Row, subject: string, expected: string | null = r.status) {
  if (r.workflow !== 'email') return
  db.run(
    `UPDATE mail SET state='cancelled' WHERE paper=? AND expected IS NOT NULL
    AND (expected<>? OR subject=? OR (expected='Scheduled' AND ?='已排入出版')) AND state IN ('pending','failed','uncertain')`,
    r.id,
    r.status,
    subject,
    subject,
  )
  db.run(
    "INSERT INTO mail(id,paper,subject,expected,created,due,state) VALUES(?,?,?,?,?,?,'pending')",
    randomID(),
    r.id,
    subject,
    expected,
    db.clock(),
    db.clock(),
  )
}
export function publicURL(article: string) {
  const origin = process.env.TEM_READER_ORIGIN ?? 'http://127.0.0.1:' + (Number(process.env.PORT ?? 4173) + 2)
  return origin + '/read/' + article + '/'
}
function mailBody(r: Row) {
  let text =
    '請登入 TEMSys 查看稿件進度。' +
    (process.env.TEM_AUTHOR_ORIGIN ?? 'http://127.0.0.1:' + (process.env.PORT ?? 4173)) +
    '/'
  if (r.status === 'Scheduled')
    text +=
      '\n預定出刊時間 ' +
      new Date(r.scheduled).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }) +
      '（台北）'
  if (r.status === 'Published')
    text += '\n原文 ' + publicURL(r.article) + '\n可自行匯入 Medium，請核對 canonical 指向原文。'
  return text
}
type Message = {
  id: string
  paper: string
  subject: string
  expected: string | null
  email: string
  tries: number
}
export async function deliverMail(db: Store, limit = 20) {
  ensure(db.get('restored') !== 'hold')
  for (let i = 0; i < limit; i++) {
    const job = db.tx(() => {
      const item = db.one<Message>(
        `SELECT mail.*,authors.email FROM mail JOIN author_papers p ON p.id=mail.paper JOIN authors ON authors.id=p.owner
        WHERE state IN ('pending','sending') AND due<=? ORDER BY due,mail.rowid LIMIT 1`,
        db.clock(),
      )
      if (!item) return
      const row = db.getPaper(item.paper)?.row
      const outdatedReminder =
        item.subject === '尚有必要意見待回覆' && !row?.threads.some((t) => t.required && t.state === 'open')
      if (!row || outdatedReminder || (item.expected && item.expected !== row.status)) {
        db.run("UPDATE mail SET state='cancelled' WHERE id=?", item.id)
        return null
      }
      db.run("UPDATE mail SET state='sending',due=?,tries=tries+1 WHERE id=?", db.clock() + minutes, item.id)
      return { ...item, body: mailBody(row) }
    })
    if (job === undefined) return
    if (!job) continue
    try {
      if (local()) ensure(job.email.endsWith('.test'))
      else await sendMail(job.email, 'TEMSys · ' + job.subject, job.body, job.id)
      db.run(
        "UPDATE mail SET state=? WHERE id=? AND state='sending' AND tries=?",
        local() ? 'preview' : 'sent',
        job.id,
        job.tries + 1,
      )
    } catch {
      db.run(
        "UPDATE mail SET state=?,due=? WHERE id=? AND state='sending' AND tries=?",
        job.tries >= 4 ? 'failed' : 'pending',
        db.clock() + minutes * 2 ** job.tries,
        job.id,
        job.tries + 1,
      )
    }
  }
}
export function mailbox(db: Store, input: unknown) {
  const email = address(input)
  ensure(local() && email.endsWith('.test'), '限本機測試信箱')
  const code = db.one<{ preview: string }>(
    'SELECT preview FROM login_codes WHERE email=? AND expires>? AND attempts<5',
    email,
    db.clock(),
  )?.preview
  const messages = db.all(
    "SELECT subject,created FROM mail JOIN author_papers p ON p.id=mail.paper JOIN authors ON authors.id=p.owner WHERE email=? AND state='preview' ORDER BY mail.rowid DESC LIMIT 20",
    email,
  )
  return { code, messages }
}
