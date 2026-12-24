import { chromium, type Page } from 'playwright'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Store } from '../packages/store.ts'
import { mailbox } from '../packages/accounts.ts'
const password = 'temporary-fixture-password'
const port = 30000 + Math.floor(10000 * Math.random())
const base = 'http://127.0.0.1:' + port + '/'
const email = 'author@example.test'
const staff = 'http://localhost:' + (port + 1) + '/'
const browser = await chromium.launch(
  process.env.TEM_CHROME
    ? { executablePath: process.env.TEM_CHROME }
    : existsSync(chromium.executablePath())
      ? {}
      : { channel: 'chrome' },
)
mkdirSync('.local/screens', { recursive: true })
const dir = mkdtempSync(resolve('.local', 'account-browser-'))
const db = new Store(dir)
for (const name of ['editor', 'first', 'second'])
  db.manage(name, name === 'editor' ? 'editor' : 'reviewer', password)
for (const key of [
  'TEM_MAIL_URL',
  'TEM_MIRROR',
  'TEM_JOB_MODE',
  'TEM_ROYALTY_CONTRACT',
  'TEM_ROYALTY_CHAIN',
  'TEM_READER_ORIGIN',
])
  delete process.env[key]
const server = spawn(process.execPath, ['apps/server.ts'], {
  env: { ...process.env, PORT: String(port), TEM_DATA: dir, NODE_ENV: 'test' },
  stdio: ['ignore', 'ignore', 'inherit'],
})
const errors: string[] = []
const pages: Page[] = []
async function open(url: string, width = 1280) {
  const p = await browser.newPage({ viewport: { width, height: 920 } })
  pages.push(p)
  p.setDefaultTimeout(8500)
  p.on('pageerror', (e) => errors.push(e.message))
  await p.route('**/*', (route) =>
    new URL(route.request().url()).hostname.match(/^(127\.0\.0\.1|localhost)$/)
      ? route.continue()
      : route.abort(),
  )
  await p.goto(url)
  return p
}
const click = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).click()
const see = (p: Page, text: string) => p.getByText(text, { exact: true }).first().waitFor()
async function signIn(name: string) {
  const page = await open(staff)
  await page.getByLabel('帳號').fill(name)
  await page.locator('[type=password]').fill(password)
  await click(page, '登入')
  return page
}
try {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(base + 'health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    await wait(100)
  }
  const a = await open(base, 390)
  await a.getByLabel('Email').fill(email)
  await click(a, '取得驗證碼')
  await see(a, '查看驗證信')
  await a.getByLabel('Email 驗證碼').fill(mailbox(db, email).code!)
  assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  await click(a, '驗證並登入')
  await click(a, '撰寫新稿')
  assert.equal(await a.getByText('逐稿復原包', { exact: true }).count(), 0)
  await click(a, '載入範例')
  await a.getByLabel('稿費意向').selectOption('待決')
  await a.getByLabel('文章標題').fill('匿名出刊測試')
  await see(a, '已自動儲存')
  await a.reload()
  await a.getByText('匿名出刊測試', { exact: true }).click()
  await see(a, '已自動儲存')
  assert.equal(await a.getByLabel('文章標題').inputValue(), '匿名出刊測試')
  // Markdown headings do not supply the publication title. Missing metadata
  // must be actionable without losing the draft or sending a submission.
  const title = a.getByLabel('文章標題')
  await a.getByLabel('主題標籤').fill('ZK')
  await a.getByLabel('AI 使用揭露').selectOption('大綱建議')
  await a.getByLabel('AI 使用說明').fill('討論文章大綱')
  await a.getByLabel(/已檢查內文/).check()
  for (const missing of ['', '   ']) {
    await title.fill(missing)
    await click(a, '送出投稿')
    await see(a, '請填寫文章標題')
    assert.equal(await title.getAttribute('aria-invalid'), 'true')
    await a.locator('input[aria-label="文章標題"]:focus').waitFor()
    assert.ok(
      await title.evaluate(
        (el) =>
          document.activeElement === el &&
          el.getBoundingClientRect().top >= 0 &&
          el.getBoundingClientRect().bottom <= innerHeight,
      ),
    )
    assert.equal(await a.getByLabel('AI 使用說明').inputValue(), '討論文章大綱')
    assert.equal(db.papers().length, 0)
  }
  await title.fill('匿名出刊測試')
  assert.equal(await a.getByText('請填寫文章標題').count(), 0)
  await click(a, '送出投稿')
  await see(a, '待分派')
  assert.equal(db.papers().length, 1)
  const editor = await signIn('editor')
  await editor.locator('.entry.row').first().click()
  for (const name of ['first', 'second']) await editor.getByLabel(name, { exact: true }).check()
  await click(editor, '提名所選審稿人')
  await editor.getByText(/待接審/).waitFor()
  for (const name of ['first', 'second']) {
    const r = await signIn(name)
    await click(r, '接受審稿')
    await r.locator('.entry.row').first().click()
    await click(r, '同意本版出刊')
    await see(r, name === 'first' ? '已更新' : '待授權')
  }
  await click(a, '更新進度')
  await a.getByLabel('同意本版授權').selectOption({ label: '本人擁有權利' })
  await click(a, '確認定稿與授權')
  await see(a, '待出刊')
  await click(editor, '更新')
  await click(editor, '立即出刊')
  for (let i = 0; i < 20 && db.papers()[0].status !== 'Published'; i++) await wait(500)
  await click(a, '更新進度')
  await see(a, '已出刊')
  await see(a, '複製原文網址')
  await a.getByLabel(/將本篇稿費捐給/).check()
  await a.getByLabel(/確認捐贈/).check()
  await a.getByLabel(/將本篇稿費捐給/).uncheck()
  assert.equal(await a.getByRole('button', { name: '確認並登記地址' }).isDisabled(), true)
  await a.getByLabel(/確認地址無誤/).check()
  await click(a, '確認並登記地址')
  await a.getByText(/匿名評級中/).waitFor()
  if (existsSync('artifacts/semaphore-2.wasm') && existsSync('artifacts/semaphore-2.zkey')) {
    execFileSync(process.execPath, ['tools/membership.ts', '--rate-local'], {
      env: { ...process.env, TEM_DATA: dir },
      timeout: 60000,
    })
    await click(a, '更新進度')
    await click(a, '模擬領取稿費')
    await a.getByText(/已領款 · 2 票/).waitFor()
    console.log('Two offline Semaphore proofs and a local claim verified.')
  }
  await click(a, '我的稿件')
  await a.locator('.author-library').getByText('匿名出刊測試', { exact: true }).waitFor()
  await a.screenshot({ path: '.local/screens/account-mobile.png', fullPage: true })
  assert.ok(await a.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  await click(a, '撰寫新稿')
  await a.route('**/api/account/save', (route) =>
    route.fulfill({ status: 401, json: { error: '請重新登入' } }),
  )
  await a.getByLabel('文章標題').fill('尚未儲存的草稿')
  await a
    .getByText(/儲存失敗/)
    .first()
    .waitFor()
  let warned = false
  a.once('dialog', async (dialog) => {
    warned = dialog.message().includes('離線草稿')
    await dialog.dismiss()
  })
  await click(a, '我的稿件')
  await a.locator('.toast').filter({ hasText: '請重新登入' }).waitFor()
  assert.ok(warned)
  assert.equal(await a.getByLabel('文章標題').inputValue(), '尚未儲存的草稿')
  await a.unroute('**/api/account/save')
  await click(a, '重試儲存')
  await see(a, '已自動儲存')
  await click(a, '我的稿件')
  await see(a, '尚未儲存的草稿')
  await click(a, '登出')
  await see(a, '取得驗證碼')
  assert.deepEqual(errors, [])
  console.log(
    'Email workflow OK · mobile draft recovery, two reviewers, scheduling, publication, local registration, logout',
  )
} catch (e) {
  for (const p of pages) console.error((await p.locator('body').innerText()).slice(-400))
  console.error(errors)
  throw e
} finally {
  await browser.close()
  if (server.exitCode === null) {
    const done = once(server, 'exit')
    server.kill()
    await done
  }
  db.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
}
