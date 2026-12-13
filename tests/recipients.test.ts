import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import {
  advanceRecipient,
  checkReceipt,
  recipientHead,
  verifyRecipientHistory,
} from '../packages/recipients.ts'
import { reconcileRegistration, simulationEvents } from '../packages/royalty.ts'

const article = 'a'.repeat(32)
const title = 'TEM by Anonymous'
const a = 'wallet:' + '1'.repeat(32)
const b = 'wallet:' + '2'.repeat(32)
const c = 'wallet:' + '3'.repeat(32)
const first = advanceRecipient(article, title, a)
const second = advanceRecipient(article, title, b, first)
const saved = advanceRecipient(article, title, a, second)
const history = { article, title, recipients: [a, b, a] }
const current = { article, royaltyTitle: title, fixtureRecipient: a, recipientHead: recipientHead(saved) }

test('the local file binds every address without disclosing an address, key, title or ID', () => {
  assert.deepEqual(saved, {
    format: 'tem-local-recipient-v1',
    count: 3,
    previous: 'ef63c0ece0210e3b4c3fc7a833346ebeba2ffe8f0241facf99d31366408e232c',
    digest: 'a2940cb7a2066731ab80d2d68398b27d60fee453b1f4c6c9f6b6209f8683e93f',
  })
  assert.equal(verifyRecipientHistory(saved, history), 3)
  assert.deepEqual(checkReceipt(current, saved), saved)
  for (const replacement of [
    { recipientHead: undefined },
    { article: 'b'.repeat(32) },
    { royaltyTitle: 'Other by Anonymous' },
    { fixtureRecipient: b },
    { recipientHead: recipientHead(first) },
  ])
    assert.equal(checkReceipt({ ...current, ...replacement }, saved), undefined)
  for (const invalid of [
    first,
    { ...saved, count: 1 },
    { ...saved, previous: null },
    { ...saved, previous: first.digest },
    { ...saved, format: 'other' },
    { ...saved, privateKey: 'PRIVATE' },
    null,
  ]) {
    assert.equal(checkReceipt(current, invalid), undefined)
    assert.throws(() => verifyRecipientHistory(invalid, history))
  }
  for (const change of [
    { article: 'b'.repeat(32) },
    { title: title + '2' },
    { title: 'x'.repeat(200) },
    { email: 'PRIVATE' },
    { recipients: [] },
    { recipients: [a] },
    { recipients: [a, c, a] },
    { recipients: [b, a] },
    { recipients: [a, b, a, b, a] },
    { recipients: [a, '0x' + '1'.repeat(40), a] },
  ])
    assert.throws(() => verifyRecipientHistory(saved, { ...history, ...change }))
})

test('only canonical registration and update events advance the independent receipt', () => {
  const blocks = new Map([[1, 'x']])
  for (const route of ['mail', 'admin'] as const) {
    const approval = { article, title, route, receipt: saved }
    const events = (addresses: string[]) => simulationEvents(title, route, [20, 80], true, addresses)
    const valid = events(history.recipients)
    const duplicate = valid.find((e) => e.type === 'update')!
    const orphan = { ...duplicate, hash: 'old', recipient: c }
    assert.equal(
      reconcileRegistration([orphan, duplicate, ...valid.reverse()], blocks, approval).status,
      '模擬已領',
    )
    for (const altered of [[a], [a, c, a], [a, b, a, c, a]])
      assert.throws(() => reconcileRegistration(events(altered), blocks, approval), /核對檔/)
    assert.throws(
      () => reconcileRegistration(valid, blocks, { ...approval, article: 'b'.repeat(32) }),
      /核對檔/,
    )
  }
})

test('offline verification reports only the matched count and never echoes input on error', (t) => {
  mkdirSync('.local', { recursive: true })
  const tmp = mkdtempSync('.local/recipients-')
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const file = join(tmp, 'receipt.json')
  const log = join(tmp, 'history.json')
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['tools/verify-recipients.ts', ...args], { encoding: 'utf8' })
  writeFileSync(file, JSON.stringify(saved))
  writeFileSync(log, JSON.stringify(history))
  const ok = run(file, log)
  assert.equal(ok.status, 0)
  assert.deepEqual(JSON.parse(ok.stdout), { matched: true, count: 3 })
  assert.equal(run().status, 2)
  for (const bad of [
    JSON.stringify(first),
    'PRIVATE',
    JSON.stringify({ ...saved, address: a }),
    'x'.repeat(1025),
  ]) {
    writeFileSync(file, bad)
    const fail = run(file, log)
    assert.equal(fail.status, 1)
    assert.equal(fail.stdout, '')
    assert.doesNotMatch(fail.stderr, /PRIVATE|wallet:|json|Anonymous|recipients-/)
  }
})
