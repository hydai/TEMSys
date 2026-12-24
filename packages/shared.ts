import { z } from 'zod'

export const statuses = {
  Submitted: '待分派',
  InReview: '審稿中',
  Delayed: '延遲',
  ChangesRequested: '待修訂',
  Revised: '已修訂',
  Rejected: '退稿',
  Withdrawn: '已撤回',
  Accepted: '待授權',
  Scheduled: '待出刊',
  Publishing: '出刊中',
  Published: '已出刊',
  Retracted: '已撤稿',
}
export type Status = keyof typeof statuses
export const media = ['動畫', '音訊', '宣傳', '摘要'] as const
export type Medium = (typeof media)[number]
export const aiLevels = ['未使用', '文法校正', '大綱建議', '部分生成', '其他'] as const
export const rewards = ['領取', '捐給 TEM', '放棄', '待決'] as const
export const staffPassword = z.string().min(12).max(128)
export const roles = ['admin', 'editor', 'reviewer'] as const
export type Role = (typeof roles)[number]
export const license = 'CC-BY-SA-4.0'
export const licenseURL = 'https://creativecommons.org/licenses/by-sa/4.0/deed.zh-hant'
export const policy = 'tem-consent-1'
export const personal =
  /[\w.+-]@[\w.-]+\.[a-z]{2,}|\b0x[a-f\d]{40}\b|-----BEGIN [\w ]*PRIVATE KEY-----|(?:\/Users\/|\/home\/|[a-z]:\\Users\\)[^/\s\\]+/i
export const id = z.string().regex(/^[a-f0-9]{32}$/)
export const text = (max = 2000) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !personal.test(v) && !v.includes('\0'))
export const optionalText = (max = 2000) => z.union([text(max), z.literal('')])
export const attachment = z.strictObject({
  name: z.string().regex(/^image-[0-9]{1,2}\.png$/),
  data: z
    .string()
    .max(2_800_000)
    .regex(/^[a-zA-Z0-9+/]+=*$/),
  credit: text(140),
  rights: z.enum(['自製 CC BY-SA 4.0', 'CC0', 'CC BY 4.0', 'CC BY-SA 4.0']),
})
export const draftSchema = z
  .strictObject({
    title: text(120),
    byline: text(40),
    language: z.enum(['zh-TW', 'en', 'ja', 'other']),
    markdown: z
      .string()
      .transform(normalize)
      .pipe(z.string().max(120000))
      .refine((x) => Boolean(x.trim()) && !personal.test(x) && !x.includes('\0')),
    ai: z.enum(aiLevels),
    explanation: optionalText(500),
    prior: z.boolean(),
    source: optionalText(400),
    reward: z.enum(rewards),
    assets: z.array(attachment).max(6),
    tags: z.array(text(24)).max(6),
  })
  .refine((d) => d.ai === '未使用' || d.explanation !== '', { path: ['explanation'] })
  .refine((d) => !d.prior || d.source !== '', { path: ['source'] })
  .refine((d) => new Set(d.assets.map((a) => a.name)).size === d.assets.length, { path: ['assets'] })
export type Draft = z.infer<typeof draftSchema>
export type Revision = Draft & {
  seq: number
  created: number
  root: string
  number: number
  previous: string | null
}
export type Anchor = { exact: string; prefix: string; suffix: string; start: number; end: number }
export type Thread = {
  id: string
  seq: number
  anchor: Anchor | null
  currentAnchor?: Anchor | null
  internal: boolean
  required: boolean
  state: 'open' | 'answered' | 'resolved'
  unansweredSince?: number
  needsAnchor: boolean
  messages: { who: string; body: string; at: number }[]
}
export type Signature = { key: string; signature: string }
export type Consent = {
  root: string
  at: number
  policy: string
  rights: string
  permissions: Medium[]
  signature?: Signature
}
export type RecipientHead = { count: number; digest: string }
export type Payment = {
  state: 'address' | 'pending' | 'rating' | 'claimable' | 'claimed' | 'donated' | 'check'
  local: boolean
  donation: boolean
  votes: number
  title: string
  recipient?: string
  tx?: string
}
export type Row = {
  id: string
  workflow?: 'email'
  nominees?: string[]
  // Computed on read only. Account and delivery records stay outside manuscript JSON.
  payment?: Payment
  deliveryFailed?: boolean
  publicURL?: string
  submissionOp?: string
  article: string
  status: Status
  version: number
  editor: string
  reviewers: string[]
  created: number
  updated: number
  responded: boolean
  followUp: number
  locked: boolean
  revision: Revision
  history: Revision[]
  threads: Thread[]
  votes: string[]
  inbox: { at: number; message: string }[]
  consent?: Consent
  scheduled: number
  discarded?: Revision[]
  releases: {
    consent?: Consent
    revocations?: { kind: Medium; at: number }[]
    number: number
    root: string
    commit: string
    at: number
    summary: string
    seq: number
  }[]
  reason: string
  retractedAt?: number
  correction: string
  correctionThreads?: Record<string, Thread['state']>
  royaltyTitle?: string
  fixtureRecipient?: string
  recipientHead?: RecipientHead
  adaptations: {
    id: string
    kind: Medium
    version?: number
    root: string
    state: 'pending' | 'approved' | 'cancelled'
    content: string
    // Pre-storyboard jobs only stored their approved text.
    clips?: string[]
  }[]
}
export type Staff = { name: string; role: Role; active: boolean }
export const replySchema = z.strictObject({ thread: id, body: text() })
export const termSchema = z.strictObject({
  from: text(64),
  to: text(64),
  language: draftSchema.shape.language,
  context: text(150),
  exceptions: z.array(text(50)).max(10),
  aliases: z.array(text(64)).max(10),
})
export type Term = {
  from: string
  to: string
  language: string
  context: string
  exceptions: string[]
  aliases: string[]
  version: number
  approved: boolean
}
export const keySchema = z.string().regex(/^[a-zA-Z0-9_-]{43}$/)
export const signatureSchema = z.strictObject({
  key: keySchema,
  signature: z.string().regex(/^[a-zA-Z0-9_-]{86}$/),
})
export const actionSchema = z.strictObject({
  action: z.string().min(1).max(40),
  id,
  version: z.int().nonnegative(),
  op: id,
  data: z.record(z.string(), z.unknown()),
})
export type Action = z.infer<typeof actionSchema>
export function canonical(x: unknown): string {
  if (Array.isArray(x)) return '[' + x.map(canonical).join(',') + ']'
  if (x !== null && typeof x === 'object')
    return (
      '{' +
      Object.keys(x)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonical((x as Record<string, unknown>)[k]))
        .join(',') +
      '}'
    )
  if (typeof x === 'undefined' || typeof x === 'bigint' || (typeof x === 'number' && !Number.isFinite(x)))
    throw Error('無法序列化資料')
  return JSON.stringify(x)
}
export const encode = (s: string) => new TextEncoder().encode(s)
export const hex = (b: Uint8Array) =>
  Array.from(b)
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')
export const randomID = () => hex(crypto.getRandomValues(new Uint8Array(16)))
export function normalize(md: string) {
  const s = md.replace(/^\ufeff+/, '').replace(/\r\n?/g, '\n')
  return s.endsWith('\n') ? s : s + '\n'
}
export function authorization(key: string, nonce: string, expires: number, request: Action) {
  return canonical({ service: 'tem-local-author-v1', key, nonce, expires, request })
}
export function releaseMessage(
  article: string,
  r: Pick<Revision, 'number' | 'root' | 'previous'>,
  role: 'author' | 'publisher',
) {
  return canonical({
    domain: 'tem-release-v1',
    purpose: role,
    article,
    number: r.number,
    root: r.root,
    previous: r.previous,
    license,
  })
}
export function locate(source: string, a: Anchor): Anchor | null {
  const match = a.prefix + a.exact + a.suffix
  const ix = source.indexOf(match)
  if (ix === -1 || source.indexOf(match, ix + 1) !== -1) return null
  const start = Array.from(source.slice(0, ix) + a.prefix).length
  return { ...a, start, end: start + Array.from(a.exact).length }
}
export function eligibility(d: Draft) {
  return d.prior ? '既刊不列獎勵' : d.reward === '領取' ? '可模擬評級' : d.reward
}
export const blank = (): Draft => ({
  title: '',
  byline: '匿名',
  language: 'zh-TW',
  markdown: '',
  ai: '未使用',
  explanation: '',
  prior: false,
  source: '',
  reward: '待決',
  assets: [],
  tags: [],
})
