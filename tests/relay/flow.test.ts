import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium, type Page } from 'playwright'
import { unzipSync } from 'fflate'
import { staffAction } from '../../packages/editorial.ts'
import { sha } from '../../packages/proofs.ts'
import { randomID, type Action } from '../../packages/shared.ts'
import { git, here, work } from '../../packages/publisher.ts'
import { recover, snapshot } from '../../packages/recovery.ts'
import { Store, secret } from '../../packages/store.ts'
import { fixture, pin, orderProbe } from './fixture.ts'

delete process.env.TEM_MIRROR
delete process.env.TEM_REVIEWED_LEGACY_TIP
delete process.env.TEM_READER_ORIGIN
const password = 'PROFILE_CANARY_LOCAL_PASSWORD'
const click = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).click()
const visible = (p: Page, text: string) => p.getByText(text, { exact: true }).first().waitFor()
function contents(db: Store) {
  return JSON.stringify(
    db
      .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .map(({ name }) => db.all('SELECT * FROM "' + name.replaceAll('"', '""') + '"')),
  )
}
function absent(text: string, markers: string[]) {
  assert.ok(
    markers.every((value) => value && !text.includes(value)),
    'unexpected private marker',
  )
}

async function review(page: Page, db: Store, id: string, backup: string) {
  const editor = db.token('editor'),
    reviewer = db.token('reviewer')
  const paper = () => db.getPaper(id)!
  const act = (token: string, action: string, data = {}) =>
    staffAction(db, token, { id, version: paper().row.version, op: randomID(), action, data })
  const assign = () => act(editor, 'assign', { reviewers: ['reviewer'] })
  assign()
  act(reviewer, 'comment', { body: 'PRIVATE_REVIEW_CANARY', required: true, internal: false, anchor: null })
  act(editor, 'return')
  await page.reload()
  await click(page, '取回稿件')
  await page.getByLabel('復原檔').setInputFiles(backup)
  await page.getByLabel('復原密碼').fill(password)
  await click(page, '取回稿件與回覆')
  await visible(page, '待修訂')
  await page.getByPlaceholder('逐項回覆…').fill('PRIVATE_REPLY_CANARY')
  await click(page, '回覆')
  await page.getByText(/必要 · 待確認/).waitFor()
  await click(page, '撰寫新版')
  await page.getByLabel('文章標題').fill('PAPER_CANARY_A 修訂')
  await page.getByLabel(/已檢查內文/).check()
  await click(page, '送回修訂')
  await visible(page, '已修訂')
  const previous = paper().key
  page.once('dialog', (d) => d.accept())
  await page.getByText('金鑰與撤回', { exact: true }).click()
  await page.getByLabel('新復原密碼').fill(password)
  const next = page.waitForEvent('download')
  await click(page, '輪替逐稿金鑰')
  await (await next).saveAs(backup + '.next')
  await visible(page, '逐稿金鑰已輪替')
  assert.ok(previous !== paper().key)
  assign()
  act(reviewer, 'resolve', { thread: paper().row.threads[0].id })
  act(reviewer, 'vote')
  act(editor, 'accept')
  await click(page, '更新進度')
  await page.getByLabel('同意本版授權').selectOption({ label: '本人擁有權利' })
  await page.getByLabel(/使用獨立發表金鑰/).check()
  await page.getByLabel('發表金鑰備份密碼').fill(password)
  await click(page, '確認定稿與授權')
  await visible(page, '已授權')
  assert.ok(paper().row.consent?.signature)
  act(editor, 'schedule', { when: 0 })
  work(db)
  assert.equal(paper().row.status, 'Published')
  assert.equal(paper().row.revision.seq, 2)
}

test('two author profiles submit three papers through the isolated relay, then recover, revise, sign and publish', async (t) => {
  const { origin, db, parent, grants, flows, received, logBytes } = await fixture(t)
  const browser = await chromium.launch(
    process.env.TEM_CHROME
      ? { executablePath: process.env.TEM_CHROME }
      : existsSync(chromium.executablePath())
        ? {}
        : { channel: 'chrome' },
  )
  const submissions: { key: string; request: Action; nonce: string; profile: string }[] = []
  const profiles = ['PROFILE_CANARY_ONE', 'PROFILE_CANARY_TWO']
  let external = 0,
    lost = false
  const issuanceOrder: number[] = []
  const resources = new Set<string>()
  try {
    const contexts = await Promise.all(
      profiles.map(async (profile) => {
        const context = await browser.newContext({
          userAgent: profile,
          extraHTTPHeaders: { 'X-Trace-Id': profile },
          serviceWorkers: 'block',
        })
        context.setDefaultTimeout(8000)
        await context.route('**/*', async (route) => {
          const req = route.request()
          const url = new URL(req.url())
          if (url.origin !== origin) {
            external++
            return route.abort()
          }
          resources.add(url.pathname)
          if (url.pathname === '/api/issue') issuanceOrder.push(grants.indexOf(req.postDataJSON().grant))
          if (url.pathname === '/api/message') {
            const envelope = req.postDataJSON()
            if (envelope.request.action === 'submit') {
              submissions.push({ ...envelope, profile: req.headers()['x-trace-id'] })
              if (!lost) {
                const response = await route.fetch({ maxRedirects: 0 })
                if (response.status() === 201) lost = true
                return route.fulfill({ status: 503, json: {} })
              }
            }
          }
          return route.continue()
        })
        return context
      }),
    )
    const backup = join(parent, 'recovery.json')
    const pages: Page[] = []
    for (let i = 0; i < 3; i++) {
      const p = await contexts[i < 2 ? 0 : 1].newPage()
      pages.push(p)
      await p.goto(origin)
      await click(p, '載入範例')
      await p.getByLabel('文章標題').fill('PAPER_CANARY_' + 'ABC'[i])
      await p.getByLabel('本機加密密碼').fill(password)
      const dl = p.waitForEvent('download')
      await click(p, '建立並下載復原包')
      await (await dl).saveAs(i ? backup + i : backup)
      await p.getByLabel('已保存復原包及密碼').check()
      await p.getByLabel('一次性投稿額度').fill(grants[i])
      await p.getByLabel(/已檢查內文/).check()
      await click(p, '送出投稿')
      if (!i) {
        await visible(p, '未收到完整回應，請以相同內容重試')
        assert.ok(lost)
        await click(p, '送出投稿')
      }
      await visible(p, '待分派')
    }
    assert.equal(submissions.length, 4)
    const [a, retry, b, c] = submissions
    assert.ok(JSON.stringify(a.request) === JSON.stringify(retry.request) && a.nonce !== retry.nonce)
    assert.ok(a.profile === profiles[0] && b.profile === a.profile && c.profile === profiles[1])
    assert.equal(new Set([a.key, b.key, c.key]).size, 3)
    assert.deepEqual(issuanceOrder, [0, 1, 2])
    absent(JSON.stringify(submissions), grants)
    assert.equal(db.papers().length, 3)
    assert.equal(db.all('SELECT * FROM spent').length, 3)
    const { profile: _, ...replayed } = a
    const duplicate = await fetch(origin + '/api/message', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(replayed),
    })
    assert.equal(duplicate.status, 401)
    await review(pages[0], db, a.request.id, backup)
    const order = orderProbe(
      received,
      db,
      [a, b, c].map((s) => s.request.id),
    )
    assert.deepEqual(order, { outstanding: [1, 1, 1], matches: 3 })
    t.diagnostic('Immediate issuance, one outstanding grant per paper. Joint observer matched 3/3 by order.')
  } finally {
    await browser.close()
  }
  assert.equal(external, 0)
  assert.ok(
    ['/', '/app.js', '/style.css', '/api/glossary', '/api/message', '/api/issue'].every((path) =>
      resources.has(path),
    ),
  )
  assert.ok(
    received.every(
      (r) =>
        !r.marker &&
        r.headers.every((h) => ['host', 'content-length', 'content-type', 'connection'].includes(h)),
    ),
  )
  const issuance = received.filter((r) => r.role === 'issuer')
  assert.equal(issuance.length, 3)
  assert.ok(issuance.every((r) => r.fields.join(',') === 'blinded,grant' && !r.data.length))
  const messages = received.filter((r) => r.role === 'editorial' && r.fields.length)
  assert.ok(
    messages.length > 4 && messages.every((r) => r.fields.join(',') === 'key,nonce,request,signature'),
  )
  // Relay summaries arrive on a separate IPC channel after the sockets close.
  for (let i = 0; i < 100 && flows.length < received.length; i++) await wait(10)
  for (const role of ['issuer', 'editorial']) {
    assert.equal(flows.filter((f) => f.role === role).length, received.filter((r) => r.role === role).length)
  }
  assert.ok(flows.every((f) => f.handshake && f.reply && !f.plaintext))
  assert.equal(logBytes(), 0)
  const privateIds = submissions.flatMap((s) => [s.key, s.request.id])
  const authority = new Store(join(parent, 'issuer', 'data'))
  const issuer = JSON.parse(authority.get('issuer')!)
  try {
    absent(contents(authority), ['PROFILE_CANARY', 'PAPER_CANARY', ...privateIds])
    assert.equal(authority.papers().length, 0)
    assert.equal(authority.all('SELECT * FROM invites').length, 1)
  } finally {
    authority.close()
  }
  const hidden = ['PROFILE_CANARY', issuer.d, ...grants, ...grants.map(sha)]
  absent(contents(db), hidden)
  const file = join(parent, 'checkpoint.tem')
  const pass = secret()
  await snapshot(db, file, pass)
  const output = join(parent, 'restored')
  recover(output, file, file + '.checkpoint', pass)
  const restored = new Store(output)
  try {
    absent(contents(restored), hidden)
    assert.equal(restored.papers().length, 3)
  } finally {
    restored.close()
  }
  const excluded = [
    ...hidden,
    ...privateIds,
    ...db.papers().map((r) => db.getPaper(r.id)!.key),
    'PRIVATE_REVIEW_CANARY',
    'PRIVATE_REPLY_CANARY',
    'PAPER_CANARY_B',
    'PAPER_CANARY_C',
  ]
  absent(git(here(db), 'log', '--all', '--format=fuller', '--name-only'), excluded)
  for (const zip of ['source.zip', 'offline.zip']) {
    const files = unzipSync(readFileSync(join(db.dir, 'site', zip)))
    for (const [name, bytes] of Object.entries(files)) absent(name + Buffer.from(bytes).toString(), excluded)
  }
  t.diagnostic('Author checksums SHA-256 ' + pin)
  t.diagnostic(
    'Observed 2 profiles at the local client, 3 grants at the issuer and 3 distinct submission keys at TEM. No tested profile markers in either store or the restored editorial snapshot.',
  )
})
