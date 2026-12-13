import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Group } from '@semaphore-protocol/group'
import { Identity } from '@semaphore-protocol/identity'
import { LocalGroups, QualificationLab, signals, statement } from '../tools/qualification.ts'
import { samplePublications } from '../tools/qualification-sample.ts'

const roster = () => Array.from({ length: 4 }, () => new Identity().commitment)

function fixture(t: TestContext, signed = true) {
  const sample = samplePublications(signed)
  t.after(sample.cleanup)
  let now = 100
  const groups = new LocalGroups()
  const lab = new QualificationLab(sample.source, groups.lookup, () => now)
  const [first, target, last] = sample.articles
  return {
    groups,
    lab,
    sample,
    first,
    target,
    last,
    setTime: (n: number) => {
      now = n
    },
  }
}

test('author and editor challenges bind the verified edition and keep scopes stable only for retries', (t) => {
  const { groups, lab, first, target } = fixture(t)
  const writers = roster()
  groups.install('author', 1, 1_000_000, writers)
  groups.install('editor', 1, 1_000_000, roster())
  const ticket = lab.issue('author', target.article, 1)
  assert.deepEqual(ticket.claim, {
    purpose: 'author',
    groupRoot: String(new Group(writers).root),
    version: 1,
  })
  assert.deepEqual(Object.keys(ticket).sort(), [
    'article',
    'claim',
    'expires',
    'nonce',
    'number',
    'publisher',
    'root',
    'snapshot',
  ])
  const initial = signals(ticket)
  const retry = lab.issue('author', target.article, 1)
  assert.notEqual(ticket.nonce, retry.nonce)
  assert.notEqual(initial.message, signals(retry).message)
  assert.equal(initial.scope, signals(retry).scope)
  assert.notEqual(initial.scope, signals(lab.issue('editor', target.article, 1)).scope)
  assert.notEqual(initial.scope, signals(lab.issue('author', first.article, 1)).scope)
  assert.notEqual(initial.scope, signals({ ...ticket, number: 2 }).scope)
  assert.notEqual(initial.scope, signals({ ...ticket, root: '0'.repeat(64) }).scope)
  assert.throws(() => lab.issue('author', target.article, 2))
  groups.install('author', 2, 1_000_000, writers)
  const renewed = signals(lab.issue('author', target.article, 1))
  assert.equal(renewed.scope, initial.scope)
  assert.notEqual(renewed.message, initial.message)
})

test('removed slots, duplicate commitments, stale rosters and expired groups cannot qualify', (t) => {
  const { groups, lab, target, setTime } = fixture(t)
  const list = roster()
  const group = new Group(list)
  const issue = () => lab.issue('author', target.article, 1)
  assert.throws(issue)
  groups.install('author', 1, 200, list)
  assert.equal(issue().expires, 200)
  groups.install('editor', 1, 200, list)
  assert.throws(() => lab.issue('editor', target.article, 1))
  groups.install('editor', 2, 200, [...roster().slice(1), list[1]])
  assert.throws(() => lab.issue('editor', target.article, 1))
  group.removeMember(0)
  assert.equal(group.size, 4)
  groups.install('author', 2, 200, group.members)
  assert.throws(issue)
  assert.throws(() => groups.install('author', 1, 300, list))
  assert.throws(() => groups.install('author', 2, 300, list))
  groups.install('author', 3, 200, [...list.slice(1), list[1]])
  assert.throws(issue)
  groups.install('author', 4, 200, list.slice(1))
  assert.throws(issue)
  groups.install('author', 5, 200, list.concat(roster()[0]))
  assert.throws(issue)
  groups.install('author', 6, 200, roster())
  assert.equal(issue().expires, 200)
  setTime(200)
  assert.throws(issue)
})

test('exactly 100 lowercase occurrences including code require fresh publication key control', async (t) => {
  const { lab, first, target, last, setTime } = fixture(t)
  for (const other of [first, last]) assert.throws(() => lab.issue('zk-100', other.article, 1), /次數/)
  const issue = () => lab.issue('zk-100', target.article, 1)
  const ticket = issue()
  assert.throws(() => signals(ticket))
  const answer = target.sign(statement(ticket))
  assert.equal(await lab.accept(ticket.nonce, first.sign(statement(ticket))), false)
  assert.equal(await lab.accept(ticket.nonce, { ...answer, secret: 'unexpected' }), false)
  assert.equal(
    await lab.accept(ticket.nonce, target.sign(statement({ ...ticket, expires: ticket.expires + 1 }))),
    false,
  )
  const other = issue()
  assert.equal(await lab.accept(other.nonce, answer), false)
  ticket.root = '0'.repeat(64)
  assert.equal(await lab.accept(ticket.nonce, target.sign(statement(ticket))), false)
  assert.equal(await lab.accept(ticket.nonce, answer), true)
  assert.equal(await lab.accept(ticket.nonce, answer), false)
  assert.equal(other.expires, 60100)
  setTime(other.expires)
  assert.equal(await lab.accept(other.nonce, target.sign(statement(other))), false)
})

test('an unsigned matching edition does not establish control of an author key', (t) => {
  const { lab, target } = fixture(t, false)
  assert.throws(() => lab.issue('zk-100', target.article, 1), /作者簽章/)
})

test('a correction, retraction or different pinned reference invalidates pending responses', async (t) => {
  const { lab, sample, first, target } = fixture(t)
  const issue = () => lab.issue('zk-100', target.article, 1)
  const open = issue()
  sample.update(first.article, 'retract')
  assert.equal(await lab.accept(open.nonce, target.sign(statement(open))), false)
  const fresh = issue()
  assert.notEqual(open.snapshot, fresh.snapshot)
  sample.update(target.article, 'correct')
  assert.equal(await lab.accept(fresh.nonce, target.sign(statement(fresh))), false)
  assert.throws(issue, /現行版本/)
  sample.update(target.article, 'retract')
  assert.throws(issue, /現行版本/)
})

test('the verifier rechecks signed files at acceptance and rejects a substituted reference pin', async (t) => {
  const { lab, sample, target } = fixture(t)
  const issue = () => lab.issue('zk-100', target.article, 1)
  const open = issue()
  const altered = new QualificationLab(
    {
      ...sample.source,
      reference: () => ({ dir: sample.source.dir, snapshot: '0'.repeat(64) }),
    },
    new LocalGroups().lookup,
  )
  assert.throws(() => altered.issue('zk-100', target.article, 1), /摘要/)
  writeFileSync(join(sample.source.dir, 'articles', target.article, 'v1', 'article.md'), 'zk'.repeat(100))
  assert.equal(await lab.accept(open.nonce, target.sign(statement(open))), false)
  assert.throws(issue)
})
