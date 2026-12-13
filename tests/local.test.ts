import {
  mkdirSync,
  mkdtempSync,
  existsSync,
  copyFileSync,
  symlinkSync,
  writeFileSync,
  rmSync,
  renameSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { Hono } from 'hono'
import { readerFiles } from '../apps/static.ts'
import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import assert from 'node:assert/strict'
import test from 'node:test'
import { selectSources } from '../packages/selector.ts'

test('a reader download keeps its original size and bytes across a site promotion', async (t) => {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'static-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const promote = (id: string, content: string) => {
    const path = 'sites/' + id.repeat(32)
    mkdirSync(resolve(dir, path), { recursive: true })
    writeFileSync(resolve(dir, path, 'offline.zip'), content)
    symlinkSync(path, resolve(dir, '.next'))
    renameSync(resolve(dir, '.next'), resolve(dir, 'site'))
  }
  promote('a', 'original')
  const app = new Hono().use('*', readerFiles(dir))
  const request = new Request('http://localhost/offline.zip', { headers: { Range: 'bytes=2-' } })
  // Hono reads Range after stat and before opening the stream. Advance the
  // symlink at this exact boundary, without relying on thread scheduling.
  const get = request.headers.get.bind(request.headers)
  request.headers.get = (name) => {
    if (name.toLowerCase() === 'range') promote('b', 'replacement')
    return get(name)
  }
  const response = await app.request(request)
  assert.equal(response.status, 206)
  assert.equal(response.headers.get('Content-Range'), 'bytes 2-7/8')
  assert.equal(response.headers.get('Content-Length'), '6')
  assert.equal(await response.text(), 'iginal')
  const next = await app.request('/offline.zip')
  assert.equal(next.headers.get('Content-Length'), '11')
  assert.equal(await next.text(), 'replacement')
  symlinkSync('.', resolve(dir, '.next'))
  renameSync(resolve(dir, '.next'), resolve(dir, 'site'))
  assert.equal((await app.request('/offline.zip')).status, 503)
})

test('management CLI can restore the synthetic installation, hold releases and run offline checks', (t) => {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'tools-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = {
    ...process.env,
    TEM_DATA: dir + '/source',
    TEM_MIRROR: dir + '/mirror',
    TEM_BACKUP_PASSWORD: randomBytes(24).toString('hex'),
  }
  function run(args: string[], code = 0) {
    const result = spawnSync(process.execPath, args, { env, encoding: 'utf8' })
    assert.equal(result.status, code, result.stderr)
    return result.stdout
  }
  const cli = (...args: string[]) => run(['tools/manage.ts', ...args])
  const data = cli('demo')
  assert.ok(['keeper', 'steward', 'editor', 'reviewer', '一次性'].every((name) => data.includes(name)))
  cli('verify')
  cli('mirror')
  cli('backup', dir + '/snapshot.tem')
  cli('restore', dir + '/snapshot.tem', dir + '/snapshot.tem.checkpoint', dir + '/restored')
  env.TEM_DATA = dir + '/restored'
  run(['tools/manage.ts', 'site'], 1)
  cli('verify')
  cli('resume')
  cli('quarantine')
  cli('unquarantine')
  writeFileSync(dir + '/sample.md', '區快鏈\n\nsmart contract\n\n[引用](https://example.org/broken)')
  writeFileSync(dir + '/links.json', '{"https://example.org/broken":404}')
  const lint = JSON.parse(
    run(
      ['tools/lint.ts', dir + '/sample.md', dir + '/restored/library/glossary.json', dir + '/links.json'],
      1,
    ),
  )
  assert.equal(lint.links[0].state, '失效')
  const rules = lint.checks.map((c: { rule: string }) => c.rule) as string[]
  assert.ok(rules.some((rule) => rule.startsWith('用詞')))
  assert.ok(rules.some((rule) => rule.includes('錯字')))
})

function deviceModel(t: test.TestContext) {
  const source = globalThis as typeof globalThis & { LanguageModel?: unknown }
  const previous = Object.getOwnPropertyDescriptor(source, 'LanguageModel')
  t.after(() => {
    if (previous) Object.defineProperty(source, 'LanguageModel', previous)
    else delete source.LanguageModel
  })
  return source
}

test('device selector releases superseded sessions even when the prompt never settles', async (t) => {
  const source = deviceModel(t)
  let created = 0,
    prompted = 0,
    destroyed = 0
  let start!: () => void
  const gate = new Promise<void>((resolve) => {
    start = resolve
  })
  source.LanguageModel = {
    availability: async () => 'available',
    create: async () => {
      created++
      await gate
      return {
        prompt: () => {
          prompted++
          return new Promise<string>(() => {})
        },
        destroy: () => {
          destroyed++
        },
      }
    },
  }
  const select = (c: AbortController) => selectSources('question', ['source'], 1, c.signal)
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
  const late = new AbortController()
  const delayed = select(late)
  await flush()
  assert.equal(created, 1)
  late.abort()
  // The caller can resume even if session creation never honors cancellation.
  assert.equal(await Promise.race([delayed, flush()]), null)
  start()
  await flush()
  assert.equal(destroyed, 1)
  assert.equal(prompted, 0)
  assert.equal(await delayed, null)
  for (let i = 1; i <= 3; i++) {
    const controller = new AbortController()
    const request = select(controller)
    await flush()
    assert.equal(prompted, i)
    controller.abort()
    await flush()
    assert.equal(destroyed, created)
    assert.equal(await request, null)
  }
  const skipped = new AbortController()
  const result = select(skipped)
  skipped.abort()
  await flush()
  assert.equal(created, 4)
  assert.equal(await result, null)
  source.LanguageModel = { availability: () => new Promise(() => {}) }
  const stalled = new AbortController()
  const availability = select(stalled)
  stalled.abort()
  assert.equal(await Promise.race([availability, flush()]), null)
})

test('device selector skips downloads and accepts only valid indices into approved text', async (t) => {
  const source = deviceModel(t)
  let output = '[1,1,0]',
    availability = 'downloadable',
    created = 0,
    destroyed = 0
  source.LanguageModel = {
    availability: async () => availability,
    create: async () => {
      created++
      return {
        prompt: async () => output,
        destroy: () => {
          destroyed++
        },
      }
    },
  }
  const select = () => selectSources('question', ['paragraph zero', 'paragraph one'], 2)
  assert.equal(await select(), null)
  assert.equal(created, 0)
  availability = 'available'
  assert.deepEqual(await select(), [1, 0])
  for (const invalid of ['[2]', '["1"]', '[-1]', '{"text":"untrusted answer"}']) {
    output = invalid
    assert.equal(await select(), null)
  }
  output = 'not json'
  await assert.rejects(select())
  assert.equal(created, destroyed)
})

test(
  'a fresh build never authorizes a leftover reader asset',
  { skip: !existsSync('node_modules/esbuild') },
  (t) => {
    mkdirSync('.local', { recursive: true })
    const dir = mkdtempSync(resolve('.local', 'build-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    copyFileSync('LICENSE', resolve(dir, 'LICENSE'))
    for (const name of ['node_modules', 'apps', 'packages', 'tools'])
      symlinkSync(resolve(name), resolve(dir, name))
    mkdirSync(resolve(dir, 'dist/reader'), { recursive: true })
    const canary = resolve(dir, 'dist/reader/obsolete.txt')
    writeFileSync(canary, 'PRIVATE_CANARY')
    const result = spawnSync(process.execPath, [resolve('tools/build.ts')], { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(existsSync(canary), false)
    assert.ok(existsSync(resolve(dir, 'dist/reader/rebuild.mjs')))
    assert.ok(existsSync(resolve(dir, 'dist/reader/verify.mjs')))
  },
)

test('account CLI accepts the login password limits and refuses out-of-range passwords', (t) => {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'account-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const length of [11, 12, 128, 129]) {
    const password = 'p'.repeat(length)
    const result = spawnSync(process.execPath, ['tools/manage.ts', 'account', 'user' + length, 'reviewer'], {
      env: { ...process.env, TEM_DATA: dir, TEM_INITIAL_PASSWORD: password },
      encoding: 'utf8',
    })
    assert.equal(result.status, length === 12 || length === 128 ? 0 : 1, 'password length ' + length)
  }
})
