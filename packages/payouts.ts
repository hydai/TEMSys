import { isAddress, zeroAddress } from 'viem'
import { z } from 'zod'
import { ensure, hour, type Store } from './store.ts'
import { queueMail } from './accounts.ts'
import { type Row, type Payment } from './shared.ts'

const address = z.string().refine((value) => isAddress(value) && value.toLowerCase() !== zeroAddress)
export function network() {
  const { TEM_ROYALTY_CHAIN: chain, TEM_ROYALTY_CONTRACT: contract } = process.env
  if (!chain && !contract) return 'local'
  ensure(
    chain &&
      /^[1-9]\d*$/.test(chain) &&
      Number.isSafeInteger(Number(chain)) &&
      contract &&
      address.safeParse(contract).success,
    '請核對稿費網路和合約',
  )
  return chain + '/' + contract.toLowerCase()
}
type RecordRow = {
  paper: string
  network: string
  recipient: string | null
  title: string
  donation: number
  votes: number
  state: Payment['state']
  tx: string | null
}
export function paymentSummary(db: Store, id: string, author: boolean): Payment | undefined {
  const p = db.one<RecordRow>('SELECT * FROM payouts WHERE paper=?', id)
  if (!p) return
  return {
    state: p.state,
    donation: !!p.donation,
    local: p.network === 'local',
    votes: p.votes,
    title: p.title,
    ...(author && p.recipient ? { recipient: p.recipient } : {}),
    ...(p.tx ? { tx: p.tx } : {}),
  }
}
function treasury(net: string) {
  if (net === 'local') return 'wallet:treasury'
  const checked = address.safeParse(process.env.TEM_TREASURY)
  ensure(checked.success, '金庫尚未設定，請聯絡編輯', 409)
  return checked.data
}
const awaitingAddress = '請確認稿費收款地址或捐給 TEM'
export function startPayout(db: Store, r: Row, donation: boolean) {
  const net = network()
  const recipient = donation ? treasury(net) : null
  db.run(
    'INSERT INTO payouts(paper,title,network,recipient,donation,state,updated) VALUES(?,?,?,?,?,?,?)',
    r.id,
    r.royaltyTitle!,
    net,
    recipient,
    +donation,
    donation ? 'pending' : 'address',
    db.clock(),
  )
  if (!donation) queueMail(db, r, awaitingAddress)
  if (donation && net === 'local') observe(db, r.id, net, { recipient: recipient!, votes: 0, claimed: false })
}
export function confirmRecipient(db: Store, r: Row, data: unknown) {
  const p = db.one<RecordRow>('SELECT * FROM payouts WHERE paper=?', r.id)
  ensure(p && !p.donation && p.state === 'address' && p.network === network(), '已登記或無領款資格', 409)
  const schema = p.network === 'local' ? z.string().regex(/^wallet:[a-f0-9]{32}$/) : address
  const choice = z
    .union([
      z.strictObject({ recipient: schema, confirmed: z.literal(true) }),
      z.strictObject({ donation: z.literal(true), confirmed: z.literal(true) }),
    ])
    .parse(data)
  const recipient = 'recipient' in choice ? choice.recipient : treasury(p.network)
  db.run(
    "UPDATE payouts SET recipient=?,donation=?,state='pending',updated=? WHERE paper=?",
    recipient,
    +('donation' in choice),
    db.clock(),
    r.id,
  )
  db.run(
    "UPDATE mail SET state='cancelled' WHERE paper=? AND subject=? AND state IN ('pending','failed','uncertain')",
    r.id,
    awaitingAddress,
  )
  if (p.network === 'local') observe(db, r.id, p.network, { recipient, votes: 0, claimed: false })
}

// Store aggregates only. No Telegram identities, nullifiers or individual grades.
export function observe(
  db: Store,
  id: string,
  net: string,
  value: { recipient: string; votes: number; claimed: boolean },
) {
  const p = db.one<RecordRow>('SELECT * FROM payouts WHERE paper=?', id)
  const r = db.getPaper(id)?.row
  ensure(
    p &&
      p.recipient &&
      p.network === net &&
      r?.status === 'Published' &&
      r.royaltyTitle === p.title &&
      !r.locked,
  )
  ensure(Number.isSafeInteger(value.votes) && value.votes >= 0)
  const mismatch =
    p.recipient.toLowerCase() !== value.recipient.toLowerCase() ||
    value.votes < p.votes ||
    (value.claimed && value.votes < 2) ||
    (['claimed', 'donated'].includes(p.state) && !value.claimed)
  const state = mismatch
    ? 'check'
    : value.claimed
      ? p.donation
        ? 'donated'
        : 'claimed'
      : value.votes >= 2
        ? 'claimable'
        : 'rating'
  if (p.state === state && p.votes === value.votes) return
  db.run(
    'UPDATE payouts SET state=?,votes=?,updated=? WHERE paper=?',
    state,
    mismatch ? p.votes : value.votes,
    db.clock(),
    id,
  )
  db.record('system', id, 'royalty', state)
  if (state !== 'rating')
    db.run(
      "UPDATE outbox SET state='cancelled' WHERE id=? AND k LIKE 'rating/%' AND state IN ('pending','running','failed')",
      id,
    )
  if (state === p.state) return
  const msg =
    state === 'check'
      ? '稿費狀態待核對'
      : state === 'donated'
        ? '稿費已捐給 TEM'
        : state === 'claimed'
          ? '稿費已領取'
          : state === 'claimable'
            ? p.donation
              ? '捐贈稿費已可領取'
              : '稿費已可領取'
            : '稿費已登記，等待匿名評級'
  const subject = (net === 'local' ? '模擬 · ' : '') + msg
  if (state !== 'claimable')
    db.run(
      "UPDATE mail SET state='cancelled' WHERE paper=? AND subject LIKE '%已可領取' AND state='pending'",
      id,
    )
  queueMail(db, r, subject)
}

export function ratingReminders(db: Store) {
  for (const { paper } of db.all<{ paper: string }>("SELECT paper FROM payouts WHERE state='rating'")) {
    const r = db.getPaper(paper)?.row
    if (!r || r.status !== 'Published' || r.locked) continue
    for (const name of r.reviewers) {
      db.enqueue(
        'rating/' + r.id + '/' + name + '/' + Math.floor(db.clock() / (24 * hour)),
        paper,
        name,
        '請完成稿費匿名評級，已評者可忽略',
      )
    }
  }
}

export type Registration = {
  paper: string
  title: string
  recipient: string
  network: string
  donation: number
  state: Payment['state']
  tx: string | null
}
export function registrations(db: Store, net: string) {
  return db
    .all<Registration>(
      `SELECT paper,title,recipient,network,donation,state,tx FROM payouts
 WHERE network=? AND recipient IS NOT NULL AND state NOT IN ('claimed','donated')`,
      net,
    )
    .filter((p) => {
      const r = db.getPaper(p.paper)?.row
      return (
        r?.status === 'Published' &&
        !r.locked &&
        r.royaltyTitle === p.title &&
        !db.royaltyTitleTaken(p.paper, p.title)
      )
    })
}
