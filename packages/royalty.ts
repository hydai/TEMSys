import { keccak_256 } from '@noble/hashes/sha3.js'
import { z } from 'zod'
import { canonical, encode, hex } from './shared.ts'
import { verifyRecipientHistory, type RecipientReceipt } from './recipients.ts'
const rating = z.union([z.literal(20), z.literal(40), z.literal(60), z.literal(80)])
export const simulationSchema = z.strictObject({
  levels: z.array(rating).max(10),
  route: z.enum(['mail', 'admin']),
  claim: z.boolean(),
})
const credential = z.strictObject({
  number: z.int().min(1).max(999),
  titleHash: z.string(),
  from: z.literal('fixture'),
  matched: z.literal(true),
})
export function royaltyTitle(value: string) {
  const title = value
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\s+/gu, ' ')
    .trim()
  if (!title.includes(' by ')) throw Error('稿費標題需包含署名')
  return { title, id: '0x' + hex(keccak_256(encode(title))) }
}
export type Event = {
  network: 'local'
  contract: 'fixture-v2'
  tx: string
  index: number
  block: number
  order: number
  hash: string
  title: string
} & (
  | {
      type: 'register'
      route: 'admin' | 'mail'
      recipient: string
      mail?: { number: number; titleHash: string; from: 'fixture'; matched: boolean }
    }
  | { type: 'update'; previous: string; recipient: string }
  | { type: 'review'; nullifier: string; level: number }
  | { type: 'claim'; recipient: string; amount: string }
  | { type: 'revoke' }
)
type Case = { title: string; recipient: string; levels: number[]; claimed: boolean; revoked: boolean }
type Approval = { title: string; route: 'admin' | 'mail' } & (
  { recipients: readonly string[] } | { article: string; receipt: RecipientReceipt; checkpoint?: string }
)

function project(
  events: Event[],
  canonicalBlocks: Map<number, string>,
  decimals: number,
  approval?: Approval,
) {
  const seen = new Map<string, string>(),
    votes = new Set<string>(),
    cases = new Map<string, Case>()
  const expectedTitle = approval && royaltyTitle(approval.title).title
  const recipients: string[] = []
  const amount = (c: Case) =>
    c.levels.length
      ? (BigInt(c.levels.reduce((a, b) => a + b, 0)) * 10n ** BigInt(decimals)) / BigInt(c.levels.length)
      : 0n
  const ordered = [...events].sort((a, b) => a.block - b.block || a.order - b.order || a.index - b.index)
  let next = ordered[0]?.block ?? 0
  for (const e of ordered) {
    if (e.network !== 'local' || e.contract !== 'fixture-v2' || !Number.isSafeInteger(e.block) || e.block < 0)
      throw Error('事件來源或區塊缺漏，等待核對')
    // Require canonical evidence even for heights with no matching events.
    for (; next <= e.block; next++) {
      if (!canonicalBlocks.get(next)?.trim()) throw Error('區塊缺漏，等待核對')
    }
    if (canonicalBlocks.get(e.block) !== e.hash) continue
    const key = [e.network, e.contract, e.tx, e.index].join('/')
    const value = canonical(e)
    if (seen.has(key)) {
      if (seen.get(key) !== value) throw Error('事件衝突')
      continue
    }
    seen.set(key, value)
    const { title, id } = royaltyTitle(e.title)
    // Apply the desk's single-article policy only to unique, canonical events.
    if (approval) {
      if (title !== expectedTitle) throw Error('稿費標題不符')
      if (e.type === 'register' && (recipients.length !== 0 || e.route !== approval.route))
        throw Error('登記方式或次數不符')
      if (e.type === 'register' || e.type === 'update') {
        if ('recipients' in approval && e.recipient !== approval.recipients[recipients.length])
          throw Error('收款地址未經確認')
        recipients.push(e.recipient)
      }
    }
    const c = cases.get(title)
    if ('recipient' in e && !/^wallet:[a-z0-9-]+$/i.test(e.recipient)) throw Error('僅接受合成地址')
    if (e.type === 'register') {
      if (c && !c.revoked) throw Error('同名登記')
      if (e.route === 'mail') {
        if (credential.safeParse(e.mail).data?.titleHash !== id) throw Error('合成憑證不符')
      } else if (e.route !== 'admin' || 'mail' in e) throw Error('登記方式與憑證不符')
      cases.set(title, { title, recipient: e.recipient, levels: [], claimed: false, revoked: false })
      continue
    }
    if (!c || c.claimed || c.revoked) throw Error('登記紀錄缺漏或已結案')
    switch (e.type) {
      case 'review': {
        const vote = id + '/' + e.nullifier
        if (!rating.safeParse(e.level).success || !e.nullifier || votes.has(vote))
          throw Error('重複或無效評級')
        votes.add(vote)
        c.levels.push(e.level)
        break
      }
      case 'update':
        if (e.previous !== c.recipient) throw Error('改址對帳失敗')
        c.recipient = e.recipient
        break
      case 'claim':
        if (c.levels.length < 2 || e.recipient !== c.recipient || e.amount !== String(amount(c)))
          throw Error('不可領取')
        c.claimed = true
        break
      case 'revoke':
        c.revoked = true
        break
      default:
        throw Error('未知事件')
    }
  }
  if (approval) {
    if (!recipients.length) throw Error('收款地址紀錄缺漏')
    if ('receipt' in approval)
      verifyRecipientHistory(
        approval.receipt,
        { article: approval.article, title: expectedTitle, recipients },
        approval.checkpoint,
      )
    else if (recipients.length !== approval.recipients.length) throw Error('收款地址紀錄缺漏')
  }
  return [...cases.values()].map((c) => ({
    mode: 'simulation',
    network: 'local',
    contract: 'fixture-v2',
    source: 'synthetic',
    titleHash: royaltyTitle(c.title).id,
    total: c.levels.reduce((a, b) => a + b, 0),
    title: c.title,
    count: c.levels.length,
    units: String(amount(c)),
    status: c.revoked ? '已撤銷' : c.claimed ? '模擬已領' : c.levels.length >= 2 ? '模擬可領' : '評級中',
  }))
}
export function replay(events: Event[], canonicalBlocks: Map<number, string>, decimals = 6) {
  return project(events, canonicalBlocks, decimals)
}
export function reconcileRegistration(
  events: Event[],
  canonicalBlocks: Map<number, string>,
  approval: Approval,
) {
  return { ...project(events, canonicalBlocks, 6, approval)[0], route: approval.route }
}
const fixtureBlock = { block: 1, hash: 'x' } as const
function fixtureChain() {
  return new Map<number, string>([[fixtureBlock.block, fixtureBlock.hash]])
}
export function simulationEvents(
  title: string,
  route: 'admin' | 'mail',
  levels: number[],
  claim: boolean,
  recipients: readonly string[],
) {
  if (!recipients.length) throw Error('收款地址紀錄缺漏')
  const base = {
    network: 'local',
    contract: 'fixture-v2',
    tx: 'synthetic',
    ...fixtureBlock,
    order: 0,
    title,
  } as const
  const e: Event[] = [
    {
      ...base,
      type: 'register',
      index: 0,
      route,
      recipient: recipients[0],
      ...(route === 'mail' && {
        mail: { number: 1, titleHash: royaltyTitle(title).id, from: 'fixture' as const, matched: true },
      }),
    },
  ]
  levels.forEach((level, i) =>
    e.push({ ...base, index: i + 1, type: 'review', level, nullifier: 'demo-' + i }),
  )
  for (let i = 1; i < recipients.length; i++) {
    e.push({
      ...base,
      index: e.length,
      type: 'update',
      previous: recipients[i - 1],
      recipient: recipients[i],
    })
  }
  if (claim)
    e.push({
      ...base,
      index: e.length,
      type: 'claim',
      recipient: recipients.at(-1)!,
      amount: replay(e, fixtureChain())[0].units,
    })
  return e
}
export function simulate(
  title: string,
  route: 'admin' | 'mail',
  levels: number[],
  claim: boolean,
  recipient = 'wallet:sample',
) {
  const events = simulationEvents(title, route, levels, claim, [recipient])
  return reconcileRegistration(events, fixtureChain(), { title, route, recipients: [recipient] })
}
