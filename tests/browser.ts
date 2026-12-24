import { chromium, type Page } from 'playwright'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { unzipSync } from 'fflate'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../packages/store.ts'
import { recipientCheckpoint } from '../packages/recipients.ts'
import { buildSite } from '../packages/publisher.ts'
import { decryptDraft } from '../apps/draft-file.ts'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
delete process.env.TEM_CONTAINER
delete process.env.TEM_JOB_MODE
delete process.env.TEM_MIRROR
delete process.env.TEM_READER_ORIGIN
const p = 24000 + Math.floor(10000 * Math.random())
process.env.PORT = String(p)
mkdirSync('.local', { recursive: true })
const tmp = mkdtempSync(resolve('.local', 'e2e-'))
const db = new Store(tmp)
const password = 'synthetic-sample'
const publicationPassword = 'synthetic-publication'
const draftPassword = 'synthetic-draft-only'
db.manage('editor', 'editor', password)
db.manage('referee', 'reviewer', password)
db.manage('keeper', 'admin', password)
db.manage('steward', 'admin', password)
db.manage('trainee', 'reviewer', password)
const invite = db.invite()
const otherInvite = db.invite()
buildSite(db)
// Simulate an operator restoring stale reader files without rolling back SQLite.
for (const file of ['index.html', 'search.json', 'source.zip', 'offline.zip'])
  writeFileSync(join(tmp, 'site', file), 'WITHDRAWN')
db.close()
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
// Send the first write to the real server, then truncate its response. The
// second attempt must carry exactly the original command and a new nonce.
const retries = new Map<Page, Map<string, { commands: unknown[]; nonces: string[] }>>()
function loseReply(page: Page, action: string) {
  const retry = { commands: [] as unknown[], nonces: [] as string[] }
  if (!retries.has(page)) retries.set(page, new Map())
  retries.get(page)!.set(action, retry)
  return retry
}
const retryText = '未收到完整回應，請以相同內容重試'
const expectedFailures = new Map<Page, number>()
async function writeWithFailedRead(page: Page, submit: string, action: string, status: string) {
  // Let the preceding progress read finish before intercepting the next one.
  await button(page, submit).waitFor()
  const requests: string[] = []
  const observe = (req: import('playwright').Request) => {
    if (req.url().endsWith('/api/message')) requests.push(req.postDataJSON().request.action)
  }
  page.on('request', observe)
  const reads = loseReply(page, 'read')
  await click(page, submit)
  await button(page, '重新讀取進度').waitFor()
  assert.equal(await button(page, submit).count(), 0)
  await click(page, '重新讀取進度')
  await visible(page, status)
  page.off('request', observe)
  assert.deepEqual(requests, [action, 'read', 'read'])
  assert.notEqual(reads.nonces[0], reads.nonces[1])
}
async function newPage(n: number, width = 1360) {
  const page = await browser.newPage({ viewport: { width, height: 925 } })
  pages.push(page)
  page.setDefaultTimeout(6500)
  page.on('pageerror', (e) => errors.push(e.name + ' ' + e.message + ' ' + e.stack?.slice(0, 300)))
  page.on('console', (m) => {
    const status = expectedFailures.get(page)
    if (status && m.location().url.startsWith(root(1) + '/api/') && m.text().includes(String(status))) return
    if (m.type() === 'error') errors.push(m.text().slice(0, 200))
  })
  await page.route('**/*', async (route) => {
    const req = route.request()
    if (![0, 1, 2].some((i) => req.url().startsWith(root(i) + '/'))) {
      errors.push('External request')
      return route.abort()
    }
    if (
      n === 0 &&
      [password, publicationPassword, draftPassword].some((secret) => req.postData()?.includes(secret))
    )
      errors.push('Local passphrase sent')
    if (n === 0 && req.url().endsWith('/api/message') && req.postData()?.includes(invite))
      errors.push('Grant sent with manuscript')
    if (n === 0 && req.url().endsWith('/api/issue') && req.postData()?.includes('Merkle'))
      errors.push('Manuscript sent to issuer')
    if (req.url().endsWith('/api/message')) {
      const message = req.postDataJSON()
      const action = (message.request ?? message).action
      if (action === 'consent') {
        for (const control of [
          page.getByLabel('同意本版授權'),
          page.getByLabel('動畫', { exact: true }),
          page.getByLabel(/使用獨立發表金鑰/),
          page.getByLabel('發表金鑰備份密碼'),
          button(page, '確認定稿與授權'),
        ]) {
          if (!(await control.isDisabled())) errors.push('Editable consent during signing')
        }
      }
      if (action === 'comment') {
        if (
          !(await page.getByLabel('審稿意見').isDisabled()) ||
          !(await button(page, '送出意見').isDisabled())
        )
          errors.push('Editable pending comment')
        const clearQuote = button(page, '清除')
        if ((await clearQuote.count()) && !(await clearQuote.isDisabled()))
          errors.push('Editable pending quote')
      }
      if (
        action === 'reply' &&
        (!(await page.getByPlaceholder('逐項回覆…').first().isDisabled()) ||
          !(await button(page, '回覆').first().isDisabled()))
      )
        errors.push('Editable pending reply')
    }
    if (req.url().endsWith('/api/message')) {
      const envelope = req.postDataJSON()
      const cmd = envelope.request ?? envelope
      const retry = retries.get(page)?.get(cmd.action)
      if (retry) {
        retry.commands.push(cmd)
        retry.nonces.push(envelope.nonce)
        const attempt = retry.commands.length
        if (
          attempt === 1 ||
          (cmd.action === 'submit' && attempt <= 4) ||
          (cmd.action === 'comment' && attempt <= 4)
        ) {
          const result = await route.fetch()
          if (!result.ok()) errors.push('Ambiguous write failed before response')
          if (cmd.action === 'comment') {
            const ack = await result.json()
            const wrong = [
              {},
              { ...ack, id: '0'.repeat(32) },
              { ...ack, op: '0'.repeat(32) },
              { ok: true, id: cmd.id, op: cmd.op, status: '審稿中', version: cmd.version + 1 },
            ]
            return route.fulfill({ status: 200, json: wrong[attempt - 1] })
          }
          if (cmd.action === 'submit') {
            if (
              !(await page.getByLabel('文章標題').isDisabled()) ||
              !(await button(page, '載入範例').isDisabled()) ||
              (await page.locator('.cm-content').isEditable())
            )
              errors.push('Draft editable during submission')
          }
          if (cmd.action === 'revise') {
            return route.fulfill({ status: 200, json: { ok: true, id: cmd.id, version: cmd.version + 1 } })
          }
          if (cmd.action === 'submit' && attempt <= 3) {
            const wrong = [
              {},
              { ok: true, id: cmd.id, seq: 1 },
              { ok: true, duplicate: true, id: '0'.repeat(32) },
            ]
            return route.fulfill({ status: 200, json: wrong[attempt - 1] })
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{' })
        }
        retries.get(page)!.delete(cmd.action)
      }
    }
    return route.continue()
  })
  await page.goto(root(n) + (n === 0 ? '#lab' : ''))
  return page
}
async function saveDraft(page: Page, path: string) {
  await page.getByText('離線草稿', { exact: true }).click()
  await page.getByLabel('草稿密碼').fill(draftPassword)
  const download = page.waitForEvent('download')
  await click(page, '下載加密草稿')
  const file = await download
  assert.equal(file.suggestedFilename(), 'tem-draft.temdraft')
  await file.saveAs(path)
  await visible(page, '已下載加密草稿，請另存密碼。')
  assert.equal(await page.getByLabel('草稿密碼').inputValue(), '')
}
async function loadDraft(page: Page, path: string, secret = draftPassword) {
  const input = page.getByLabel('加密草稿檔')
  if (!(await input.isVisible()))
    await page
      .locator('summary')
      .filter({ hasText: /^(離線草稿|匯入修訂草稿)$/ })
      .click()
  await input.setInputFiles(path)
  await page.getByLabel('草稿密碼').fill(secret)
  await click(page, '匯入草稿')
}
const importedDraft = '已匯入本機草稿，請重新核對內容與投稿設定。'
async function checkLocalDraft(path: string) {
  const page = await newPage(0, 390)
  const requests: string[] = []
  page.on('request', (r) => requests.push(r.url()))
  await page.context().setOffline(true)
  await loadDraft(page, path)
  await visible(page, importedDraft)
  const title = page.getByLabel('文章標題')
  assert.equal(await title.inputValue(), '待續新稿')
  assert.equal(await page.getByLabel('AI 使用說明').inputValue(), '合成範例 · 僅供本機試驗')
  assert.equal(await page.getByLabel('主題標籤').inputValue(), 'Ethereum,Merkle Tree')
  assert.equal(await page.getByLabel('稿費意向').inputValue(), '領取')
  assert.equal(await page.getByLabel('一次性投稿額度').inputValue(), '')
  assert.ok(await button(page, '建立並下載復原包').isVisible())
  assert.ok(await button(page, '送出投稿').isDisabled())
  const copy = join(tmp, 'offline-copy.temdraft')
  await saveDraft(page, copy)
  const read = (name: string) => decryptDraft(new Blob([readFileSync(name)]), draftPassword, null)
  assert.deepEqual(await read(copy), await read(path))
  await title.fill('保留本機內容')
  await page.locator('.cm-content').press('Control+Home')
  await page.keyboard.insertText('PRIVATE_BEFORE_LOAD')
  await page.getByLabel(/已檢查內文/).check()
  await loadDraft(page, path, 'incorrect-password')
  await visible(page, '無法解開草稿，請核對檔案及草稿密碼')
  assert.equal(await title.inputValue(), '保留本機內容')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  const dialog = page.waitForEvent('dialog')
  await Promise.all([loadDraft(page, path), dialog.then((d) => d.dismiss())])
  assert.equal(await title.inputValue(), '保留本機內容')
  assert.ok(await page.getByLabel(/已檢查內文/).isChecked())
  page.once('dialog', (d) => d.accept())
  await loadDraft(page, path)
  await visible(page, importedDraft)
  assert.equal(await title.inputValue(), '待續新稿')
  assert.ok(!(await page.getByLabel(/已檢查內文/).isChecked()))
  await page.locator('.cm-content').press('ControlOrMeta+z')
  assert.doesNotMatch(await page.locator('.cm-content').innerText(), /PRIVATE_BEFORE_LOAD/)
  assert.deepEqual(requests, [])
  await page.close()
}
async function checkPrevious(page: Page, action: string) {
  await button(page, action).waitFor()
  await page.getByLabel('稿件版本').selectOption('1')
  assert.equal(await button(page, action).count(), 0)
  await click(page, '回到最新版')
  assert.equal(await page.getByLabel('稿件版本').inputValue(), '2')
}
async function checkReplyDraft(page: Page) {
  const reply = page.getByPlaceholder('逐項回覆…')
  await reply.fill('切換後繼續撰寫')
  await click(page, '已結案')
  assert.equal(await reply.count(), 0)
  await click(page, '全部')
  assert.equal(await reply.inputValue(), '切換後繼續撰寫')
  await checkPrevious(page, '回覆')
  assert.equal(await reply.inputValue(), '切換後繼續撰寫')
  await reply.clear()
}
async function stallDeviceModel(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(globalThis, 'LanguageModel', {
      configurable: true,
      value: {
        availability: async () => 'available',
        create: async () => ({
          prompt: (input: string) =>
            new Promise<string>((finish) => {
              const { question, candidates } = JSON.parse(input.slice(input.indexOf('\n') + 1))
              document.body.dataset.question = question
              document.body.dataset.candidates = JSON.stringify(candidates)
              document.addEventListener(
                'finish-model',
                (e) => finish((e as CustomEvent<string>).detail ?? '[0]'),
                { once: true },
              )
              document.body.dataset.model = 'waiting'
            }),
          destroy: () => {
            document.body.dataset.model = 'finished'
          },
        }),
      },
    })
  })
}
async function cancelMediaSelection(page: Page) {
  await stallDeviceModel(page)
  const draft = page.getByRole('list', { name: '出場順序' })
  await draft.waitFor()
  const before = await draft.innerText()
  let writes = 0
  const observe = (req: import('playwright').Request) => {
    if (req.url().endsWith('/api/message') && req.postDataJSON().action === 'selectMedia') writes++
  }
  page.on('request', observe)
  await click(page, '使用裝置端 AI 選段')
  await page.locator('body[data-model="waiting"]').waitFor()
  await click(page, '取消選段')
  await visible(page, '已取消選段，保留原草案')
  assert.equal(await page.locator('body').getAttribute('data-model'), 'finished')
  assert.ok(await button(page, '登出').isEnabled())
  assert.ok(await button(page, '稿件清單').isEnabled())
  await page.evaluate(() => document.dispatchEvent(new Event('finish-model')))
  const refreshed = page.waitForResponse('**/api/message')
  await click(page, '更新')
  await refreshed
  await page.locator('.toast').waitFor({ state: 'hidden' })
  assert.equal(await draft.innerText(), before)
  assert.equal(writes, 0)
  page.off('request', observe)
}
async function arrangeScenes(page: Page) {
  const list = page.getByRole('list', { name: '出場順序' })
  const captions = list.locator('li p')
  assert.equal(await captions.count(), 6)
  const later = '實際的 Merkle Tree 還需要區分葉節點與內部節點。'
  assert.ok(!(await list.innerText()).includes(later))
  await page.getByText('從全文加入片段', { exact: true }).click()
  await page.getByLabel('搜尋原文片段').fill('還需要區分')
  assert.ok(await button(page, '加入草案').isDisabled())
  await click(page, '移除第 6 段')
  await visible(page, '動畫 · 待核准 · 草案 2')
  const retry = loseReply(page, 'selectMedia')
  await click(page, '加入草案')
  await visible(page, retryText)
  await click(page, '加入草案')
  await visible(page, '動畫 · 待核准 · 草案 3')
  assert.deepEqual(retry.commands[0], retry.commands[1])
  assert.ok(!JSON.stringify(retry.commands).includes('還需要區分'))
  assert.equal(await captions.last().textContent(), later)
  await click(page, '上移第 6 段')
  await visible(page, '動畫 · 待核准 · 草案 4')
  assert.equal(await captions.nth(4).textContent(), later)
  const link = list.locator('a').nth(4)
  const url = new URL((await link.getAttribute('href'))!)
  assert.equal(url.origin, 'http://localhost:' + (p + 2))
  assert.match(url.href, /\/v1\/index.html#passage-\d+$/)
  const opened = page.waitForEvent('popup')
  await link.click()
  const reader = await opened
  reader.setDefaultTimeout(5000)
  assert.equal(reader.url(), url.href)
  assert.ok((await reader.locator(':target').innerText()).includes(later))
  await reader.close()
  await page.getByText('從全文加入片段', { exact: true }).click()
  // A device may narrow the reordered list. Matching indices must still
  // carry their own anchors through approval and export.
  await page.evaluate(() => {
    delete document.body.dataset.model
  })
  await click(page, '使用裝置端 AI 選段')
  await page.locator('body[data-model="waiting"]').waitFor()
  const choices = JSON.parse((await page.locator('body').getAttribute('data-candidates'))!)
  assert.equal(choices[4], later)
  await page.evaluate(() => document.dispatchEvent(new CustomEvent('finish-model', { detail: '[4,0]' })))
  await visible(page, '動畫 · 待核准 · 草案 5')
  assert.deepEqual(await captions.allTextContents(), [later, choices[0]])
  return { path: url.pathname + url.hash, later }
}

async function checkPlayer(file: string, later: string) {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    reducedMotion: 'no-preference',
  })
  page.setDefaultTimeout(4000)
  const url = pathToFileURL(file).href
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('request', (req) => {
    if (req.url() !== url) errors.push('Unexpected player request')
  })
  await page.context().setOffline(true)
  await page.clock.install()
  await page.goto(url)
  const caption = page.locator('li:visible p')
  await click(page, '暫停')
  await page.clock.fastForward(6100)
  assert.equal(await caption.textContent(), '驗證一棵 Merkle Tree')
  await click(page, '下一張')
  assert.equal(await caption.textContent(), later)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
  await page.screenshot({ path: screens + '/presentation.png', animations: 'disabled', fullPage: true })
  await click(page, '下一張')
  assert.ok(await button(page, '下一張').isDisabled())
  await click(page, '重播')
  assert.equal(await caption.textContent(), '驗證一棵 Merkle Tree')
  await page.clock.fastForward(6100)
  assert.equal(await caption.textContent(), later)
  await click(page, '上一張')
  assert.equal(await caption.textContent(), '驗證一棵 Merkle Tree')
  await page.getByText('刊出版與摘錄出處').click()
  assert.match(await page.locator('footer').innerText(), /v1\/index.html#passage-/)
  await click(page, '逐字稿')
  assert.equal(await caption.count(), 3)
  await click(page, '返回字卡')
  assert.ok(await button(page, '播放').isVisible())
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.locator('nav').waitFor({ state: 'hidden' })
  assert.equal(await caption.count(), 3)
  await page.close()

  const plain = await browser.newPage({ javaScriptEnabled: false })
  await plain.context().setOffline(true)
  await plain.goto(url)
  assert.equal(await plain.locator('li:visible').count(), 3)
  assert.ok(await plain.locator('nav').isHidden())
  await plain.close()
}

async function cancelDeviceSearch(page: Page) {
  await stallDeviceModel(page)
  const answers = page.locator('#answers')
  const saved = await answers.innerText()
  const query = page.getByLabel('搜尋專欄')
  await page.locator('#local-ai').check()
  await query.fill('葉節點')
  await click(page, '找出相關段落')
  await page.locator('body[data-model="waiting"]').waitFor()
  await visible(page, '正在核對本機模型…')
  await query.fill('Merkle')
  assert.equal(await answers.innerText(), saved)
  // The session must already be gone while the model is still blocked.
  assert.equal(await page.locator('body').getAttribute('data-model'), 'finished')
  await page.evaluate(() => document.dispatchEvent(new Event('finish-model')))
  assert.equal(await answers.innerText(), saved)
  assert.equal(await button(page, '清除問答').isVisible(), !!saved)
}
async function clearBeforeIndexRefresh(page: Page) {
  const query = page.getByLabel('搜尋專欄')
  const answers = page.locator('#answers')
  await page.locator('#local-ai').uncheck()
  await query.fill('雜湊')
  await click(page, '找出相關段落')
  await answers.locator('.citation').first().waitFor()

  // Hold the clear action's refresh until the next question has been answered.
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    '**/search.json',
    async (route) => {
      await blocked
      await route.fallback()
    },
    { times: 1 },
  )
  try {
    const refreshing = page.waitForRequest('**/search.json')
    await click(page, '清除問答')
    await refreshing
    assert.equal(await answers.textContent(), '')
    assert.ok(await button(page, '清除問答').isHidden())
    await page.locator('#local-ai').check()
    await query.fill('Merkle')
    await click(page, '找出相關段落')
    await page.locator('body[data-model="waiting"]').waitFor()
    assert.equal((await page.locator('body').getAttribute('data-question'))?.trim(), 'merkle')
    await page.evaluate(() => document.dispatchEvent(new Event('finish-model')))
    await visible(page, '裝置端 AI 選文 · 請核對原文')
    const late = page.waitForResponse('**/search.json')
    release()
    await late
    assert.deepEqual(await answers.locator('h3').allTextContents(), ['Merkle'])
  } finally {
    release()
  }
}
async function compareTopics(page: Page) {
  const entries = page.locator('.entry')
  const query = page.getByLabel('搜尋專欄')
  const sample = (ch: string, title: string, tags: string[], texts: string[]) => ({
    id: ch.repeat(32),
    number: 2,
    root: ch.repeat(64),
    date: '2026-12-13',
    byline: '匿名',
    title,
    tags,
    paragraphs: texts.map((text, i) => ({ text, anchor: 'passage-' + (i + 1) })),
  })
  const glossary = [{ from: 'Data Availability', to: '資料可用性', aliases: ['DA'] }]
  const term = sample(
    'a',
    '認識資料可用性',
    [],
    Array(15).fill('資料可用性關心的是，其他節點能否取得驗證所需的資料。'),
  )
  const broad = sample(
    'b',
    '從資料取樣開始',
    ['EIP-4844'],
    [
      '前言',
      '如果只有區塊的承諾，節點要如何確認資料確實可取得？我們從 Data Availability 談起，再看 EIP-4844。',
      '讀者測試 <img src=invalid>',
    ],
  )
  const titleOnly = sample('c', '交易費用', ['EIP-4844'], ['無關的段落'])
  const live = { index: [term, titleOnly, broad], glossary }
  const requests: string[] = []
  page.on('request', (req) => requests.push(req.url()))
  await page.route('**/search.json', (route) => route.fulfill({ json: live }))
  await query.fill('DA EIP-4844')
  await visible(page, '題材比對')
  assert.equal(await entries.count(), 3)
  assert.equal(await entries.first().locator('h2').innerText(), broad.title)
  assert.equal(await entries.first().locator('mark').innerText(), 'Data Availability')
  assert.match((await entries.first().getAttribute('href'))!, /\/v2\/index.html#passage-2$/)
  assert.match(await entries.filter({ hasText: titleOnly.title }).innerText(), /僅標題或標籤符合/)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  await page.screenshot({ path: screens + '/topics.png', fullPage: true })
  await click(page, '找出相關段落')
  const quotes = page.locator('.citation')
  await quotes.first().waitFor()
  assert.match(await quotes.nth(0).innerText(), /Data Availability.*從資料取樣開始/)
  assert.match(await quotes.nth(1).innerText(), /認識資料可用性/)
  assert.equal(await quotes.filter({ hasText: titleOnly.title }).count(), 0)
  await query.fill('讀者測試')
  await entries.locator('.topic-passage').filter({ hasText: '<img src=invalid>' }).waitFor()
  assert.equal(await entries.locator('img').count(), 0)
  // The glossary can change without a single article root changing.
  await stallDeviceModel(page)
  await page.locator('#local-ai').check()
  await query.fill('DA')
  await click(page, '找出相關段落')
  await page.locator('body[data-model="waiting"]').waitFor()
  const options: string[] = JSON.parse((await page.locator('body').getAttribute('data-candidates'))!)
  assert.equal(options.length, 12)
  assert.ok(options[1].includes('Data Availability'))
  assert.ok(options.every((s) => !s.includes('無關的段落')))
  live.glossary = []
  await page.evaluate(() => document.dispatchEvent(new Event('finish-model')))
  await visible(page, '文章或詞典已更新，請重新搜尋。')
  assert.equal(await quotes.count(), 0)
  assert.equal(await entries.count(), 0)
  await query.fill('NoMatchTechnicalTopic')
  await click(page, '找出相關段落')
  await visible(page, '公開文章沒有足夠的相關資料。')
  assert.equal(await page.locator('body').getAttribute('data-model'), 'finished')
  assert.ok(requests.length && requests.every((url) => url === root(2) + '/search.json'))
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
  for (const file of ['index.html', 'search.json', 'source.zip', 'offline.zip']) {
    const response = await fetch(root(2) + '/' + file)
    assert.ok(response.ok)
    assert.notEqual(
      Buffer.from(await response.arrayBuffer())
        .subarray(0, 9)
        .toString(),
      'WITHDRAWN',
    )
  }
  assert.ok((await fetch(root(2) + '/feed.xml').then((r) => r.text())).includes(root(2)))
  const author = await newPage(0)
  await visible(author, '投稿設定')
  await author.screenshot({ path: screens + '/author.png', fullPage: true })
  await click(author, '載入範例')
  await author.getByLabel('AI 使用說明').fill('hidden@example.org')
  await author.getByLabel('AI 使用揭露').selectOption('未使用')
  assert.equal(await author.getByLabel('AI 使用說明').count(), 0)
  await click(author, '預覽')
  await author.locator('.katex').first().waitFor()
  await author.getByLabel('本機加密密碼').fill(password)
  const dl = author.waitForEvent('download')
  await click(author, '建立並下載復原包')
  const backup = join(tmp, 'recovery.json')
  await (await dl).saveAs(backup)
  assert.ok(!readFileSync(backup, 'utf8').includes('secret'))
  await author.getByLabel('已保存復原包及密碼').check()
  assert.ok(await button(author, '送出投稿').isDisabled())
  await author.getByLabel('一次性投稿額度').fill(invite)
  await click(author, '預先領取額度')
  await visible(author, '額度已就緒')
  await author.getByLabel(/已檢查內文/).check()
  await click(author, '撰寫')
  const submitRetry = loseReply(author, 'submit')
  for (let i = 0; i < 4; i++) {
    await click(author, '送出投稿')
    await visible(author, retryText)
    assert.deepEqual([...errors], [])
    assert.equal(await author.getByLabel('文章標題').inputValue(), '用一棵樹驗證整份名單')
    await visible(author, '額度已就緒')
    assert.equal(await author.getByLabel('一次性投稿額度').count(), 0)
    await author.getByLabel('關閉').click()
  }
  await click(author, '送出投稿')
  await visible(author, '待分派')
  const sent = (submitRetry.commands[0] as { data: { draft: { ai: string; explanation: string } } }).data
    .draft
  assert.equal(sent.ai, '未使用')
  assert.equal(sent.explanation, '')
  assert.equal(submitRetry.commands.length, 5)
  for (const cmd of submitRetry.commands) assert.deepEqual(cmd, submitRetry.commands[0])
  assert.equal(new Set(submitRetry.nonces).size, 5)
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
  await click(editor, '稿件清單')
  const staffQuery = editor.getByPlaceholder('搜尋標題')
  const staffFilter = editor.getByLabel('狀態', { exact: true })
  await staffQuery.fill('名單')
  await staffFilter.selectOption('Submitted')
  await editor.locator('.row').first().click()
  await visible(editor, '揭露與權利資料')
  await click(editor, '登出')
  await editor.getByLabel('帳號').fill('editor')
  await click(editor, '使用通行密鑰')
  assert.equal(await staffQuery.inputValue(), '')
  assert.equal(await staffFilter.inputValue(), '')
  await editor.locator('.row').first().click()
  await editor.getByLabel('referee').check()
  await click(editor, '確認指派')
  await visible(editor, '審稿中')
  const reviewer = await newPage(1)
  await signIn(reviewer, 'referee')
  const revokedTab = await newPage(1)
  await signIn(revokedTab, 'referee')
  await revokedTab.getByLabel('審稿意見').fill('撤銷時的私有草稿')
  await editor.getByText('指派與移除審稿人', { exact: true }).click()
  await editor.getByLabel('referee').uncheck()
  await click(editor, '撤銷指派')
  const vacant = editor.getByText('尚未指派審稿人，無法核准定稿。')
  await vacant.waitFor()
  assert.ok(await button(editor, '核准定稿').isDisabled())
  expectedFailures.set(revokedTab, 404)
  await click(revokedTab, '送出意見')
  await visible(revokedTab, '無法再讀取這篇稿件')
  expectedFailures.delete(revokedTab)
  assert.equal(await revokedTab.getByLabel('審稿意見').count(), 0)
  assert.equal(await revokedTab.locator('.prose, .row').count(), 0)
  await click(reviewer, '更新')
  await visible(reviewer, '沒有符合的稿件')
  assert.equal(await reviewer.locator('.prose').count(), 0)
  await editor.getByLabel('referee').check()
  await click(editor, '確認指派')
  await vacant.waitFor({ state: 'detached' })
  await click(reviewer, '更新')
  await reviewer.locator('.row').first().click()
  await visible(reviewer, '揭露與權利資料')
  const quote = await reviewer
    .locator('.prose p')
    .first()
    .evaluate((p) => {
      const range = document.createRange()
      range.selectNodeContents(p)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
      p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      return range.toString()
    })
  await reviewer.locator('form blockquote').waitFor()
  await reviewer.getByLabel('審稿意見').fill('請再說明摘要。')
  const failRefresh = async (path: string) => {
    expectedFailures.set(reviewer, 503)
    await reviewer.route('**/api/' + path, (route) => route.fulfill({ status: 503, json: {} }), { times: 1 })
    await click(reviewer, '更新')
    await visible(reviewer, '伺服器回應異常')
    expectedFailures.delete(reviewer)
  }
  await failRefresh('overview')
  assert.equal(await reviewer.getByLabel('審稿意見').inputValue(), '請再說明摘要。')
  assert.ok((await reviewer.locator('form blockquote').textContent())?.includes(quote.trim()))
  await click(reviewer, '送出意見')
  await reviewer.locator('.thread').waitFor()
  assert.ok(await button(reviewer, '確認結案').isDisabled())
  const replyDraft = reviewer.getByPlaceholder('逐項回覆…')
  await replyDraft.fill('未送出的回覆')
  await failRefresh('message')
  assert.equal(await replyDraft.inputValue(), '未送出的回覆')
  await replyDraft.clear()
  await click(editor, '更新')
  await editor.locator('.thread').waitFor()
  await click(editor, '要求修訂')
  await visible(editor, '待修訂')
  await author.reload()
  async function recover(page: Page, path = backup, status = '待修訂') {
    await click(page, '取回稿件')
    await page.getByLabel('復原檔').setInputFiles(path)
    await page.getByLabel('復原密碼').fill(password)
    await click(page, '取回稿件與回覆')
    await visible(page, status)
  }
  await recover(author)
  const second = await newPage(0)
  await second.getByLabel('曾在其他地方發表').check()
  await second.getByLabel('非識別性說明').fill('本機既刊來源')
  await click(second, '載入範例')
  assert.ok(await second.getByLabel('曾在其他地方發表').isChecked())
  assert.equal(await second.getByLabel('非識別性說明').inputValue(), '本機既刊來源')
  await second.getByLabel('曾在其他地方發表').uncheck()
  await second.getByLabel('文章標題').fill('待續新稿')
  await second.getByLabel('本機加密密碼').fill(password)
  const more = second.waitForEvent('download')
  await click(second, '建立並下載復原包')
  const secondBackup = join(tmp, 'second.json')
  await (await more).saveAs(secondBackup)
  await second.getByLabel('已保存復原包及密碼').check()
  await second.getByLabel('一次性投稿額度').fill(otherInvite)
  await click(second, '預先領取額度')
  await visible(second, '額度已就緒')
  const newDraft = join(tmp, 'new.temdraft')
  await saveDraft(second, newDraft)
  const data = await decryptDraft(new Blob([readFileSync(newDraft)]), draftPassword, null)
  assert.equal(data.base, null)
  assert.ok(!JSON.stringify(data).includes(otherInvite))
  await checkLocalDraft(newDraft)
  await recover(second)
  await click(second, '撰寫新版')
  await second.getByLabel('文章標題').fill('另一頁的修訂')
  await second.locator('.cm-content').press('Control+Home')
  await second.keyboard.insertText('PRIVATE_REVISION_ONLY\n')
  await click(second, '回到審稿進度')
  await click(author, '撰寫新版')
  await author.getByLabel('文章標題').fill('驗證一棵 Merkle Tree')
  await author.locator('.cm-content').press('Control+Home')
  await author.keyboard.insertText('🌲 新的摘要。leaf\n\n![圖例](assets/image-1.png)\n\n')
  await author.locator('input[accept*="image/jpeg"]').setInputFiles({
    name: 'editor.png',
    mimeType: 'image/png',
    buffer: await author.screenshot({ clip: { x: 0, y: 0, width: 10, height: 10 } }),
  })
  const credit = author.getByLabel('image-1.png 來源及表彰')
  await credit.fill('合成插圖')
  const withImage = join(tmp, 'illustrated.temdraft')
  await saveDraft(author, withImage)
  await author.reload()
  await recover(author)
  await loadDraft(author, withImage)
  await visible(author, importedDraft)
  assert.equal(await credit.inputValue(), '合成插圖')
  await click(author, '預覽')
  const images = author.locator('.prose img')
  await images.nth(1).waitFor()
  const urls = await images.evaluateAll(async (list) =>
    Promise.all(
      list.map(async (item) => {
        const img = item as HTMLImageElement
        await img.decode()
        return img.src
      }),
    ),
  )
  assert.match(urls[0], /^blob:/)
  assert.equal(urls[0], urls[1])
  await click(author, '撰寫')
  await click(author, '回到審稿進度')
  let messages = 0
  author.on('request', (req) => {
    if (req.url().endsWith('/api/message')) messages++
  })
  const rejected = '請檢查欄位與身分資訊，內容尚未送出'
  await author.getByPlaceholder('逐項回覆…').fill('hidden@example.org')
  await click(author, '回覆')
  await visible(author, rejected)
  await author.getByLabel('關閉').click()
  await author.getByText('提議新譯名', { exact: true }).click()
  await author.getByLabel('原詞').fill('leaf')
  await author.getByLabel('推薦譯名').fill('葉節點')
  await author.getByLabel('使用情境').fill('二元樹結構')
  await author.getByLabel('同義詞，以逗號分隔').fill('末端節點')
  const exception = author.getByLabel('例外，以逗號分隔')
  await exception.fill('0x' + 'd'.repeat(40))
  await click(author, '交給編輯審核')
  await visible(author, rejected)
  assert.equal(messages, 0)
  await exception.fill('植物名稱')
  await click(author, '交給編輯審核')
  await author
    .getByText(/已提議詞條/)
    .first()
    .waitFor()
  assert.ok(messages > 0)
  await click(editor, '稿件清單')
  await click(editor, '更新')
  const proposal = editor
    .locator('div')
    .filter({ has: button(editor, '核准譯名') })
    .last()
  await proposal.getByText(/語言.*zh-TW/).waitFor()
  await proposal.getByText(/同義詞.*末端節點/).waitFor()
  await proposal.getByText(/例外.*植物名稱/).waitFor()
  await click(editor, '核准譯名')
  await button(editor, '回復上一版').waitFor()
  await author.getByPlaceholder('逐項回覆…').fill('第二版補充')
  await writeWithFailedRead(author, '回覆', 'reply', '待修訂')
  await author.getByText(/必要 · 待確認/).waitFor()
  assert.equal(await author.getByPlaceholder('逐項回覆…').inputValue(), '')
  await click(author, '繼續修訂')
  assert.equal(await author.getByLabel('文章標題').inputValue(), '驗證一棵 Merkle Tree')
  assert.equal(await credit.inputValue(), '合成插圖')
  assert.match(await author.locator('.cm-content').innerText(), /新的摘要/)
  const check = author.locator('.checks p').filter({ hasText: 'leaf → 葉節點' })
  await check.waitFor({ state: 'attached' })
  await click(editor, '回復上一版')
  await editor.getByText('尚無提案').waitFor()
  await author.locator('.checks summary').filter({ hasText: '用詞檢查' }).click()
  await click(author, '更新詞典')
  await visible(author, '詞典已更新')
  await check.waitFor({ state: 'detached' })
  assert.equal(await credit.inputValue(), '合成插圖')
  assert.match(await author.locator('.cm-content').innerText(), /leaf/)
  await editor.locator('.row').first().click()
  await author.getByLabel(/已檢查內文/).check()
  await writeWithFailedRead(author, '送回修訂', 'revise', '已修訂')
  await checkReplyDraft(author)
  await click(second, '更新進度')
  await click(second, '檢視以第 1 版為基礎的草稿')
  assert.equal(await second.getByLabel('文章標題').inputValue(), '另一頁的修訂')
  assert.ok(await button(second, '送回修訂').isDisabled())
  assert.match(await second.locator('.cm-content').innerText(), /PRIVATE_REVISION_ONLY/)
  await click(second, '回到未送出的新稿')
  const parked = second.locator('.cm-content')
  const parkedText = await parked.innerText()
  assert.doesNotMatch(parkedText, /PRIVATE_REVISION_ONLY/)
  await parked.press('ControlOrMeta+z')
  assert.equal(await parked.innerText(), parkedText)
  assert.equal(await second.getByLabel('文章標題').inputValue(), '待續新稿')
  await visible(second, '額度已就緒')
  assert.ok(await second.getByLabel('已保存復原包及密碼').isChecked())
  await click(editor, '更新')
  await visible(editor, '已修訂')
  await click(editor, '交回重審')
  await visible(editor, '審稿中')
  await click(reviewer, '更新')
  await reviewer.getByText(/必要 · 待確認/).waitFor()
  await checkReplyDraft(reviewer)
  await click(reviewer, '定位引文')
  assert.equal(await reviewer.evaluate(() => window.getSelection()?.toString()), quote)
  await click(reviewer, '確認結案')
  await reviewer.getByText(/必要 · 已結案/).waitFor()
  const commentRetry = loseReply(reviewer, 'comment')
  await reviewer.getByLabel('僅內部').check()
  await reviewer.getByLabel('審稿意見').fill('只應出現一次')
  for (let i = 0; i < 4; i++) {
    await click(reviewer, '送出意見')
    await visible(reviewer, retryText)
    assert.equal(await reviewer.getByLabel('審稿意見').inputValue(), '只應出現一次')
  }
  await reviewer.route('**/api/overview', (route) => route.fulfill({ json: {} }), { times: 1 })
  await click(reviewer, '送出意見')
  await visible(reviewer, '原操作已完成。讀取進度失敗，請按「更新」重試。')
  assert.equal(await reviewer.getByLabel('審稿意見').inputValue(), '')
  await click(reviewer, '更新')
  await reviewer.locator('.thread').filter({ hasText: '只應出現一次' }).waitFor()
  assert.equal(commentRetry.commands.length, 5)
  for (const cmd of commentRetry.commands) assert.deepEqual(cmd, commentRetry.commands[0])
  await checkPrevious(reviewer, '同意本版出刊')
  await click(reviewer, '同意本版出刊')
  await reviewer.getByText(/1 位已同意/).waitFor()
  await click(reviewer, '差異')
  await reviewer.locator('.delta .add').first().waitFor()
  // Substitute two maximally sized Markdown strings in this tab's preview only.
  await reviewer.route(
    '**/api/message',
    async (route) => {
      const response = await route.fetch()
      const row = await response.json()
      row.history.at(-1).markdown = 'a\n'.repeat(60000)
      row.revision.markdown = 'b\n'.repeat(60000)
      await route.fulfill({ json: row })
    },
    { times: 1 },
  )
  await click(reviewer, '更新')
  await visible(reviewer, '差異較大，已停止逐行比對。可展開兩版原文核對。')
  assert.ok((await reviewer.locator('.delta').first().textContent())?.includes('a\n'.repeat(60000)))
  assert.ok((await reviewer.locator('.delta').last().textContent())?.includes('b\n'.repeat(60000)))
  await reviewer.getByLabel('審稿意見').pressSequentially('仍可輸入意見')
  assert.equal(await reviewer.getByLabel('審稿意見').inputValue(), '仍可輸入意見')
  await click(editor, '更新')
  await editor.screenshot({ path: screens + '/editor.png', fullPage: true })
  await checkPrevious(editor, '核准定稿')
  await click(editor, '核准定稿')
  await visible(editor, '待授權')
  await click(author, '更新進度')
  await checkPrevious(author, '確認定稿與授權')
  await author.getByLabel('同意本版授權').selectOption({ label: '本人擁有權利' })
  await author.getByLabel('動畫', { exact: true }).check()
  await author.getByLabel(/使用獨立發表金鑰/).check()
  await author.getByText('金鑰與撤回', { exact: true }).click()
  const rotationField = author.getByLabel('新復原密碼')
  const publicationField = author.getByLabel('發表金鑰備份密碼')
  await rotationField.fill(password)
  assert.equal(await publicationField.inputValue(), '')
  await publicationField.fill(publicationPassword)
  assert.equal(await rotationField.inputValue(), password)
  const consentRetry = loseReply(author, 'consent')
  const downloads: string[] = []
  author.on('download', (download) => downloads.push(download.suggestedFilename()))
  const publicationKey = author.waitForEvent('download')
  await click(author, '確認定稿與授權')
  assert.equal((await publicationKey).suggestedFilename(), 'publication-key.json')
  await visible(author, retryText)
  await writeWithFailedRead(author, '確認定稿與授權', 'consent', '已授權')
  assert.deepEqual(downloads, ['publication-key.json'])
  assert.deepEqual(consentRetry.commands[0], consentRetry.commands[1])
  assert.notEqual(consentRetry.nonces[0], consentRetry.nonces[1])
  await click(editor, '更新')
  await click(editor, '立即出刊')
  // An immediate release may advance before the desk's status read returns.
  await editor
    .locator('.heading .pill')
    .filter({ hasText: /^(待出刊|出刊中|已出刊)$/ })
    .waitFor()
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
  await writeWithFailedRead(author, '確認合成地址', 'recipient', '更換合成地址')
  await click(editor, '更新')
  await visible(editor, '已出刊')
  await editor.getByText('模擬稿費 v2', { exact: true }).click()
  await editor.getByLabel('評級（逗號分隔）').fill('20,80')
  await click(editor, '模擬領取')
  const simulation = editor.getByText(/模擬已領.*50000000/)
  await simulation.waitFor()
  await visible(editor, '寄件方可見標題與收件信箱，使用常用信箱可能暴露身分。')
  assert.match(await simulation.innerText(), /合成憑證/)
  await editor.getByLabel('登記方式').selectOption('admin')
  await visible(editor, '管理員登記不需要信箱，須逐次核對作者確認的地址。')
  assert.equal(await simulation.count(), 0)
  await click(editor, '模擬領取')
  await simulation.waitFor()
  assert.match(await simulation.innerText(), /管理員/)
  await editor.getByLabel('評級（逗號分隔）').fill('20,40')
  assert.equal(await simulation.count(), 0)
  await click(editor, '模擬領取')
  await editor.getByText(/管理員.*模擬已領.*30000000/).waitFor()
  await editor.getByLabel('評級（逗號分隔）').fill('20,80')
  await click(editor, '模擬領取')
  await simulation.waitFor()
  const recipient = author.locator('.digest').filter({ hasText: /^wallet:/ })
  const firstAddress = await recipient.innerText()
  const shownCode = author.locator('code[aria-label="本次改址核對碼"]')
  async function saveReceipt(count: number) {
    await visible(author, '核對檔與進度相符，共 ' + count + ' 次地址確認。')
    const code = await shownCode.innerText()
    const saved = author.waitForEvent('download')
    await click(author, '下載改址核對檔')
    const path = join(tmp, 'receipt-' + count + '.json')
    await (await saved).saveAs(path)
    const receipt = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(Object.keys(receipt).sort(), ['count', 'digest', 'format', 'previous'])
    assert.equal(receipt.count, count)
    assert.match(receipt.digest, /^[a-f0-9]{64}$/)
    assert.equal(code, recipientCheckpoint(receipt))
    assert.ok(!JSON.stringify(receipt).includes(code))
    return { path, receipt, code }
  }
  const initialReceipt = await saveReceipt(1)
  const retryAddress = loseReply(author, 'recipient')
  await click(author, '更換合成地址')
  await visible(author, retryText)
  await click(author, '更換合成地址')
  await author.getByText(firstAddress, { exact: true }).waitFor({ state: 'detached' })
  assert.equal(retryAddress.commands.length, 2)
  assert.deepEqual(retryAddress.commands[0], retryAddress.commands[1])
  const latest = await saveReceipt(2)
  assert.equal(latest.receipt.previous, initialReceipt.receipt.digest)
  assert.notEqual(latest.code, initialReceipt.code)
  await author.reload()
  await recover(author, backup, '已出刊')
  const checkFile = author.getByLabel('載入改址核對檔')
  await checkFile.waitFor()
  await author.getByText('核對檔只在本機讀取。若未載入就繼續改址，本頁無法延續先前的核對紀錄。').waitFor()
  assert.equal(await button(author, '下載改址核對檔').count(), 0)
  const sentFiles: string[] = []
  const observeReceipt = (request: import('playwright').Request) => {
    if (request.method() === 'POST') sentFiles.push(request.postData() ?? '')
  }
  author.on('request', observeReceipt)
  await checkFile.setInputFiles(initialReceipt.path)
  await visible(author, '核對失敗，請檢查檔案、稿件與最新進度。')
  await checkFile.setInputFiles(latest.path)
  await visible(author, '下載改址核對檔')
  await visible(author, '未比對另存的核對碼，無法排除兩份紀錄一起回退。')
  assert.equal(await shownCode.count(), 0)
  const checkpoint = author.getByLabel('另存的改址核對碼（選填）')
  await checkpoint.fill(initialReceipt.code)
  await click(author, '比對核對碼')
  await visible(author, '改址核對碼不符。請確認核對檔與進度是否一起回到了舊版。')
  assert.ok(await button(author, '更換合成地址').isDisabled())
  assert.ok(await button(author, '下載改址核對檔').isDisabled())
  await checkpoint.fill(latest.code)
  await click(author, '比對核對碼')
  await visible(author, '已與另存的改址核對碼比對，結果相符。')
  assert.equal(sentFiles.length, 0)
  author.off('request', observeReceipt)

  await author.reload()
  await recover(author, backup, '已出刊')
  await checkpoint.waitFor()
  author.on('request', observeReceipt)
  await checkpoint.fill(initialReceipt.code)
  await checkFile.setInputFiles(latest.path)
  await visible(author, '改址核對碼不符。請確認核對檔與進度是否一起回到了舊版。')
  assert.ok(await button(author, '更換合成地址').isDisabled())
  assert.equal(await button(author, '下載改址核對檔').count(), 0)
  await checkpoint.fill(latest.code)
  await checkFile.setInputFiles(latest.path)
  await visible(author, '已與另存的改址核對碼比對，結果相符。')
  assert.equal(await shownCode.count(), 0)
  assert.ok(await button(author, '更換合成地址').isEnabled())
  assert.equal(sentFiles.length, 0)
  // This time, obtain confirmation by reading progress instead of retrying.
  const lostChange = loseReply(author, 'recipient')
  await click(author, '更換合成地址')
  await visible(author, retryText)
  await click(author, '更新進度')
  const thirdReceipt = await saveReceipt(3)
  assert.notEqual(thirdReceipt.code, latest.code)
  assert.equal(await author.getByText('已與另存的改址核對碼比對，結果相符。').count(), 0)
  assert.equal(lostChange.commands.length, 1)
  assert.equal(thirdReceipt.receipt.previous, latest.receipt.digest)
  author.off('request', observeReceipt)
  assert.ok(
    sentFiles.every(
      (body) =>
        !body.includes(latest.receipt.digest) &&
        !body.includes('tem-local-recipient-') &&
        !body.includes(initialReceipt.code) &&
        !body.includes(latest.code),
    ),
  )
  await click(editor, '更新')
  await editor.getByText(await recipient.innerText(), { exact: true }).waitFor({ state: 'attached' })
  assert.equal(await simulation.count(), 0)
  await click(editor, '稿件清單')
  await staffQuery.fill('Merkle')
  await staffFilter.selectOption('Published')
  await editor.locator('.row').first().click()
  await editor.getByText('模擬稿費 v2', { exact: true }).click()
  await click(editor, '模擬領取')
  await simulation.waitFor()
  // Expire the session immediately before a write, without going through a dashboard refresh.
  const sessions = new Store(tmp)
  sessions.run("DELETE FROM sessions WHERE name='editor'")
  sessions.close()
  expectedFailures.set(editor, 401)
  await editor.route(
    '**/api/message',
    async (route) => {
      const response = await route.fetch()
      if (response.status() !== 401) errors.push('Expected expired session')
      await route.fulfill({ status: 401, body: '' })
    },
    { times: 1 },
  )
  await click(editor, '計算評級')
  await visible(editor, '請重新登入')
  expectedFailures.delete(editor)
  assert.equal(await editor.evaluate(() => sessionStorage.getItem('tem.staff')), null)
  assert.equal(await editor.getByLabel('帳號').inputValue(), '')
  await editor.getByLabel('帳號').fill('editor')
  await editor.locator('[type=password]').fill(password)
  await click(editor, '登入')
  assert.equal(await staffQuery.inputValue(), '')
  assert.equal(await staffFilter.inputValue(), '')
  await editor.locator('.row').first().click()
  await visible(editor, '揭露與權利資料')
  assert.equal(await simulation.count(), 0)
  await editor.getByText('官方內容工作', { exact: true }).click()
  await click(editor, '建立動畫草案')
  await cancelMediaSelection(editor)
  const scene = await arrangeScenes(editor)
  editor.on('dialog', (d) => d.accept())
  await click(editor, '核准本機草案')
  const exported = editor.waitForEvent('download')
  await click(editor, '匯出本機作品')
  const animation = join(tmp, 'animation.html')
  await (await exported).saveAs(animation)
  assert.match(readFileSync(animation, 'utf8'), /@keyframes frame/)
  assert.ok(readFileSync(animation, 'utf8').includes(scene.path.slice(1)))
  await checkPlayer(animation, scene.later)
  await click(author, '停止官方動畫')
  await author.getByText('已停止官方改作', { exact: false }).first().waitFor()
  await click(editor, '更新')
  await editor.getByText('作者未開放官方改作').waitFor({ state: 'attached' })
  assert.equal(await editor.getByText('匯出本機作品').count(), 0)
  const reader = await newPage(2, 390)
  await reader.getByLabel('搜尋專欄').fill('雜湊')
  await wait(300)
  await click(reader, '找出相關段落')
  await reader.locator('.citation').first().waitFor()
  await cancelDeviceSearch(reader)
  await reader.locator('.citation').first().click()
  assert.match(reader.url(), /v1\/index.html#passage-/)
  assert.match(await reader.locator(':target').innerText(), /雜湊/)
  await reader.getByText('離線驗證發表紀錄').click()
  assert.match(await reader.locator('details code').first().innerText(), /verify\.mjs .* [a-f0-9]{32} 1$/)
  assert.equal(await reader.getByText('驗證工具').getAttribute('href'), '../../../reader/verify.mjs')
  await reader.goBack()
  await reader.getByLabel('搜尋專欄').clear()
  await visible(reader, '所有文章')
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
  await reader.getByText('離線驗證發表紀錄').click()
  assert.equal(await reader.getByText('驗證工具').getAttribute('href'), '../../reader/verify.mjs')
  await reader.screenshot({ path: screens + '/reader.png', fullPage: true })
  const bundle = unzipSync(readFileSync(join(tmp, 'site', 'offline.zip')))
  assert.deepEqual(Buffer.from(bundle['reader/search.css']), readFileSync('dist/reader/search.css'))
  assert.deepEqual(Buffer.from(bundle['reader/verify.mjs']), readFileSync('dist/reader/verify.mjs'))
  const extracted = join(tmp, 'offline')
  for (const [name, bytes] of Object.entries(bundle)) {
    const path = resolve(extracted, name)
    assert.ok(path.startsWith(extracted + '/'))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes)
  }
  const offline = await browser.newPage()
  pages.push(offline)
  offline.setDefaultTimeout(6500)
  await offline.context().setOffline(true)
  offline.on('request', (req) => {
    if (!req.url().startsWith('file:')) errors.push('Network request in offline copy')
  })
  await offline.goto(pathToFileURL(join(extracted, 'index.html')).href)
  assert.equal(await offline.locator('a[href$="offline.zip"]').count(), 0)
  await offline.getByLabel('搜尋專欄').fill('不存在的術語')
  await offline.locator('.entry').waitFor({ state: 'hidden' })
  await visible(offline, '找不到符合的文章。請改用其他關鍵詞。')
  await offline.getByLabel('搜尋專欄').fill('雜湊')
  await offline.locator('.entry').waitFor()
  assert.equal(await offline.locator('.topic-passage mark').innerText(), '雜湊')
  await click(offline, '找出相關段落')
  await offline.locator('.citation').first().waitFor()
  await offline.locator('.entry').click()
  assert.match(offline.url(), /v1\/index.html#passage-/)
  assert.match(await offline.locator(':target').innerText(), /雜湊/)
  writeFileSync(join(extracted, 'search-data.js'), '')
  await offline.goto(pathToFileURL(join(extracted, 'index.html')).href)
  await visible(offline, '無法核對目前公開版本，請稍後再試。')
  assert.ok(await offline.locator('#entries').isHidden())

  const catalog = await newPage(2)
  await cancelDeviceSearch(catalog)
  await clearBeforeIndexRefresh(catalog)
  const live = await fetch(root(2) + '/search.json').then((r) => r.json())
  const first = live.index[0]
  assert.ok(first.date && first.byline)
  const next = { ...first, id: 'a'.repeat(32), root: 'b'.repeat(64), title: '新文章', byline: '新作者' }
  const corrected = { ...first, root: 'c'.repeat(64), title: '更正後', number: 2 }
  await catalog.route('**/search.json', (route) => route.fulfill({ json: live }))
  const filter = catalog.getByLabel('搜尋專欄')
  const refreshList = async (text: string, expected: string) => {
    await filter.fill(text)
    await visible(catalog, expected)
    assert.equal(await catalog.locator('.citation').count(), 0)
  }
  live.index = [next, corrected]
  await refreshList('更正後', '2 篇')
  assert.deepEqual(await catalog.locator('.entry:visible h2').allTextContents(), ['更正後'])
  assert.match((await catalog.locator('.entry').getAttribute('href'))!, /\/v2\/index.html$/)
  await filter.clear()
  await visible(catalog, '所有文章')
  assert.deepEqual(await catalog.locator('.entry h2').allTextContents(), ['新文章', '更正後'])
  live.index = [next]
  await catalog.route(
    '**/search.json',
    (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{' }),
    { times: 1 },
  )
  await filter.fill('新文')
  await visible(catalog, '無法核對目前公開版本，請稍後再試。')
  assert.ok(await catalog.locator('#entries').isHidden())
  await refreshList('新文章', '1 篇')
  assert.deepEqual(await catalog.locator('.entry h2').allTextContents(), ['新文章'])
  live.index = []
  await refreshList('', '0 篇')
  assert.equal(await catalog.locator('.entry').count(), 0)
  await visible(catalog, '還沒有已出刊的文章。')
  // The HTML was already fetched when a release replaced both search resources.
  live.index = [next]
  await catalog.route('**/search-data.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: 'window.temData=' + JSON.stringify(live) }),
  )
  await catalog.reload()
  await filter.fill('新文章')
  await catalog.locator('.entry h2').filter({ hasText: '新文章' }).waitFor()
  await filter.fill('')
  await visible(catalog, '1 篇')
  assert.deepEqual(await catalog.locator('.entry h2').allTextContents(), ['新文章'])

  // Neither the missing data script nor a failed fallback request should
  // expose the HTML snapshot or prevent the next search from recovering.
  await catalog.route(
    '**/search-data.js',
    (route) => route.fulfill({ contentType: 'text/javascript', body: '' }),
    { times: 1 },
  )
  await catalog.route('**/search.json', (route) => route.fulfill({ json: {} }), { times: 1 })
  await catalog.reload()
  await visible(catalog, '無法核對目前公開版本，請稍後再試。')
  assert.ok(await catalog.locator('#entries').isHidden())
  await refreshList('新文章', '1 篇')
  assert.deepEqual(await catalog.locator('.entry h2').allTextContents(), ['新文章'])
  await catalog.route(
    '**/search-data.js',
    (route) => route.fulfill({ contentType: 'text/javascript', body: 'window.temData={}' }),
    { times: 1 },
  )
  await catalog.reload()
  await visible(catalog, '新文章')
  await compareTopics(await newPage(2, 390))

  // The parked draft still has its own key and credit. Open it in two
  // author tabs, then make prior publication mandatory while one tab is stale.
  await second.getByLabel(/已檢查內文/).check()
  await writeWithFailedRead(second, '送出投稿', 'submit', '待分派')
  await button(second, '另寫新稿').waitFor()
  assert.equal(await button(second, '回到未送出的新稿').count(), 0)
  await click(editor, '稿件清單')
  await click(editor, '更新')
  await editor.locator('.row').filter({ hasText: '待續新稿' }).click()
  await editor.getByLabel('referee').check()
  await click(editor, '確認指派')
  await visible(editor, '審稿中')
  await editor.getByLabel('審稿意見').fill('請確認是否曾發表')
  await click(editor, '送出意見')
  await editor.locator('.thread').waitFor()
  await click(editor, '要求修訂')
  await visible(editor, '待修訂')
  await click(second, '更新進度')
  await click(second, '撰寫新版')
  await second.getByLabel('文章標題').fill('舊分頁修訂')
  const staleDraft = join(tmp, 'revision.temdraft')
  await saveDraft(second, staleDraft)
  await click(second, '回到審稿進度')
  const third = await newPage(0)
  await recover(third, secondBackup)
  await third.getByPlaceholder('逐項回覆…').fill('有既刊版本')
  await click(third, '回覆')
  await third.getByText(/必要 · 待確認/).waitFor()
  await click(third, '撰寫新版')
  await third.getByLabel('曾在其他地方發表').check()
  await third.getByLabel('非識別性說明').fill('合成既刊來源')
  await third.getByLabel(/已檢查內文/).check()
  await click(third, '送回修訂')
  await visible(third, '已修訂')
  await click(editor, '更新')
  await click(editor, '交回重審')
  await visible(editor, '審稿中')
  await click(editor, '要求修訂')
  await visible(editor, '待修訂')
  await click(second, '更新進度')
  const restored = await newPage(0)
  await recover(restored, secondBackup)
  await loadDraft(restored, withImage)
  await visible(restored, '草稿與目前稿件的起始稿版不符')
  await loadDraft(restored, staleDraft)
  await visible(restored, importedDraft)
  assert.equal(await restored.getByLabel('文章標題').inputValue(), '舊分頁修訂')
  assert.ok(await button(restored, '送回修訂').isDisabled())
  assert.ok(await restored.getByLabel('曾在其他地方發表').isDisabled())
  assert.equal(await restored.getByLabel('非識別性說明').inputValue(), '合成既刊來源')
  await restored.close()
  await click(second, '檢視以第 1 版為基礎的草稿')
  second.on('dialog', (d) => d.accept())
  await click(second, '改以目前稿版為基礎')
  assert.equal(await second.getByLabel('文章標題').inputValue(), '舊分頁修訂')
  const prior = second.getByLabel('曾在其他地方發表')
  assert.ok((await prior.isChecked()) && (await prior.isDisabled()))
  await click(second, '載入範例')
  assert.ok((await prior.isChecked()) && (await prior.isDisabled()))
  const source = second.getByLabel('非識別性說明')
  assert.equal(await source.inputValue(), '合成既刊來源')
  await source.fill('')
  await second.getByLabel(/已檢查內文/).check()
  await click(second, '送回修訂')
  await visible(second, '既刊稿請補上非識別性說明')
  await source.fill('已重新核對合成來源')
  const revised = loseReply(second, 'revise')
  await click(second, '送回修訂')
  await visible(second, retryText)
  assert.equal(await source.inputValue(), '已重新核對合成來源')
  await click(second, '送回修訂')
  await visible(second, '已修訂')
  assert.deepEqual(revised.commands[0], revised.commands[1])
  for (const ambiguous of [false, true]) {
    const keys: string[] = []
    const actions: string[] = []
    const intercept = async (route: import('playwright').Route) => {
      const envelope = route.request().postDataJSON()
      const action = envelope.request.action
      actions.push(action)
      keys.push(envelope.key)
      if (action === 'rotate' || keys.length === 2) {
        const response = await route.fetch()
        if (!response.ok()) errors.push('Rotation or status read failed unexpectedly')
        if (action === 'rotate' && !ambiguous) return route.fulfill({ response })
        return route.fulfill({ status: 200, contentType: 'application/json', body: '{' })
      }
      return route.fallback()
    }
    await second.route('**/api/message', intercept)
    await second.getByText('金鑰與撤回', { exact: true }).click()
    await second.getByLabel('新復原密碼').fill(password)
    const replacement = second.waitForEvent('download')
    await click(second, '輪替逐稿金鑰')
    assert.match((await replacement).suggestedFilename(), /^tem-next-/)
    await visible(second, ambiguous ? '金鑰輪替結果待確認' : '逐稿金鑰已輪替')
    await visible(second, '暫時無法讀取進度，請稍後重試。')
    await click(second, '重新讀取進度')
    await visible(second, '已修訂')
    assert.deepEqual(actions, ['rotate', 'read', 'read'])
    assert.notEqual(keys[0], keys[1])
    assert.equal(keys[1], keys[2])
    await second.unroute('**/api/message', intercept)
  }
  await click(editor, '稿件清單')
  await editor.locator('.row').filter({ hasText: '驗證一棵 Merkle Tree' }).click()
  await visible(editor, '已出刊')
  await editor.getByText('更正與撤稿', { exact: true }).click()
  const statement = editor.getByLabel('公開的更正或撤稿原因')
  await statement.fill('補充資料')
  await click(editor, '開啟更正')
  await visible(editor, '待修訂')
  await click(author, '更新進度')
  await visible(author, '待修訂')
  await author.getByPlaceholder('逐項回覆…').fill('已補充')
  await click(author, '回覆')
  await author.getByText(/必要 · 待確認/).waitFor()
  await click(author, '撰寫新版')
  await author.getByLabel('文章標題').fill('更新 Merkle Tree 說明')
  await author.getByLabel(/已檢查內文/).check()
  await click(author, '送回修訂')
  await visible(author, '已修訂')
  await click(editor, '更新')
  await click(editor, '交回重審')
  await visible(editor, '審稿中')
  await editor.getByText('延遲或退稿', { exact: true }).click()
  const note = editor.getByPlaceholder('給作者的說明')
  await note.fill('PRIVATE_EXPLANATION')
  await editor.getByText('更正與撤稿', { exact: true }).click()
  assert.equal(await statement.inputValue(), '')
  await statement.fill('已公開的撤稿說明')
  assert.equal(await note.inputValue(), 'PRIVATE_EXPLANATION')
  await click(editor, '確認撤稿')
  await visible(editor, '已撤稿')
  // Acknowledgement precedes the Git, site and mirror work. Do not stop
  // the server or clean its Git staging directory while it is still writing.
  const journal = new DatabaseSync(join(tmp, 'journal.db'), { readOnly: true })
  try {
    const sync = journal.prepare("SELECT count(*) AS n FROM outbox WHERE k IN (?,?) AND state='done'")
    const key = 'remove/' + first.id
    const deadline = Date.now() + 30000
    while (sync.get(key + '/site', key + '/mirror')?.n !== 2) {
      assert.ok(Date.now() < deadline, 'Retraction synchronization did not complete')
      await wait(150)
    }
  } finally {
    journal.close()
  }
  for (const path of ['/catalog.json', '/read/' + first.id + '/index.html']) {
    const response = await fetch(root(2) + path)
    assert.ok(response.ok)
    const body = await response.text()
    assert.match(body, /已公開的撤稿說明/)
    assert.doesNotMatch(body, /PRIVATE_EXPLANATION/)
  }

  async function manageAccount(name: string) {
    const admin = await newPage(1)
    await admin.getByLabel('帳號').fill(name)
    await admin.locator('[type=password]').fill(password)
    await click(admin, '登入')
    await admin
      .locator('.accountline')
      .filter({ hasText: 'trainee' })
      .getByRole('button', { name: '管理' })
      .click()
    return admin
  }
  const keeper = await manageAccount('keeper')
  const steward = await manageAccount('steward')
  const displayedCode = keeper.locator('.digest')
  await click(keeper, '產生額度')
  await visible(keeper, '已更新')
  assert.match(await displayedCode.innerText(), /^[A-Za-z0-9_-]{43}$/)
  const invitationRetry = loseReply(keeper, 'invite')
  await click(keeper, '產生額度')
  await visible(keeper, retryText)
  assert.equal(await displayedCode.textContent(), '')
  await click(keeper, '產生額度')
  await visible(keeper, '額度已產生，但邀請碼只顯示一次，無法重新取得。')
  assert.equal(await displayedCode.textContent(), '')
  assert.deepEqual(invitationRetry.commands[0], invitationRetry.commands[1])
  await keeper.getByLabel('啟用帳號').uncheck()
  await click(keeper, '儲存權限')
  await keeper.locator('.accountline').filter({ hasText: 'trainee' }).getByText(/停用/).waitFor()
  await click(steward, '更新')
  await steward.locator('.accountline').filter({ hasText: 'trainee' }).getByText(/停用/).waitFor()
  await steward.getByLabel('新密碼').fill('new-local-test-password')
  expectedFailures.set(steward, 409)
  await click(steward, '儲存權限')
  await visible(steward, '帳號已變更，請更新清單並重新選取帳號')
  expectedFailures.delete(steward)
  const mobile = await newPage(0, 390)
  await visible(mobile, '投稿設定')
  await mobile.screenshot({ path: screens + '/mobile.png', fullPage: true })
  for (const page of [mobile, reader, author, editor])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
  assert.deepEqual([...errors], [])
  assert.ok(logs.every((x) => ![invite, password, 'Merkle', 'referee'].some((v) => x.includes(v))))
} catch (e) {
  console.error(errors, logs.slice(-4))
  for (const page of pages)
    if (!page.isClosed()) console.error((await page.locator('body').innerText()).slice(-420))
  throw e
} finally {
  await browser.close()
  if (server.exitCode === null) {
    const exited = once(server, 'exit')
    server.kill('SIGTERM')
    await exited
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
}
console.log(
  'Local browser OK. Covered recovery, receipts, rotation, offline draft backups, draft isolation, glossary changes, discussions, staff conflicts, sessions, consent, publication, simulated payments, animation, live and offline search, retraction and cleanup on desktop and mobile. No external page requests.',
)
