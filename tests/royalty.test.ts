import assert from 'node:assert/strict'
import test from 'node:test'
import {
  reconcileRegistration,
  replay,
  royaltyTitle,
  simulate,
  simulationEvents,
  type Event,
} from '../packages/royalty.ts'
import { staffReceipt } from '../apps/receipts.ts'
import { randomID, type Row } from '../packages/shared.ts'

const title = 'Proof by Anonymous'
const blocks = new Map([[1, 'x']])
const base = {
  network: 'local',
  contract: 'fixture-v2',
  hash: 'x',
  tx: 'test',
  block: 1,
  order: 0,
  title,
} as const
const recipient = 'wallet:' + randomID()
const registration = { ...base, type: 'register', index: 0, route: 'admin', recipient } as const
const mail = { number: 1, from: 'fixture', matched: true, titleHash: royaltyTitle(title).id } as const

test('only a mail registration can carry a synthetic credential', () => {
  assert.throws(() => replay([{ ...registration, mail }], blocks))
  assert.throws(() => replay([{ ...registration, route: 'other' } as unknown as Event], blocks))
  const proof = { ...registration, route: 'mail', mail } as const
  assert.equal(replay([proof], blocks).length, 1)
  for (const invalid of [
    undefined,
    { ...mail, matched: false },
    { ...mail, number: 0 },
    { ...mail, number: 1000 },
    { ...mail, titleHash: royaltyTitle('Other by Anonymous').id },
    { ...mail, extra: 'CONTACT_CANARY' },
  ])
    assert.throws(() => replay([{ ...proof, mail: invalid }], blocks))
})

test('the desk rejects a simulation for a different route, paper version, or vote total', () => {
  const row = { id: randomID(), version: 5, royaltyTitle: title, fixtureRecipient: recipient } as Row
  const data = { route: 'admin', levels: [20, 80], claim: true }
  const request = { action: 'simulation', id: row.id, version: row.version, op: randomID(), data }
  const result = simulate(title, 'admin', data.levels, true, recipient)
  const ack = { ...result, ok: true, id: row.id, op: request.op, paperVersion: row.version }
  assert.ok(staffReceipt(request, ack, row))
  assert.equal(staffReceipt({ ...request, data: { ...data, route: 'mail' } }, ack, row), undefined)
  assert.equal(staffReceipt({ ...request, data: { ...data, levels: [20, 20] } }, ack, row), undefined)
  assert.equal(staffReceipt({ ...request, data: { ...data, claim: false } }, ack, row), undefined)
  assert.equal(
    staffReceipt(request, ack, { ...row, version: 6, fixtureRecipient: 'wallet:' + randomID() }),
    undefined,
  )
  for (const invalid of [
    { paperVersion: 4 },
    { units: '1' },
    { total: 0 },
    { titleHash: '0x' + 'f'.repeat(64) },
    { recipient },
  ])
    assert.equal(staffReceipt(request, { ...ack, ...invalid }, row), undefined)
})

test('reconciliation checks every canonical address against the independent approval sequence', () => {
  const approval = { title, route: 'admin', recipients: [recipient] } as const
  const events = simulationEvents(title, 'admin', [20, 80], true, [recipient])
  assert.throws(() => simulationEvents(title, 'admin', [20, 80], true, []), /缺漏/)
  assert.equal('mail' in events[0], false)
  assert.equal(reconcileRegistration(events, blocks, approval).status, '模擬已領')
  const swapped = simulationEvents(title, 'admin', [20, 80], true, ['wallet:other'])
  assert.equal(replay(swapped, blocks)[0].status, '模擬已領')
  assert.throws(() => reconcileRegistration(swapped, blocks, approval), /未經確認/)
  assert.throws(() => reconcileRegistration(events, blocks, { ...approval, route: 'mail' }), /登記方式/)
  assert.throws(
    () => reconcileRegistration(events, blocks, { ...approval, title: 'Other by Anonymous' }),
    /標題/,
  )
  const change = {
    ...base,
    type: 'update',
    index: 1,
    previous: recipient,
    recipient: 'wallet:other',
  } as const
  const restore = { ...change, index: 2, previous: change.recipient, recipient }
  const updates = [registration, change, restore]
  assert.throws(() => reconcileRegistration(updates, blocks, approval), /未經確認/)
  const confirmed = { ...approval, recipients: [recipient, change.recipient, recipient] }
  assert.throws(() => reconcileRegistration([registration, change], blocks, confirmed), /缺漏/)
  const orphan = { ...change, hash: 'orphan', recipient: 'wallet:unused' }
  assert.equal(reconcileRegistration([orphan, restore, ...updates], blocks, confirmed).route, 'admin')
  assert.throws(
    () =>
      reconcileRegistration(
        [registration, { ...base, type: 'revoke', index: 1 }, { ...registration, index: 2 }],
        blocks,
        { ...approval, recipients: [recipient, recipient] },
      ),
    /次數/,
  )
})
