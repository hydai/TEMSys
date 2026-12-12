import { chromium, type Page } from 'playwright'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { Store } from '../packages/store.ts'
import { buildSite } from '../packages/publisher.ts'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
delete process.env.TEM_CONTAINER
delete process.env.TEM_JOB_MODE
delete process.env.TEM_MIRROR
mkdirSync('.local', { recursive: true })
const tmp = mkdtempSync(resolve('.local', 'e2e-'))
const db = new Store(tmp)
const password = 'synthetic-sample'
db.manage('editor', 'editor', password)
db.manage('referee', 'reviewer', password)
const invite = db.invite()
buildSite(db)
db.close()
const p = 24000 + Math.floor(10000 * Math.random())
const root = (n: number) => 'http://' + (n === 1 ? 'localhost' : '127.0.0.1') + ':' + (p + n)
const browser = await chromium.launch(
  process.env.TEM_CHROME
    ? { executablePath: process.env.TEM_CHROME }
    : existsSync(chromium.executablePath())
      ? {}
      : { channel: 'chrome' },
)
const server = spawn(process.execPath, ['apps/server.ts'], {
  env: { ...process.env, PORT: String(p), TEM_DATA: tmp, NODE_ENV: 'test' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const errors: string[] = [],
  logs: string[] = []
server.stderr.on('data', (chunk) => logs.push(String(chunk)))
server.stdout.on('data', (chunk) => logs.push(String(chunk)))
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const click = (page: Page, name: string) => button(page, name).click()
const visible = (page: Page, text: string) => page.getByText(text, { exact: true }).first().waitFor()
const screens = resolve('.local/screens')
mkdirSync(screens, { recursive: true })
const pages: Page[] = []
async function newPage(n: number, width = 1360) {
  const page = await browser.newPage({ viewport: { width, height: 925 } })
  pages.push(page)
  page.setDefaultTimeout(6500)
  page.on('pageerror', (e) => errors.push(e.name + ' ' + e.message + ' ' + e.stack?.slice(0, 300)))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().slice(0, 200))
  })
  await page.route('**/*', (route) => {
    const req = route.request()
    if (![0, 1, 2].some((i) => req.url().startsWith(root(i) + '/'))) {
      errors.push('External request')
      return route.abort()
    }
    if (n === 0 && req.postData()?.includes(password)) errors.push('Local passphrase sent')
    if (n === 0 && req.url().endsWith('/api/message') && req.postData()?.includes(invite))
      errors.push('Grant sent with manuscript')
    if (n === 0 && req.url().endsWith('/api/issue') && req.postData()?.includes('Merkle'))
      errors.push('Manuscript sent to issuer')
    return route.continue()
  })
  await page.goto(root(n))
  return page
}
async function signIn(page: Page, name: string) {
  await page.getByLabel('帳號').fill(name)
  await page.locator('[type=password]').fill(password)
  await click(page, '登入')
  await page.locator('.row').first().click()
  await visible(page, '揭露與權利資料')
}
try {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (
      await fetch(root(0) + '/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break
    await wait(100)
  }
  const author = await newPage(0)
  await visible(author, '投稿設定')
  await author.screenshot({ path: screens + '/author.png', fullPage: true })
  await click(author, '載入範例')
  await click(author, '預覽')
  await author.locator('.katex').first().waitFor()
  await author.getByLabel('本機加密密碼').fill(password)
  const dl = author.waitForEvent('download')
  await click(author, '建立並下載復原包')
  const backup = join(tmp, 'recovery.json')
  await (await dl).saveAs(backup)
  assert.ok(!readFileSync(backup, 'utf8').includes('secret'))
  await author.getByLabel('已保存復原包及密碼').check()
  await author.getByLabel('一次性投稿額度').fill(invite)
  await author.getByLabel(/已檢查內文/).check()
  await click(author, '送出投稿')
  await visible(author, '待分派')
  const editor = await newPage(1)
  await signIn(editor, 'editor')
  const cdp = await editor.context().newCDPSession(editor)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  })
  await editor.getByTitle('設定通行密鑰').click()
  await visible(editor, '已設定通行密鑰')
  await click(editor, '登出')
  await editor.getByLabel('帳號').fill('editor')
  await click(editor, '使用通行密鑰')
  await editor.locator('.row').first().click()
  await editor.getByLabel('referee').check()
  await click(editor, '確認指派')
  await visible(editor, '審稿中')
  const reviewer = await newPage(1)
  await signIn(reviewer, 'referee')
  await reviewer.getByLabel('審稿意見').fill('請再說明摘要。')
  await click(reviewer, '送出意見')
  await reviewer.locator('.thread').waitFor()
  await click(editor, '更新')
  await editor.locator('.thread').waitFor()
  await click(editor, '要求修訂')
  await visible(editor, '待修訂')
  await author.reload()
  await click(author, '取回稿件')
  await author.getByLabel('復原檔').setInputFiles(backup)
  await author.getByLabel('復原密碼').fill(password)
  await click(author, '取回稿件與回覆')
  await author.getByPlaceholder('逐項回覆…').fill('第二版補充')
  await click(author, '回覆')
  await author.getByText(/必要 · 待確認/).waitFor()
  await click(author, '撰寫新版')
  await author.getByLabel('文章標題').fill('驗證一棵 Merkle Tree')
  await author.getByLabel(/已檢查內文/).check()
  await click(author, '送回修訂')
  await visible(author, '已修訂')
  await click(editor, '更新')
  await visible(editor, '已修訂')
  await click(editor, '交回重審')
  await visible(editor, '審稿中')
  await click(reviewer, '更新')
  await reviewer.getByText(/必要 · 待確認/).waitFor()
  await click(reviewer, '確認結案')
  await reviewer.getByText(/必要 · 已結案/).waitFor()
  await click(reviewer, '同意本版出刊')
  await reviewer.getByText(/1 位已同意/).waitFor()
  await click(editor, '更新')
  await editor.screenshot({ path: screens + '/editor.png', fullPage: true })
  await click(editor, '核准定稿')
  await visible(editor, '待授權')
  await click(author, '更新進度')
  await author.getByLabel('同意本版授權').selectOption({ label: '本人擁有權利' })
  await author.getByLabel('動畫', { exact: true }).check()
  await author.getByLabel(/使用獨立發表金鑰/).check()
  await author.getByLabel('發表金鑰備份密碼').fill(password)
  const publicationKey = author.waitForEvent('download')
  await click(author, '確認定稿與授權')
  assert.equal((await publicationKey).suggestedFilename(), 'publication-key.json')
  await visible(author, '已授權')
  await click(editor, '更新')
  await click(editor, '立即出刊')
  await visible(editor, '待出刊')
  for (let attempt = 0; attempt < 80; attempt++) {
    if (
      await fetch(root(2) + '/search.json')
        .then((r) => r.text())
        .then((t) => t.includes('Merkle Tree'))
    )
      break
    await wait(250)
  }
  await click(author, '更新進度')
  await click(author, '確認合成地址')
  await visible(author, '更換合成地址')
  await click(editor, '更新')
  await visible(editor, '已出刊')
  await editor.getByText('模擬稿費 v2', { exact: true }).click()
  await editor.getByLabel('評級（逗號分隔）').fill('20,80')
  await click(editor, '模擬領取')
  await editor.getByText(/模擬已領.*50000000/).waitFor()
  await editor.getByText('官方內容工作', { exact: true }).click()
  await click(editor, '建立動畫草案')
  editor.on('dialog', (d) => d.accept())
  await click(editor, '核准本機草案')
  const exported = editor.waitForEvent('download')
  await click(editor, '匯出本機作品')
  const animation = join(tmp, 'animation.html')
  await (await exported).saveAs(animation)
  assert.match(readFileSync(animation, 'utf8'), /@keyframes frame/)
  await click(author, '停止官方動畫')
  await author.getByText('已停止官方改作', { exact: false }).first().waitFor()
  await click(editor, '更新')
  await editor.getByText('作者未開放官方改作').waitFor({ state: 'attached' })
  const reader = await newPage(2, 390)
  await reader.getByLabel('搜尋專欄').fill('雜湊')
  await wait(300)
  await click(reader, '找出相關段落')
  await reader.locator('.citation').first().waitFor()
  await reader.locator('.citation').first().click()
  assert.match(reader.url(), /v1\/index.html#passage-/)
  assert.match(await reader.locator(':target').innerText(), /雜湊/)
  await reader.goBack()
  await reader.getByLabel('搜尋專欄').fill('雜湊')
  await reader.locator('.entry').first().click()
  await reader.locator('.shiki').first().waitFor()
  assert.equal(
    await reader
      .locator('.shiki .line')
      .first()
      .evaluate((l) => getComputedStyle(l).display),
    'inline',
  )
  assert.ok(!(await reader.locator('.katex-html').innerText()).includes('parallel'))
  await reader.screenshot({ path: screens + '/reader.png', fullPage: true })
  const catalog = await newPage(2)
  const live = await fetch(root(2) + '/search.json').then((r) => r.json())
  const first = live.index[0]
  assert.ok(first.date && first.byline)
  const next = { ...first, id: 'a'.repeat(32), root: 'b'.repeat(64), title: '新文章', byline: '新作者' }
  const corrected = { ...first, root: 'c'.repeat(64), title: '更正後', number: 2 }
  await catalog.route('**/search.json', (route) => route.fulfill({ json: live }))
  const refreshList = async (expected: string) => {
    await catalog.getByLabel('搜尋專欄').fill('雜湊')
    await click(catalog, '找出相關段落')
    await visible(catalog, expected)
    await click(catalog, '清除問答')
  }
  live.index = [next, corrected]
  await refreshList('2 篇')
  assert.deepEqual(await catalog.locator('.entry h2').allTextContents(), ['新文章', '更正後'])
  live.index = [next]
  await refreshList('1 篇')
  assert.deepEqual(await catalog.locator('.entry h2').allTextContents(), ['新文章'])
  live.index = []
  await refreshList('0 篇')
  assert.equal(await catalog.locator('.entry').count(), 0)
  await visible(catalog, '還沒有已出刊的文章。')
  const mobile = await newPage(0, 390)
  await visible(mobile, '投稿設定')
  await mobile.screenshot({ path: screens + '/mobile.png', fullPage: true })
  for (const page of [mobile, reader, author, editor])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  assert.deepEqual(errors, [])
  assert.ok(logs.every((x) => ![invite, password, 'Merkle', 'referee'].some((v) => x.includes(v))))
  console.log(
    'Local browser OK: passkey, encrypted recovery, assignment, reply, revision, approval, consent, publication, simulated payment, animation export and cancellation, search, desktop + mobile. No external page requests.',
  )
} catch (e) {
  console.error(errors, logs.slice(-4))
  for (const page of pages) console.error((await page.locator('body').innerText()).slice(-420))
  throw e
} finally {
  await browser.close()
  if (server.exitCode === null) {
    const exited = once(server, 'exit')
    server.kill('SIGTERM')
    await exited
  }
  rmSync(tmp, { recursive: true, force: true })
}
