import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { blank, policy, randomID, type Draft, type Row } from '../packages/shared.ts'
import { Store, hour } from '../packages/store.ts'
import {
  library,
  saveDraft,
  openDraft,
  requestLogin,
  loginAuthor,
  mailbox,
  deliverMail,
} from '../packages/accounts.ts'
import { accountAction, staffAction, overview } from '../packages/editorial.ts'
import { staffReceipt } from '../apps/receipts.ts'
import { work, buildSite } from '../packages/publisher.ts'
import { bindTelegram, telegramTasks, telegramUpdate, type Send } from '../packages/telegram.ts'
import { observe, paymentSummary } from '../packages/payouts.ts'
import { syncRoyalties, type Gateway } from '../packages/royalty-sync.ts'
import { snapshot, recover } from '../packages/recovery.ts'

for (const name of [
  'TEM_MAIL_URL',
  'TEM_ROYALTY_CONTRACT',
  'TEM_ROYALTY_CHAIN',
  'TEM_MIRROR',
  'TEM_READER_ORIGIN',
])
  delete process.env[name]
const email = 'writer@example.test'
async function login(db: Store, who = email) {
  await requestLogin(db, who)
  const code = mailbox(db, who).code!
  const session = loginAuthor(db, { email: who, code })
  assert.throws(() => loginAuthor(db, { email: who, code }))
  return session.token
}
async function fixture(t: TestContext) {
  mkdirSync('.local', { recursive: true })
  const tmp = mkdtempSync(resolve('.local', 'test-account-'))
  let now = Date.UTC(2026, 11, 24, 3)
  const db = new Store(join(tmp, 'store'), () => now)
  t.after(() => {
    db.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  for (const name of ['editor', 'first', 'second', 'third'])
    db.manage(name, name === 'editor' ? 'editor' : 'reviewer', 'temporary-password')
  const token = await login(db)
  const make = () => {
    const id = randomID()
    const row = () => db.getPaper(id)!.row
    const request = (action: string, data: Record<string, unknown> = {}) => ({
      action,
      data,
      id,
      op: randomID(),
      version: db.getPaper(id)?.row.version ?? 0,
    })
    const author = (act: string, data: Record<string, unknown> = {}, version = 0) =>
      accountAction(db, token, { request: request(act, data), draftVersion: version })
    const staff = (name: string, act: string, data: Record<string, unknown> = {}) => {
      const cmd = request(act, data)
      const before = row()
      const result = staffAction(db, db.token(name), cmd)
      if (act !== 'read') assert.ok(staffReceipt(cmd, result, before), act)
      return result
    }
    const draft: Draft = {
      ...blank(),
      title: '測試技術文章',
      markdown: '## 標題\n\n測試段落。',
      byline: '筆名',
      reward: '領取',
    }
    const submit = (fields: Partial<Draft> = {}) => author('submit', { draft: { ...draft, ...fields } })
    const consent = () =>
      author('consent', { root: row().revision.root, rights: '本人擁有權利', permissions: [], policy })
    function schedule(fields: Partial<Draft> = {}) {
      submit(fields)
      staff('editor', 'assign', { reviewers: ['first', 'second'] })
      staff('first', 'vote')
      staff('second', 'vote')
      consent()
    }
    function publish(fields: Partial<Draft> = {}) {
      schedule(fields)
      staff('editor', 'schedule', { when: 0 })
      work(db)
      assert.equal(row().status, 'Published')
    }
    return { id, draft, submit, row, request, author, staff, consent, schedule, publish }
  }
  return {
    tmp,
    db,
    token,
    make,
    tick: (ms: number) => {
      now += ms
    },
  }
}
test('verified email, expiring codes, private drafts, collision and response-loss recovery', async (t) => {
  const { db, token, make, tick } = await fixture(t)
  const other = await login(db, 'reader@example.test')
  const { draft, id, request } = make()
  await assert.rejects(() => requestLogin(db, 'a@example.com'))
  await requestLogin(db, email)
  const code = mailbox(db, email).code!
  for (let i = 0; i < 5; i++) assert.throws(() => loginAuthor(db, { email, code: '00000000' }))
  assert.throws(() => loginAuthor(db, { email, code }))
  await requestLogin(db, email)
  const old = mailbox(db, email).code!
  tick(11 * 60000)
  assert.throws(() => loginAuthor(db, { email, code: old }))
  const body = { id, base: 0, version: 0, draft: { ...draft, title: '' } }
  assert.deepEqual(saveDraft(db, token, body), { version: 1 })
  assert.deepEqual(saveDraft(db, token, body), { version: 1 })
  assert.throws(() => saveDraft(db, token, { ...body, draft }), /分頁/)
  const second = await login(db)
  assert.deepEqual(openDraft(db, second, id).drafts[0].draft, body.draft)
  assert.equal(library(db, other).drafts.length, 0)
  const cmd = request('submit', { draft })
  assert.throws(() => accountAction(db, token, { request: cmd, draftVersion: 0 }), /分頁/)
  accountAction(db, second, { request: cmd, draftVersion: 1 })
  assert.ok('duplicate' in accountAction(db, token, { request: cmd, draftVersion: 1 }))
  assert.equal(openDraft(db, second, id).drafts.length, 0)
  assert.equal(library(db, token).rows.length, 1)
  assert.throws(() => saveDraft(db, second, body))
  assert.throws(() => accountAction(db, other, { request: request('read') }))
  assert.doesNotMatch(JSON.stringify(db.papers()), /@example/)
  tick(25 * hour)
  assert.throws(() => library(db, token), /登入/)
})
test('Telegram nominations share authorization and votes with the dashboard, without leaking private fields', async (t) => {
  const { db, make } = await fixture(t)
  const { row, submit, author, staff, draft } = make()
  submit()
  for (const [name, uid] of [
    ['editor', '11'],
    ['first', '22'],
    ['second', '33'],
  ])
    bindTelegram(db, name, uid)
  const messages: Record<string, unknown>[] = []
  const send: Send = async (_method, data) => {
    messages.push(data)
  }
  const press = async (uid: number, label: string) => {
    messages.length = 0
    await telegramTasks(db, send, String(uid))
    const markup = messages[0].reply_markup as {
      inline_keyboard: { text: string; callback_data: string }[][]
    }
    const data = markup.inline_keyboard.flat().find((b) => b.text === label)!.callback_data
    assert.doesNotMatch(JSON.stringify(messages), /example.test|測試技術文章|內部資料/)
    const click = async (user: number, type = 'private') =>
      telegramUpdate(
        db,
        { callback_query: { id: 'id', data, from: { id: user }, message: { chat: { type, id: user } } } },
        send,
      )
    await click(uid, 'group')
    await click(44)
    await click(uid)
    return click
  }
  await press(11, '提名 first')
  assert.throws(() => staff('first', 'read'))
  const first = db.session(db.token('first'))
  assert.equal(overview(db, first).invitations.length, 1)
  await press(22, '接受審稿')
  assert.deepEqual(row().reviewers, ['first'])
  staff('editor', 'nominate', { reviewers: ['second'] })
  staff('second', 'join')
  assert.equal(overview(db, first).invitations.length, 0)
  staff('first', 'comment', { body: '內部資料', internal: true, required: false, anchor: null })
  await deliverMail(db)
  assert.doesNotMatch(JSON.stringify(mailbox(db, email)), /內部資料|內部意見/)
  const replay = await press(22, '同意本版出刊')
  await replay(22)
  assert.deepEqual(row().votes, ['first'])
  staff('second', 'comment', { body: '請補充', internal: false, required: true, anchor: null })
  assert.deepEqual(row().votes, ['first'])
  assert.throws(() => staff('editor', 'accept'))
  staff('editor', 'return')
  author('revise', { seq: 1, draft: { ...draft, markdown: '修訂稿' } })
  assert.equal(row().status, 'InReview')
  assert.deepEqual(row().votes, [])
  assert.equal(row().threads.at(-1)?.state, 'open')
  await press(22, '同意本版出刊')
  staff('second', 'vote')
  assert.equal(row().status, 'Accepted')
  const authorView = author('read') as Row
  assert.deepEqual(authorView.votes, [])
  assert.doesNotMatch(JSON.stringify(authorView), /內部資料|first|second|nominees/)
  await deliverMail(db)
  assert.match(JSON.stringify(mailbox(db, email)), /審稿通過/)
  staff('editor', 'unassign', { reviewers: ['first'] })
  assert.equal(row().status, 'InReview')
  assert.deepEqual(row().votes, ['second'])
})
test('two approvals require consent, reserve separate Taipei days and reschedule without revoking', async (t) => {
  const { db, make, tick } = await fixture(t)
  const a = make(),
    b = make()
  a.schedule()
  b.schedule()
  assert.equal(a.row().scheduled, Date.UTC(2026, 11, 24, 4))
  assert.equal(b.row().scheduled, a.row().scheduled + 24 * hour)
  const before = a.row()
  a.staff('editor', 'schedule', { when: before.scheduled + hour })
  assert.deepEqual(before.votes, a.row().votes)
  assert.deepEqual(before.consent, a.row().consent)
  tick(hour)
  work(db)
  assert.equal(a.row().status, 'Scheduled')
  tick(hour)
  work(db)
  assert.equal(a.row().releases.length, 1)
  const r = a.row()
  const html = readFileSync(join(db.dir, 'site', 'read', r.article, 'index.html'), 'utf8')
  assert.ok(
    html.includes(
      'rel="canonical" href="http://127.0.0.1:' +
        (Number(process.env.PORT ?? 4173) + 2) +
        '/read/' +
        r.article +
        '/"',
    ),
  )
  assert.doesNotMatch(html, /@example.test|wallet:/)
  assert.match(html, /筆名/)
  assert.equal(paymentSummary(db, a.id, true)?.state, 'address')
  a.author('payout', { recipient: 'wallet:' + randomID(), confirmed: true })
  assert.equal(paymentSummary(db, a.id, true)?.state, 'rating')
  assert.equal((a.staff('first', 'read') as Row).payment?.recipient, undefined)
  assert.throws(() => a.author('payout', { recipient: 'wallet:' + randomID(), confirmed: true }))
})
test('two donation articles share a treasury, reminder stops at quorum, prior work never enters payments', async (t) => {
  const { db, make } = await fixture(t)
  const a = make(),
    b = make(),
    prior = make()
  a.publish({ reward: '捐給 TEM' })
  b.publish({ reward: '捐給 TEM' })
  prior.publish({ prior: true, source: '既刊來源' })
  assert.equal(paymentSummary(db, prior.id, true), undefined)
  assert.equal(paymentSummary(db, b.id, true)?.recipient, 'wallet:treasury')
  const reviewer = db.session(db.token('first'))
  const reminder = () =>
    overview(db, reviewer).notifications.filter((n) => n.id === a.id && n.message.includes('匿名評級'))
  work(db)
  assert.equal(reminder().length, 1)
  observe(db, a.id, 'local', { recipient: 'wallet:treasury', votes: 2, claimed: false })
  assert.equal(paymentSummary(db, a.id, true)?.state, 'claimable')
  assert.equal(reminder().length, 0)
  observe(db, a.id, 'local', { recipient: 'wallet:treasury', votes: 2, claimed: true })
  assert.equal(paymentSummary(db, a.id, true)?.state, 'donated')
  await deliverMail(db)
  assert.match(JSON.stringify(mailbox(db, email)), /已捐給 TEM/)
})
test('undecided authors can choose the treasury once after publication, waived payments stay excluded', async (t) => {
  const { db, make } = await fixture(t)
  const p = make(),
    waived = make()
  p.publish({ reward: '待決' })
  const donation = { donation: true, confirmed: true }
  assert.equal(paymentSummary(db, p.id, true)?.state, 'address')
  assert.throws(() => p.author('payout', { donation: true }))
  assert.throws(() => p.author('payout', { ...donation, recipient: 'wallet:' + randomID() }))
  assert.throws(() => p.staff('editor', 'payout', donation))
  p.author('payout', donation)
  assert.equal(paymentSummary(db, p.id, true)?.recipient, 'wallet:treasury')
  assert.equal(paymentSummary(db, p.id, true)?.donation, true)
  assert.throws(() => p.author('payout', donation))
  await deliverMail(db)
  assert.doesNotMatch(JSON.stringify(mailbox(db, email)), /請確認稿費收款地址/)
  waived.publish({ reward: '放棄' })
  assert.equal(paymentSummary(db, waived.id, true), undefined)
  assert.throws(() => waived.author('payout', donation))
})
test('registration sends once on a synthetic gateway, and settles from an independent finalized read', async (t) => {
  const { db, make } = await fixture(t)
  const p = make()
  const contract = '0x' + 'a'.repeat(40),
    recipient = '0x' + 'c'.repeat(40)
  process.env.TEM_ROYALTY_CHAIN = '31337'
  process.env.TEM_ROYALTY_CONTRACT = contract
  t.after(() => {
    delete process.env.TEM_ROYALTY_CHAIN
    delete process.env.TEM_ROYALTY_CONTRACT
  })
  p.publish()
  p.author('payout', { recipient, confirmed: true })
  let sent = 0,
    status = 0
  const service: Gateway = {
    network: '31337/' + contract,
    read: async () => ({ recipient, status, votes: status === 2 ? 2 : 0 }),
    register: async (title, to) => {
      sent++
      assert.equal(title, p.row().royaltyTitle)
      assert.equal(to, recipient)
      throw Error('lost receipt')
    },
  }
  assert.deepEqual((await syncRoyalties(db, service)).failures, [p.id])
  await syncRoyalties(db, service)
  assert.equal(sent, 1)
  status = 1
  await syncRoyalties(db, service)
  assert.equal(paymentSummary(db, p.id, true)?.state, 'rating')
  status = 2
  await syncRoyalties(db, service)
  assert.equal(paymentSummary(db, p.id, true)?.state, 'claimed')
})
test('a restored installation invalidates email codes and sessions but retains account drafts', async (t) => {
  const { tmp, db, token, make } = await fixture(t)
  const { id, draft } = make()
  saveDraft(db, token, { id, base: 0, version: 0, draft })
  await requestLogin(db, email)
  const code = mailbox(db, email).code!
  buildSite(db)
  const target = join(tmp, 'backup'),
    dir = join(tmp, 'dest'),
    password = 'local-backup-only-password'
  await snapshot(db, target, password)
  recover(dir, target, target + '.checkpoint', password)
  const restored = new Store(dir, db.clock)
  try {
    assert.throws(() => library(restored, token))
    assert.throws(() => loginAuthor(restored, { email, code }))
    assert.equal(library(restored, await login(restored)).drafts.length, 1)
  } finally {
    restored.close()
  }
})

test('an obsolete Telegram approval cannot apply to a revision, another private chat, or a revoked reviewer', async (t) => {
  const { db, make } = await fixture(t)
  const { row, submit, staff, author, draft } = make()
  submit()
  staff('editor', 'assign', { reviewers: ['first', 'second'] })
  bindTelegram(db, 'first', '42')
  const messages: Record<string, unknown>[] = []
  const send: Send = async (_, data) => {
    messages.push(data)
  }
  async function offer() {
    messages.length = 0
    await telegramTasks(db, send, '42')
    const { inline_keyboard: buttons } = messages[0].reply_markup as {
      inline_keyboard: { callback_data: string }[][]
    }
    return async (uid: number) =>
      telegramUpdate(
        db,
        {
          callback_query: {
            from: { id: uid },
            id: 'fixture',
            data: buttons[0][0].callback_data,
            message: { chat: { type: 'private', id: uid } },
          },
        },
        send,
      )
  }
  const old = await offer()
  await old(43)
  assert.deepEqual(row().votes, [])
  staff('editor', 'comment', { anchor: null, required: true, internal: false, body: '更新內容' })
  staff('editor', 'return')
  author('revise', { seq: 1, draft })
  await old(42)
  assert.deepEqual(row().votes, [])
  const removed = await offer()
  staff('editor', 'unassign', { reviewers: ['first'] })
  await removed(42)
  assert.deepEqual(row().votes, [])
})

test('mail delivery retries the same event and only delivers the latest scheduled time', async (t) => {
  const { db, make, tick } = await fixture(t)
  const p = make()
  p.schedule()
  p.staff('editor', 'schedule', { when: db.clock() + 2 * hour })
  p.staff('editor', 'schedule', { when: db.clock() + 3 * hour })
  const requested: { key: string; text: string; subject: string }[] = []
  const old = globalThis.fetch
  process.env.TEM_MAIL_URL = 'https://example.invalid/mail'
  process.env.TEM_MAIL_TOKEN = 'fixture'
  process.env.TEM_MAIL_FROM = 'example@example.test'
  t.after(() => {
    globalThis.fetch = old
    delete process.env.TEM_MAIL_URL
    delete process.env.TEM_MAIL_TOKEN
    delete process.env.TEM_MAIL_FROM
  })
  globalThis.fetch = async (_url, options) => {
    const { text, subject } = JSON.parse(String(options?.body))
    const key = new Headers(options?.headers).get('Idempotency-Key')!
    requested.push({ key, text, subject })
    return new Response('{}', { status: requested.length === 1 ? 503 : 200 })
  }
  await deliverMail(db)
  tick(60000)
  await deliverMail(db)
  assert.equal(requested.at(-1)?.key, requested[0].key)
  const schedule = requested.filter((r) => r.subject.includes('排入出版'))
  assert.equal(schedule.length, 1)
  assert.match(schedule[0].text, /2:00|14:00/)
  assert.doesNotMatch(JSON.stringify(requested), /測試段落|筆名|個人意見/)
})
