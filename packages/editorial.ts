import { z } from 'zod'
import { authorSession, owns, draftVersion, changedDraft, queueMail, publicURL } from './accounts.ts'
import { paymentSummary, confirmRecipient, observe } from './payouts.ts'
import { PNG } from 'pngjs'
import { Store, ensure, conflict, hidden, hour } from './store.ts'
import { pack, valid, sha, checkRelease } from './proofs.ts'
import { spend, creditSchema } from './issuer.ts'
import { renderedText } from './passages.ts'
import { adaptation, mediaSources, storyboard } from './media.ts'
import { clipLimit } from './clips.ts'
import { render } from './render.ts'
import { simulate, simulationSchema } from './royalty.ts'
import { advanceRecipient, fixtureAddress, recipientHead } from './recipients.ts'
import {
  actionSchema,
  authorization,
  canonical,
  draftSchema,
  eligibility,
  id,
  keySchema,
  locate,
  media,
  policy,
  randomID,
  roles,
  signatureSchema,
  staffPassword,
  statuses,
  text,
  termSchema,
  replySchema,
  type Action,
  type Row,
  type Staff,
  type Revision,
  type Draft,
  type Status,
} from './shared.ts'

type Writer = { key: string; owner?: string }
type Actor = Writer | Staff
const actorName = (a: Actor) => ('key' in a ? 'author' : a.name)
const author = (a: Actor): a is Writer => 'key' in a
export const access = (s: Staff | undefined, r: Row) =>
  !!s?.active &&
  ((s.role === 'editor' && r.editor === s.name) || (s.role === 'reviewer' && r.reviewers.includes(s.name)))
export function invited(r: Row, s: Staff) {
  return (
    s.active &&
    s.role === 'reviewer' &&
    r.workflow === 'email' &&
    !r.locked &&
    !!r.nominees?.includes(s.name) &&
    ['Submitted', 'InReview', 'Revised', 'Delayed', 'ChangesRequested'].includes(r.status)
  )
}
const finished = (status: Status) => ['Rejected', 'Withdrawn', 'Retracted'].includes(status)
const anchorSchema = z.strictObject({
  exact: text(600),
  prefix: z.string().max(120),
  suffix: z.string().max(120),
  start: z.int().nonnegative(),
  end: z.int().positive(),
})
const common = (r: Row) => ({
  id: r.id,
  status: r.status,
  version: r.version,
  locked: r.locked,
  editor: r.editor,
  title: r.revision.title,
  seq: r.revision.seq,
  updated: r.updated,
})
export function overview(db: Store, s: Staff) {
  const admin = s.role === 'admin'
  const papers = db.papers()
  const rows = papers.filter((r) => admin || access(s, r))
  return {
    staff: s,
    invitations:
      s.role !== 'reviewer'
        ? []
        : papers
            .filter((r) => invited(r, s))
            .map((r) => ({ id: r.id, version: r.version, seq: r.revision.seq })),
    people: db.staff().map((s) => (admin ? s : { name: s.name, role: s.role, active: s.active })),
    terms: db.terms(s.role === 'editor'),
    rows: rows
      .map((r) => (admin ? { ...common(r), title: '稿件 ' + r.id.slice(0, 8) } : common(r)))
      .sort((a, b) => b.updated - a.updated),
    audit: admin ? db.all('SELECT * FROM audit ORDER BY seq DESC LIMIT 80') : [],
    reports: admin ? db.all("SELECT k,state,tries FROM outbox WHERE state IN ('failed','uncertain')") : [],
    notifications: db
      .all<{ id: string; message: string; due: number }>(
        `SELECT id,message,due FROM outbox WHERE dest=? AND state='done'
          AND (k NOT LIKE 'rating/%' OR EXISTS(SELECT 1 FROM payouts WHERE paper=outbox.id AND state='rating'))
          ORDER BY due DESC LIMIT 80`,
        s.name,
      )
      .filter((n) => rows.some((r) => r.id === n.id && access(s, r))),
  }
}
function view(db: Store, r: Row, a: Actor) {
  // Only the submitting author needs the receipt. Never expose the rollback
  // snapshot, which also contains IDs of internal discussions.
  const { correctionThreads, submissionOp, recipientHead, ...visible } = r
  if (r.workflow === 'email') {
    if (r.status === 'Published') {
      visible.publicURL = publicURL(r.article)
      visible.payment = paymentSummary(db, r.id, author(a))
    }
    if (!author(a) && a.role === 'editor')
      visible.deliveryFailed = !!db.one(
        "SELECT 1 FROM mail WHERE paper=? AND state IN ('failed','uncertain')",
        r.id,
      )
    if (author(a)) delete visible.nominees
  }
  if (!author(a)) {
    if (
      a.role === 'editor' &&
      r.status === 'Published' &&
      !r.locked &&
      r.adaptations.some(
        (j) =>
          j.clips &&
          j.state === 'pending' &&
          j.root === r.revision.root &&
          r.consent?.root === j.root &&
          r.consent.permissions.includes(j.kind),
      )
    )
      return { ...visible, mediaSources: mediaSources(r.revision) }
    return visible
  }
  return {
    ...visible,
    submissionOp,
    recipientHead,
    editor: '',
    reviewers: [],
    votes: [],
    threads: r.threads
      .filter((t) => !t.internal)
      .map((t) => ({
        ...t,
        messages: t.messages.map((m) => ({ ...m, who: m.who === 'author' ? 'author' : 'review' })),
      })),
    adaptations: [],
  }
}
function validatePNG(data: string) {
  const raw = Buffer.from(data, 'base64')
  ensure(
    data === raw.toString('base64') && raw.length > 32 && raw.readUInt32BE(16) * raw.readUInt32BE(20) <= 8e6,
    '圖片尺寸或格式無效',
    422,
  )
  let pos = 8
  while (pos + 12 <= raw.length) {
    const type = raw.toString('ascii', pos + 4, pos + 8)
    ensure(
      ['IHDR', 'IDAT', 'IEND', 'sRGB', 'gAMA', 'pHYs', 'cHRM', 'PLTE', 'tRNS'].includes(type),
      '請先清除圖檔中繼資料',
      422,
    )
    pos += raw.readUInt32BE(pos) + 12
    if (type === 'IEND') break
  }
  ensure(pos === raw.length, '無效的 PNG', 422)
  try {
    PNG.sync.read(raw, { checkCRC: true })
  } catch {
    ensure(false, '無效的 PNG', 422)
  }
}
export function revision(
  d: Draft,
  seq: number,
  article: string,
  now: number,
  previous: string | null,
  number: number,
): Revision {
  d = { ...d, markdown: draftSchema.shape.markdown.parse(d.markdown) }
  const output = render(d)
  ensure(!output.missing, '圖片或替代文字缺漏', 422)
  ensure(!output.unused, '請移除未引用的附件', 422)
  for (const asset of d.assets) validatePNG(asset.data)
  return { ...d, seq, number, previous, root: pack(article, d, number, previous).root, created: now }
}
function relocateThreads(r: Row) {
  const body = renderedText(render(r.revision).html)
  for (const t of r.threads) {
    if (!t.anchor) continue
    t.currentAnchor = t.seq === r.revision.seq ? t.anchor : locate(body, t.anchor)
    t.needsAnchor = !t.currentAnchor
  }
}
function restorePublishedConsent(r: Row) {
  const { consent, revocations = [] } = r.releases.at(-1)!
  r.consent = structuredClone(consent)
  if (r.consent)
    r.consent.permissions = r.consent.permissions.filter((kind) => !revocations.some((e) => e.kind === kind))
}
function cancelCorrection(r: Row) {
  const release = r.releases.at(-1)!
  const all = [...r.history, r.revision]
  const index = all.findIndex((x) => x.seq === release.seq)
  ensure(index >= 0, conflict, 409)
  r.history = all.slice(0, index)
  r.revision = all[index]
  relocateThreads(r)
  r.discarded = [...(r.discarded ?? []), ...all.slice(index + 1)]
  for (const t of r.threads) {
    if (r.correctionThreads) t.state = r.correctionThreads[t.id] ?? 'resolved'
    // Older in-flight corrections have no snapshot. All required threads
    // were closed at publication. Preserve ambiguous optional discussions.
    else if (t.required || t.seq > release.seq) t.state = 'resolved'
    delete t.unansweredSince
  }
  delete r.correctionThreads
  r.correction = release.summary
  restorePublishedConsent(r)
  r.scheduled = 0
  r.votes = []
  r.status = 'Published'
}
const cancelledApproval = '審稿權限異動，已取消核准與出刊安排，請重新審查'
function replaceReviewers(db: Store, r: Row, next: string[]) {
  const removed = r.reviewers.filter((name) => !next.includes(name))
  r.reviewers = [...new Set(next)]
  r.votes = r.votes.filter((name) => next.includes(name))
  for (const name of removed)
    db.run(
      "UPDATE outbox SET state='cancelled' WHERE id=? AND dest=? AND state IN ('pending','running','failed')",
      r.id,
      name,
    )
  if (
    !removed.length ||
    !['Scheduled', 'Accepted'].includes(r.status) ||
    (r.workflow === 'email' && r.votes.length >= 2)
  )
    return false
  r.status = 'InReview'
  delete r.consent
  r.scheduled = 0
  return true
}
function create(db: Store, a: Writer, b: Action) {
  const { invite, draft } = a.owner
    ? { ...z.strictObject({ draft: draftSchema }).parse(b.data), invite: undefined }
    : z.strictObject({ invite: creditSchema, draft: draftSchema }).parse(b.data)
  const editor = db.staff().find((s) => s.active && s.role === 'editor')
  ensure(editor, '尚無值班編輯', 409)
  ensure(
    b.version === 0 &&
      !db.get('publication-key/' + sha(a.key)) &&
      !db.one('SELECT 1 FROM papers WHERE author_key=?', a.key) &&
      !db.one('SELECT 1 FROM old_keys WHERE digest=?', sha(a.key)),
    '請建立新的逐稿金鑰',
    409,
  )
  if (invite) spend(db, invite)
  const article = randomID(),
    now = db.clock()
  const r: Row = {
    id: b.id,
    submissionOp: b.op,
    ...(a.owner ? { workflow: 'email' as const, nominees: [] } : {}),
    article,
    status: 'Submitted',
    version: 1,
    editor: editor.name,
    reviewers: [],
    created: now,
    updated: now,
    responded: false,
    followUp: now + 72 * hour,
    locked: false,
    revision: revision(draft, 1, article, now, null, 1),
    history: [],
    threads: [],
    votes: [],
    inbox: [],
    scheduled: 0,
    releases: [],
    reason: '',
    correction: '',
    adaptations: [],
  }
  db.run('INSERT INTO papers VALUES(?,?,?)', r.id, a.key, JSON.stringify(r))
  if (a.owner) db.run('INSERT INTO author_papers VALUES(?,?)', r.id, a.owner)
  return r
}

// In Taipei (UTC+8, no DST) noon is 04:00 UTC. The write transaction
// serializes simultaneous consents and editor changes to reserved dates.
function nextSlot(db: Store, now: number) {
  const day = 24 * hour
  const occupied = new Set(
    db
      .papers()
      .filter((p) => p.status === 'Scheduled' || p.status === 'Publishing')
      .map((p) => Math.floor((p.scheduled + 8 * hour) / day)),
  )
  let date = Math.floor((now + 8 * hour) / day)
  if (date * day + 4 * hour <= now) date++
  while (occupied.has(date)) date++
  return date * day + 4 * hour
}

const reviewActions = new Set([
  'assign',
  'comment',
  'reply',
  'resolve',
  'reopen',
  'return',
  'revise',
  'vote',
  'correct',
])
export const reviewPrefix = (r: Row) => 'review/' + r.revision.seq + '/' + r.id + '/'
export function notify(db: Store, r: Row, msg: string, internal = false, action = '') {
  const now = db.clock()
  if (!internal) {
    r.inbox.unshift({ at: now, message: msg })
    if (r.workflow === 'email') {
      const subject = msg.split(' · ')[0]
      if (!['payout', 'claimLocal'].includes(action))
        queueMail(db, r, subject, action === 'submit' ? null : r.status)
    }
  }
  // An accepted operation is executed only once. Private events may share the
  // public version and message, but each still needs its own delivery.
  const event = internal ? randomID() : sha(msg)
  const decision = ['accept', 'consent', 'schedule', 'publish', 'retract'].includes(action)
  const prefix = reviewActions.has(action)
    ? reviewPrefix(r)
    : decision
      ? 'decision/' + r.status + '/' + r.id + '/'
      : r.id + '/'
  // Supersede the previous decision at the transition, including a second
  // consent or a new schedule in the same state. Other edits leave it active.
  if (decision)
    db.run(
      `UPDATE outbox SET state='cancelled' WHERE id=? AND state IN ('pending','running','failed')
       AND (k LIKE 'decision/%' OR (k LIKE ? AND message='已排入出版'))`,
      r.id,
      r.id + '/%',
    )
  if (action === 'revise')
    db.run(
      `UPDATE outbox SET state='cancelled' WHERE id=? AND state IN ('pending','running','failed')
       AND (k LIKE 'review/%' OR (k LIKE ? AND message='已送回新版'))`,
      r.id,
      r.id + '/%',
    )
  for (const dest of [r.editor, ...r.reviewers]) {
    db.enqueue(prefix + [r.version, dest, event].join('/'), r.id, dest, msg)
  }
}

const envelope = z.strictObject({
  key: keySchema,
  nonce: id,
  signature: signatureSchema.shape.signature,
  request: actionSchema,
})
export function writerAction(db: Store, input: unknown) {
  const { request, key, signature, nonce } = envelope.parse(input)
  const expires = db.consume(nonce, 'author')
  ensure(valid(key, authorization(key, nonce, expires, request), signature), '逐稿證明無效', 401)
  return db.tx(() => execute(db, { key }, request))
}
export function accountAction(db: Store, token: string, input: unknown) {
  const { request, draftVersion: version } = z
    .strictObject({ request: actionSchema, draftVersion: z.int().nonnegative().optional() })
    .parse(input)
  return db.tx(() => {
    const { owner } = authorSession(db, token)
    const { id: paper, action } = request
    const found = db.getPaper(paper)
    ensure(found ? owns(db, owner, paper) : action === 'submit', hidden, 404)
    ensure(!['rotate', 'recipient', 'simulation'].includes(action))
    const base =
      action === 'submit' ? 0 : action === 'revise' ? z.int().positive().parse(request.data.seq) : null
    const key = found?.key ?? 'account/' + randomID()
    if (
      base !== null &&
      !db.one('SELECT 1 FROM operations WHERE scope=? AND op=?', 'writer/' + key + '/' + paper, request.op)
    ) {
      ensure(version === draftVersion(db, owner, paper, base), changedDraft, 409)
    }
    const result = execute(db, { owner, key }, request)
    if (base !== null && !('duplicate' in result))
      db.run('DELETE FROM drafts WHERE owner=? AND id=? AND base=?', owner, paper, base)
    return action === 'read' ? result : { ...result, op: request.op }
  })
}
// The caller resolves staff from the private chat binding inside this transaction.
export function botCommand(db: Store, uid: string, key: string) {
  return db.tx(() => {
    const entry = db.one<{ name: string; command: string }>(
      `SELECT name,command FROM bot_buttons JOIN telegram USING(uid)
      WHERE uid=? AND k=? AND expires>?`,
      uid,
      key,
      db.clock(),
    )
    ensure(entry, '操作已過期', 409)
    const user = db.user(entry.name)
    ensure(user)
    const request = actionSchema.parse(JSON.parse(entry.command))
    ensure(['nominate', 'join', 'decline', 'vote'].includes(request.action))
    const result = execute(db, user, request)
    db.run('DELETE FROM bot_buttons WHERE k=?', key)
    return result
  })
}
export function staffAction(db: Store, token: string, input: unknown) {
  return db.tx(() => {
    const staff = db.session(token)
    const request = actionSchema.parse(input)
    const result = execute(db, staff, request)
    if (request.action === 'read') return result
    // Bind all staff receipts, including global operations and single-use
    // results, to the command that actually committed.
    return { ...result, ok: true, id: request.id, op: request.op }
  })
}
function execute(db: Store, a: Actor, b: Action): object {
  const { action, data } = b
  const found = db.getPaper(b.id)
  const scope = (author(a) ? 'writer/' + a.key : 'staff/' + a.name) + '/' + b.id
  const staff = !author(a) ? a : undefined
  const admin = staff?.role === 'admin'
  const global = ['staff', 'retry', 'termApproval', 'termRevert', 'invite'].includes(action)
  if (global) ensure(action === 'staff' ? admin : staff)
  else if (found) {
    ensure(
      author(a)
        ? found.key === a.key && !found.row.locked
        : access(a, found.row) ||
            (['join', 'decline'].includes(action) && invited(found.row, a)) ||
            (admin && ['lock', 'transfer'].includes(action)),
      hidden,
      404,
    )
  } else ensure(author(a) && action === 'submit', hidden, 404)
  if (action === 'read') return view(db, found!.row, a)
  const previous = db.one<{ digest: string }>(
    'SELECT digest FROM operations WHERE scope=? AND op=?',
    scope,
    b.op,
  )
  const requestHash = sha(canonical(b))
  const digest =
    (action === 'staff' && data.password !== undefined) || previous?.digest.startsWith('hmac:')
      ? db.protectOperation(requestHash)
      : requestHash
  if (previous) {
    ensure(previous.digest === digest, '重複操作的內容已變更', 409)
    return { ok: true, duplicate: true, id: b.id }
  }
  db.run('INSERT INTO operations VALUES (?,?,?)', scope, b.op, digest)
  if (global) {
    if (action === 'termApproval' || action === 'termRevert') {
      ensure(staff?.role === 'editor')
      const version = z.int().positive().parse(data.version)
      const t = db.one<{ value: string; approved: number }>('SELECT * FROM terms WHERE version=?', version)
      ensure(t, '詞條不存在', 404)
      if (action === 'termApproval') {
        ensure(!t.approved, '詞條已處理', 409)
        const v = termSchema.parse(JSON.parse(t.value))
        // A rollback tombstone also supersedes pending proposals.
        ensure(
          !db.one(
            "SELECT 1 FROM terms WHERE approved AND version>? AND json_extract(value,'$.from')=? AND json_extract(value,'$.language')=?",
            version,
            v.from,
            v.language,
          ),
          conflict,
          409,
        )
        db.run('UPDATE terms SET approved=1 WHERE version=?', version)
      } else {
        ensure(t.approved)
        const v = termSchema.parse(JSON.parse(t.value))
        const old = db.terms().find((o) => o.from === v.from && o.language === v.language)
        ensure(old?.version === version, conflict, 409)
        const prior = db.one<{ value: string }>(
          `SELECT value FROM terms WHERE approved AND version<? AND json_extract(value,'$.from')=? AND json_extract(value,'$.language')=? ORDER BY version DESC LIMIT 1`,
          version,
          v.from,
          v.language,
        )
        db.run(
          'INSERT INTO terms(value,approved) VALUES(?,1)',
          prior?.value ?? JSON.stringify({ ...v, deleted: true }),
        )
      }
      db.enqueue('dictionary/' + b.op, '', 'site', '更新詞典')
    } else {
      ensure(admin)
      if (action === 'staff') {
        const { name, role, active, password, accountVersion } = z
          .strictObject({
            name: text(32),
            role: z.enum(roles),
            active: z.boolean(),
            password: staffPassword.optional(),
            accountVersion: z.int().nonnegative().default(0),
          })
          .parse(data)
        ensure(name !== staff!.name && name !== 'author' && name !== 'system')
        const existing = db.staff().find((user) => user.name === name)
        // Compare the version captured when the administrator selected this
        // account, under the same BEGIN IMMEDIATE as the credential or role write.
        ensure(
          (existing?.accountVersion ?? 0) === accountVersion,
          '帳號已變更，請更新清單並重新選取帳號',
          409,
        )
        if (!active || role !== 'editor')
          ensure(!db.papers().some((r) => r.editor === name && !finished(r.status)), '請先移交責任稿件', 409)
        ensure(
          !db.papers().some((r) => r.status === 'Publishing' && r.reviewers.includes(name)),
          '請等該稿完成出版',
          409,
        )
        if (password) db.manage(name, role, password, active)
        else {
          ensure(existing, '新增帳號需要密碼', 422)
          db.run(
            'UPDATE staff SET active=?,role=?,accountVersion=accountVersion+1 WHERE name=?',
            +active,
            role,
            name,
          )
          db.run('DELETE FROM sessions WHERE name=?', name)
        }
        if (!active || existing?.role !== role) db.run('DELETE FROM telegram WHERE name=?', name)
        if (!active || role !== 'reviewer') {
          for (const r of db.papers().filter((r) => r.nominees?.includes(name))) {
            r.nominees = r.nominees?.filter((n) => n !== name)
            r.version++
            db.save(r)
          }
          for (const r of db.papers().filter((r) => r.reviewers.includes(name))) {
            const cancelled = replaceReviewers(
              db,
              r,
              r.reviewers.filter((n) => n !== name),
            )
            r.version++
            r.updated = db.clock()
            if (cancelled) {
              db.record(staff!.name, r.id, 'reviewerRevoked', r.status)
              notify(db, r, cancelledApproval)
            }
            db.save(r)
          }
        }
        db.record(staff!.name, name, 'account', active ? role : 'disabled')
      }
      if (action === 'invite') {
        db.record(staff!.name, '', 'invite')
        return { invite: db.invite() }
      }
      if (action === 'retry') {
        ensure(
          db.run(
            "UPDATE outbox SET state='pending',tries=0,due=? WHERE k=? AND state='failed'",
            db.clock(),
            text(250).parse(data.job),
          ).changes,
        )
      }
    }
    db.record(actorName(a), '', action)
    return { ok: true }
  }
  if (action === 'submit') {
    ensure(author(a) && !found, '稿件已存在', 409)
    const row = create(db, a, b)
    notify(db, row, '投稿已收件', false, 'submit')
    db.save(row)
    db.record('author', row.id, 'submit', row.status)
    return { ok: true, id: row.id, seq: 1, at: row.created }
  }
  const r = found!.row,
    now = db.clock()
  ensure(r.version === b.version, conflict, 409)
  const editor = staff?.role === 'editor'
  const reviewer = staff?.role === 'reviewer'
  const email = r.workflow === 'email'
  const state = (...allowed: Status[]) => ensure(allowed.includes(r.status), conflict, 409)
  let msg = '',
    internal = false
  ensure(r.status !== 'Publishing', '出版作業進行中', 409)
  switch (action) {
    case 'lock':
      ensure(admin && typeof data.locked === 'boolean')
      r.locked = data.locked
      if (r.locked && r.status === 'Scheduled') {
        r.scheduled = 0
        r.status = 'Accepted'
      }
      msg = r.locked ? '暫停稿件權限' : '恢復稿件權限'
      break
    case 'transfer':
      ensure(admin)
      ensure(typeof data.to === 'string' && db.user(data.to)?.role === 'editor')
      r.editor = data.to
      msg = '已更換責任編輯'
      break
    case 'rotate': {
      ensure(author(a))
      const { key, signature } = signatureSchema.parse(data)
      ensure(key !== a.key && valid(key, 'tem-rotate-v1/' + r.id + '/' + r.version + '/' + a.key, signature))
      ensure(
        !db.get('publication-key/' + sha(key)) &&
          !db.one('SELECT 1 FROM papers WHERE author_key=?', key) &&
          !db.one('SELECT 1 FROM old_keys WHERE digest=?', sha(key)),
        '不可重用金鑰',
        409,
      )
      db.run('INSERT INTO old_keys VALUES(?)', sha(a.key))
      db.run('UPDATE papers SET author_key=? WHERE id=?', key, r.id)
      msg = '已輪替稿件金鑰'
      break
    }
    case 'nominate': {
      ensure(email && editor && !r.locked)
      state('Submitted', 'InReview', 'Revised', 'Delayed', 'ChangesRequested')
      const names = z.array(text(32)).min(1).max(10).parse(data.reviewers)
      ensure(
        names.every((name) => db.user(name)?.role === 'reviewer' && !r.reviewers.includes(name)),
        '請選擇尚未指派的審稿人',
        422,
      )
      r.nominees = [...new Set([...(r.nominees ?? []), ...names])]
      ensure(r.nominees.length + r.reviewers.length <= 10, '最多十位審稿人', 422)
      msg = '已提名審稿人'
      internal = true
      break
    }
    case 'join':
    case 'decline': {
      ensure(staff && invited(r, staff))
      r.nominees = r.nominees!.filter((name) => name !== staff.name)
      if (action === 'join') {
        replaceReviewers(db, r, [...r.reviewers, staff.name])
        if (r.status !== 'ChangesRequested') r.status = 'InReview'
        r.responded = true
        msg = '已安排審稿'
      } else {
        internal = true
        msg = '審稿人婉拒提名'
      }
      break
    }
    case 'assign': {
      ensure(editor)
      state('Submitted', 'InReview', 'Revised', 'Delayed', 'ChangesRequested')
      const list = z.array(text(32)).min(1).max(10).parse(data.reviewers)
      ensure(
        list.every((n) => n !== r.editor && db.user(n)?.role === 'reviewer'),
        '請選擇有效的獨立審稿人',
        422,
      )
      replaceReviewers(db, r, list)
      if (email) r.nominees = []
      if (r.status !== 'ChangesRequested') r.status = 'InReview'
      r.responded = true
      msg = '已安排審稿'
      break
    }
    case 'unassign': {
      ensure(editor)
      const removed = z.array(text(32)).min(1).max(10).parse(data.reviewers)
      ensure(
        removed.every((name) => r.reviewers.includes(name)),
        conflict,
        409,
      )
      const cancelled = replaceReviewers(
        db,
        r,
        r.reviewers.filter((name) => !removed.includes(name)),
      )
      msg = cancelled ? cancelledApproval : '已撤銷審稿指派'
      break
    }
    case 'delay':
      ensure(editor)
      state('Submitted', 'InReview')
      r.reason = text(300).parse(data.reason)
      r.status = 'Delayed'
      r.responded = true
      r.followUp = z.int().gt(now).parse(data.followUp)
      msg = '延遲審查 · ' + r.reason
      break
    case 'comment': {
      ensure(reviewer || editor)
      state('InReview', 'ChangesRequested', 'Revised')
      const v = z
        .strictObject({
          anchor: anchorSchema.nullable(),
          body: text(),
          required: z.boolean(),
          internal: z.boolean(),
        })
        .parse(data)
      ensure(!v.required || !v.internal, '內部意見不能要求作者回覆', 422)
      if (v.anchor) {
        const { start, end, exact, prefix, suffix } = v.anchor
        const body = Array.from(renderedText(render(r.revision).html))
        ensure(
          end <= body.length &&
            start < end &&
            body.slice(start, end).join('') === exact &&
            body.slice(0, start).join('').endsWith(prefix) &&
            body.slice(end).join('').startsWith(suffix),
          '選文已變更',
          409,
        )
      }
      r.threads.push({
        id: randomID(),
        seq: r.revision.seq,
        anchor: v.anchor,
        currentAnchor: v.anchor,
        required: v.required,
        internal: v.internal,
        state: 'open',
        unansweredSince: v.required ? now : undefined,
        needsAnchor: false,
        messages: [{ who: staff!.name, body: v.body, at: now }],
      })
      internal = v.internal
      msg = internal ? '有新的內部意見' : '有新的審稿意見'
      if (v.required && !email) r.votes = []
      break
    }
    case 'reply':
    case 'resolve':
    case 'reopen': {
      state('InReview', 'ChangesRequested', 'Revised')
      const t = r.threads.find((t) => t.id === data.thread)
      ensure(t && (!t.internal || !author(a)), hidden, 404)
      internal = t.internal
      const since = t.state === 'open' ? (t.unansweredSince ?? t.messages.at(-1)!.at) : now
      if (action === 'reply') {
        ensure(t.state !== 'resolved', '討論已結束', 409)
        const { body } = replySchema.parse(data)
        t.messages.push({ who: actorName(a), body, at: now })
        t.state = author(a) ? 'answered' : 'open'
        msg = internal ? '內部回覆' : author(a) ? '作者已回覆' : '審稿人已回覆'
      } else {
        ensure(reviewer)
        if (action === 'resolve' && t.required)
          ensure(t.state === 'answered', '必要意見須等作者回覆後才能結案', 409)
        t.state = action === 'resolve' ? 'resolved' : 'open'
        msg = action === 'resolve' ? '討論已結案' : '討論重新開啟'
      }
      if (t.required && t.state === 'open') {
        t.unansweredSince = since
        if (!email) r.votes = []
      } else delete t.unansweredSince
      break
    }
    case 'return':
      ensure(editor)
      state('InReview')
      ensure(
        r.threads.some((t) => !t.internal && t.state !== 'resolved'),
        '尚無待處理的意見',
        409,
      )
      r.status = 'ChangesRequested'
      msg = '請處理修訂建議'
      break
    case 'revise': {
      ensure(author(a))
      state('ChangesRequested')
      ensure(email || r.threads.every((t) => !t.required || t.state !== 'open'), '請先逐項回覆必要意見', 409)
      const { draft, seq } = z.strictObject({ draft: draftSchema, seq: z.int() }).parse(data)
      ensure(seq === r.revision.seq && (!r.revision.prior || draft.prior), conflict, 409)
      r.history.push(r.revision)
      const next = Math.max(seq, ...(r.discarded ?? []).map((v) => v.seq)) + 1
      r.revision = revision(
        draft,
        next,
        r.article,
        now,
        r.releases.at(-1)?.root ?? null,
        r.releases.length + 1,
      )
      relocateThreads(r)
      r.status = email && r.reviewers.length ? 'InReview' : 'Revised'
      if (email) r.nominees = []
      delete r.consent
      r.votes = []
      msg = '已送回新版'
      break
    }
    case 'vote':
      ensure(reviewer)
      state('InReview')
      ensure(
        !r.votes.includes(staff!.name) &&
          (email ? !r.locked : r.threads.every((t) => !t.required || t.state === 'resolved')),
        '請先處理必要討論或確認是否已審查',
        409,
      )
      r.votes.push(staff!.name)
      if (
        email &&
        r.votes.filter((n) => r.reviewers.includes(n) && db.user(n)?.role === 'reviewer').length >= 2
      ) {
        r.status = 'Accepted'
        r.nominees = []
        msg = '審稿通過，請確認定稿與授權'
        db.record('system', r.id, 'accept', r.status)
      } else {
        msg = '已提交審查結論'
        internal = true
      }
      break
    case 'accept':
      ensure(editor && !email)
      state('InReview')
      ensure(
        !r.locked &&
          r.votes.some((n) => r.reviewers.includes(n) && db.user(n)?.role === 'reviewer') &&
          r.threads.every((t) => !t.required || t.state === 'resolved'),
        '需要獨立審查及所有必要討論結案',
        409,
      )
      r.status = 'Accepted'
      msg = '審稿通過，請確認定稿與授權'
      break
    case 'reject':
      ensure(editor)
      state('InReview')
      r.reason = text(300).parse(data.reason)
      if (r.releases.length) cancelCorrection(r)
      else r.status = 'Rejected'
      msg = '退稿 · ' + r.reason
      break
    case 'withdraw':
      ensure(author(a) && !finished(r.status) && r.status !== 'Published')
      if (r.releases.length) cancelCorrection(r)
      else r.status = 'Withdrawn'
      r.scheduled = 0
      msg = '已撤回'
      break
    case 'consent': {
      ensure(author(a))
      state('Accepted')
      const c = z
        .strictObject({
          policy: z.literal(policy),
          root: z.literal(r.revision.root),
          rights: z.enum(['本人擁有權利', '已取得所有權利人授權']),
          permissions: z.array(z.enum(media)).max(4),
          signature: signatureSchema.optional(),
        })
        .parse(data)
      if (c.signature) {
        const pub = c.signature.key
        ensure(
          pub !== db.get('public') &&
            !db.one('SELECT 1 FROM papers WHERE author_key=?', pub) &&
            !db.one('SELECT 1 FROM old_keys WHERE digest=?', sha(pub)) &&
            checkRelease(r.article, r.revision, c.signature, 'author', new Set([pub])),
          '發表簽章無效',
          422,
        )
        const purpose = 'publication-key/' + sha(pub)
        ensure(!db.get(purpose) || db.get(purpose) === r.article, '請使用獨立的發表金鑰', 422)
        db.set(purpose, r.article)
      }
      r.consent = { ...c, at: now }
      msg = '定稿及授權已確認'
      if (email) {
        ensure(!r.locked && r.votes.length >= 2, '請先完成兩人審稿', 409)
        r.scheduled = nextSlot(db, now)
        r.status = 'Scheduled'
        msg = '定稿已授權並自動排程'
        db.record('system', r.id, 'schedule', r.status)
      }
      break
    }
    case 'schedule':
      ensure(editor)
      if (email) state('Scheduled', 'Accepted')
      else state('Accepted')
      ensure(r.consent?.root === r.revision.root && !r.locked, '尚未同意定稿或稿件已停用', 409)
      r.scheduled = z.int().nonnegative().parse(data.when) || now
      if (email) ensure(r.scheduled >= now, '改期請選擇未來時間', 422)
      r.status = 'Scheduled'
      msg = '已排入出版'
      break
    case 'cancel':
      ensure(editor)
      state('Accepted', 'Scheduled')
      r.status = 'InReview'
      r.scheduled = 0
      delete r.consent
      r.votes = []
      msg = '已取消核准'
      break
    case 'correct':
      ensure(editor)
      state('Published')
      r.adaptations.forEach((job) => (job.state = 'cancelled'))
      r.correction = text(300).parse(data.summary)
      r.correctionThreads = Object.fromEntries(r.threads.map((t) => [t.id, t.state]))
      r.threads.push({
        id: randomID(),
        seq: r.revision.seq,
        anchor: null,
        internal: false,
        required: true,
        state: 'open',
        unansweredSince: now,
        needsAnchor: false,
        messages: [{ who: r.editor, body: r.correction, at: now }],
      })
      r.status = 'ChangesRequested'
      delete r.consent
      r.votes = []
      msg = '請提供更正版本'
      break
    case 'retract':
      ensure(editor && r.releases.length && r.status !== 'Retracted')
      r.reason = text(300).parse(data.reason)
      r.status = 'Retracted'
      delete r.correctionThreads
      r.retractedAt = now
      r.scheduled = 0
      r.adaptations.forEach((t) => (t.state = 'cancelled'))
      db.set('pending-retraction/' + r.id, 'hold')
      db.enqueue('remove/' + r.article, r.id, 'retract', r.reason)
      msg = '已撤稿 · ' + r.reason
      break
    case 'term':
      ensure(!finished(r.status))
      db.run('INSERT INTO terms(value) VALUES(?)', JSON.stringify(termSchema.parse(data)))
      msg = '已提議詞條'
      internal = !!staff
      break
    case 'claimLocal': {
      ensure(email && author(a))
      state('Published')
      const payment = paymentSummary(db, r.id, true)
      ensure(payment?.local && payment.state === 'claimable' && !payment.donation && payment.recipient)
      observe(db, r.id, 'local', { recipient: payment.recipient, votes: payment.votes, claimed: true })
      msg = '模擬已領款'
      break
    }
    case 'payout': {
      ensure(email && author(a))
      state('Published')
      confirmRecipient(db, r, data)
      msg = paymentSummary(db, r.id, true)?.local ? '模擬已登記，等待匿名評級' : '收款地址已確認，等待登記'
      break
    }
    case 'retryMail': {
      ensure(email && editor)
      ensure(
        db.run(
          "UPDATE mail SET state='pending',tries=0,due=? WHERE paper=? AND state IN ('failed','uncertain')",
          now,
          r.id,
        ).changes,
        '沒有待重試的通知',
        409,
      )
      internal = true
      msg = '已重新排入寄信'
      break
    }
    case 'recipient': {
      ensure(!email)
      ensure(author(a) && eligibility(r.revision) === '可模擬評級')
      state('Published')
      ensure(r.royaltyTitle && !db.royaltyTitleTaken(r.id, r.royaltyTitle), '稿費標題待核對', 409)
      const { address, previous } = z
        .strictObject({ address: fixtureAddress, previous: fixtureAddress.nullable() })
        .parse(data)
      ensure(
        (r.fixtureRecipient ?? null) === previous &&
          !db.papers().some((row) => row.fixtureRecipient === address),
        conflict,
        409,
      )
      // Reserve both ends of the change in the same transaction. The old
      // address may predate reservations, and must not become available.
      for (const value of [previous, address]) {
        if (!value) continue
        const key = 'recipient/' + sha(value)
        const owner = db.get(key)
        ensure(!owner || owner === r.article, conflict, 409)
        if (!owner) db.set(key, r.article)
      }
      // Existing recipients without a checkpoint predate this history.
      // Never turn one of their later changes into a first registration.
      ensure(previous !== null || !r.recipientHead, conflict, 409)
      if (previous === null || r.recipientHead) {
        r.recipientHead = recipientHead(advanceRecipient(r.article, r.royaltyTitle, address, r.recipientHead))
      }
      r.fixtureRecipient = address
      msg = '合成地址已確認，未送出交易'
      break
    }
    case 'simulation': {
      ensure(editor && !email)
      state('Published')
      ensure(eligibility(r.revision) === '可模擬評級' && r.royaltyTitle, '無模擬領款資格', 409)
      ensure(!db.royaltyTitleTaken(r.id, r.royaltyTitle), '稿費標題待核對', 409)
      const v = simulationSchema.parse(data)
      ensure(!v.claim || v.levels.length >= 2, '評級不足', 422)
      ensure(r.fixtureRecipient, '作者尚未確認本篇合成地址', 409)
      const result = simulate(r.royaltyTitle, v.route, v.levels, v.claim, r.fixtureRecipient)
      db.record(actorName(a), r.id, 'simulate', result.status)
      return { ...result, paperVersion: r.version }
    }
    case 'revokeMedia': {
      ensure(author(a))
      state('Published')
      const medium = z.enum(media).parse(data.kind)
      const release = r.releases.at(-1)
      ensure(
        release?.consent?.root === r.revision.root && r.consent?.permissions.includes(medium),
        '本版無此有效授權',
        409,
      )
      // The original grant belongs to this edition. Only its effective
      // permissions change, including when a later correction is cancelled.
      const revocations = (release.revocations ??= [])
      revocations.push({ kind: medium, at: now })
      restorePublishedConsent(r)
      r.adaptations.filter((x) => x.kind === medium).forEach((x) => (x.state = 'cancelled'))
      msg = '已停止官方改作 · ' + medium
      break
    }
    case 'adapt':
    case 'approveMedia':
    case 'selectMedia':
    case 'exportMedia': {
      ensure(editor)
      state('Published')
      ensure(!r.locked, '稿件已停權')
      const kind = z.enum(media).parse(data.kind)
      ensure(
        r.consent?.root === r.revision.root && r.consent.permissions.includes(kind),
        '本版未獲此項同意',
        403,
      )
      if (action === 'adapt')
        r.adaptations.push({
          id: randomID(),
          kind,
          root: r.revision.root,
          state: 'pending',
          version: 1,
          ...storyboard(r.revision, kind),
        })
      else {
        const t = r.adaptations.find(
          (t) => t.kind === kind && t.id === data.job && t.root === r.revision.root,
        )
        ensure(t && t.state !== 'cancelled')
        // Rebuild the reviewed captions on the server, even at export. Never
        // trust client-supplied text or guess anchors for legacy drafts.
        const sources = t.clips ? mediaSources(r.revision) : undefined
        if (t.clips)
          ensure(
            storyboard(r.revision, kind, t.clips, sources).content === t.content,
            '原文片段與草案不符，請重新建立草案',
            409,
          )
        if (action === 'exportMedia') {
          ensure(t.state === 'approved' && data.rights === true)
          db.record(actorName(a), r.id, 'exportMedia', kind)
          return adaptation(r.revision, r.article, kind, t.content, t.clips)
        }
        ensure(t.state === 'pending')
        const version = t.version ?? 1
        ensure(data.jobVersion === version, '草案已變更，請更新並重新核對', 409)
        if (action === 'selectMedia') {
          if (data.clips !== undefined) {
            ensure(t.clips && data.indices === undefined, '請使用本版草案的原文片段', 422)
            const clips = z.array(z.string().max(40)).min(1).max(clipLimit(kind)).parse(data.clips)
            Object.assign(t, storyboard(r.revision, kind, clips, sources))
          } else {
            const [title, ...lines] = t.content.split('\n')
            const indices = z.array(z.int().nonnegative().lt(lines.length)).min(1).max(3).parse(data.indices)
            const current = t.clips
            if (current)
              Object.assign(
                t,
                storyboard(
                  r.revision,
                  kind,
                  indices.map((i) => current[i]),
                  sources,
                ),
              )
            else t.content = [title, ...new Set(indices.map((i) => lines[i]))].join('\n')
          }
          t.version = version + 1
        } else {
          ensure(data.rights === true)
          t.state = 'approved'
        }
      }
      internal = true
      msg = '官方素材工作已更新'
      break
    }
    default:
      ensure(false, '未知操作', 422)
  }
  if (!internal) {
    r.updated = now
    r.version++
  }
  // A cancelled correction can return to Published. Close the review by
  // action, keeping publication jobs and the new terminal notice intact.
  if (['withdraw', 'reject', 'retract'].includes(action))
    db.run(
      `UPDATE outbox SET state='cancelled' WHERE id=? AND dest IN (SELECT name FROM staff)
       AND state IN ('pending','running','failed')`,
      r.id,
    )
  db.record(actorName(a), r.id, action, r.status)
  notify(db, r, msg, internal, email && action === 'vote' && !internal ? 'accept' : action)
  db.save(r)
  return { ok: true, id: r.id, version: r.version, status: statuses[r.status] }
}
