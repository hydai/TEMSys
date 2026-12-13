import assert from 'node:assert/strict'
import test from 'node:test'
import { reconcileRegistration, royaltyTitle, simulationEvents } from '../packages/royalty.ts'

type Route = 'admin' | 'mail'
type Pair = [string, string]
type Scenario = {
  name: string
  route: Route
  mailbox?: string
  addresses?: string[]
  extra?: Pair[]
  publicIdentity?: boolean
  combinedIdentity?: boolean
  secondArticle?: boolean
}

// Only join observed identifiers. A shared amount, issuer or fixture transaction
// label carries no identity evidence. The sender view never enters the events.
function article(label: string, route: Route, mailbox = 'box:' + label, addresses = ['wallet:' + label]) {
  const title = 'TEM by Anonymous-' + label
  const events = simulationEvents(title, route, [20, 80], true, addresses)
  const summary = reconcileRegistration(events, new Map([[1, 'x']]), { title, route, recipients: addresses })
  assert.equal(summary.status, '模擬已領')
  assert.equal(summary.units, '50000000')
  assert.doesNotMatch(JSON.stringify(summary), /wallet:|box:|nullifier|recipient|matched/)
  assert.ok(!JSON.stringify(events).includes(mailbox))
  const published: Pair[] = []
  const sender: Pair[] = []
  for (const e of events) {
    const key = royaltyTitle(e.title).id
    if ('recipient' in e) published.push([key, e.recipient])
    if (e.type === 'update') published.push([key, e.previous])
    if (e.type === 'register' && e.mail) sender.push([e.mail.titleHash, mailbox])
  }
  assert.equal(sender.length, route === 'mail' ? 1 : 0)
  return { key: summary.titleHash, published, sender }
}

function connected(start: string, records: Pair[]) {
  const found = new Set([start])
  // Iteration visits newly discovered identifiers too.
  for (const key of found) {
    for (const [left, right] of records) {
      if (left === key) found.add(right)
      if (right === key) found.add(left)
    }
  }
  return found
}

const scenarios: Scenario[] = [
  { name: 'independent admin registrations', route: 'admin' },
  { name: 'independent mail registrations', route: 'mail' },
  { name: 'usual inbox at sender', route: 'mail', mailbox: 'box:usual', combinedIdentity: true },
  {
    name: 'restored forwarding record',
    route: 'mail',
    extra: [['box:A', 'box:usual']],
    combinedIdentity: true,
  },
  { name: 'shared inbox', route: 'mail', mailbox: 'box:B', secondArticle: true },
  { name: 'shared recipient', route: 'admin', addresses: ['wallet:B'], secondArticle: true },
  {
    name: 'temporary public update then return',
    route: 'admin',
    addresses: ['wallet:A', 'wallet:usual', 'wallet:A'],
    publicIdentity: true,
    combinedIdentity: true,
  },
  {
    name: 'retained old recipient mapping',
    route: 'admin',
    addresses: ['wallet:old', 'wallet:A'],
    extra: [['wallet:old', 'account:usual']],
    combinedIdentity: true,
  },
  {
    name: 'caller linked by RPC log',
    route: 'mail',
    extra: [
      ['wallet:A', 'trace:1'],
      ['trace:1', 'account:usual'],
    ],
    combinedIdentity: true,
  },
  {
    name: 'subsequent public transfer',
    route: 'admin',
    extra: [['wallet:A', 'wallet:usual']],
    combinedIdentity: true,
  },
]

test('compare registration visibility with independent synthetic identity records', (t) => {
  const known: Pair[] = ['box:usual', 'wallet:usual', 'account:usual'].map((key) => [key, 'person:known'])
  for (const s of scenarios) {
    const a = article('A', s.route, s.mailbox, s.addresses)
    const b = article('B', s.route)
    const c = article('C', s.route)
    const records = [...known, ...a.published, ...b.published, ...c.published]
    const limited = connected(a.key, records)
    const combined = connected(a.key, [...records, ...a.sender, ...b.sender, ...c.sender, ...(s.extra ?? [])])
    assert.equal(limited.has('person:known'), !!s.publicIdentity, s.name)
    assert.equal(combined.has('person:known'), !!s.combinedIdentity, s.name)
    assert.equal(combined.has(b.key), !!s.secondArticle, s.name)
    assert.ok(!combined.has(c.key), s.name)
    for (const address of s.addresses ?? ['wallet:A']) assert.ok(limited.has(address), s.name)
    t.diagnostic(
      [
        s.name,
        'registration history reaches identity=' + limited.has('person:known'),
        'all observations reach identity=' + combined.has('person:known'),
        'links B=' + combined.has(b.key),
      ].join(' | '),
    )
  }
})
