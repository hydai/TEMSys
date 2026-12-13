import { sha256 } from '@noble/hashes/sha2.js'
import { z } from 'zod'
import { canonical, encode, hex, id, type Row, type RecipientHead } from './shared.ts'

export const fixtureAddress = z.string().regex(/^wallet:[a-f0-9]{32}$/)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const format = 'tem-local-recipient-v1'
const head = z.strictObject({ count: z.int().positive(), digest: hash })
const receipt = head.extend({ format: z.literal(format), previous: hash.nullable() })
export type RecipientReceipt = z.infer<typeof receipt>
type Current = Pick<Row, 'article' | 'royaltyTitle' | 'fixtureRecipient' | 'recipientHead'>

// A private rolling commitment. Neither the author's signing material nor
// the manuscript's private ID is needed to check a public address sequence.
export function advanceRecipient(
  article: string,
  title: string,
  address: string,
  prior?: RecipientHead,
): RecipientReceipt {
  id.parse(article)
  fixtureAddress.parse(address)
  if (prior) head.parse({ count: prior.count, digest: prior.digest })
  const count = (prior?.count ?? 0) + 1
  if (!title || !Number.isSafeInteger(count)) throw Error('改址紀錄無效')
  const previous = prior?.digest ?? null
  const digest = hex(sha256(encode(canonical({ format, article, title, previous, count, address }))))
  return { format, count, previous, digest }
}

export function recipientHead({ count, digest }: RecipientReceipt): RecipientHead {
  return { count, digest }
}

// The last link also binds the displayed address. A digest copied from the
// server alone cannot stand in for the author's independently retained file.
export function checkReceipt(row: Current, value: unknown): RecipientReceipt | undefined {
  const saved = receipt.safeParse(value).data
  if (
    !saved ||
    !row.royaltyTitle ||
    !row.fixtureRecipient ||
    !fixtureAddress.safeParse(row.fixtureRecipient).success ||
    !id.safeParse(row.article).success ||
    saved.count !== row.recipientHead?.count ||
    saved.digest !== row.recipientHead.digest ||
    (saved.count === 1) !== (saved.previous === null)
  )
    return
  const prior = saved.previous ? { count: saved.count - 1, digest: saved.previous } : undefined
  const expected = advanceRecipient(row.article, row.royaltyTitle, row.fixtureRecipient, prior)
  if (expected.digest === saved.digest) return saved
}

const history = z.strictObject({
  article: id,
  // The frozen key contains a title (120), byline (40), separator and suffix.
  title: z
    .string()
    .min(1)
    .max(120 + 40 + ' by -00000000'.length),
  recipients: z.array(fixtureAddress).min(1),
})

export function verifyRecipientHistory(value: unknown, input: unknown) {
  const { article, title, recipients } = history.parse(input)
  const saved = receipt.parse(value)
  let last: RecipientReceipt | undefined
  for (const address of recipients) last = advanceRecipient(article, title, address, last)
  if (!last || canonical(saved) !== canonical(last)) throw Error('改址紀錄與核對檔不符')
  return last.count
}
