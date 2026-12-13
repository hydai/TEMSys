import { z } from 'zod'
import { attachment, draftSchema, encode, type Draft, type Row } from '../packages/shared.ts'
import { backupKey } from './backup.ts'

// A draft may still have blank fields, unfinished image credits and untrimmed
// text. Never normalize it or add a key, credit, confirmation or discussion.
const field = z.string().max(4096)
const image = attachment.extend({
  credit: field,
  data: attachment.shape.data.refine((data) => {
    // Preview also decodes base64. Bound the image before it reaches the DOM.
    if (data.length < 44 || data.length % 4 || !/^[A-Za-z0-9+/]{32}/.test(data)) return false
    const bytes = atob(data.slice(0, 32))
    if (!bytes.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR')) return false
    const size = new DataView(Uint8Array.from(bytes, (c) => c.charCodeAt(0)).buffer)
    const pixels = size.getUint32(16) * size.getUint32(20)
    return pixels > 0 && pixels <= 8e6
  }),
})
const draft = z.strictObject({
  title: field,
  byline: field,
  markdown: z.string().max(500000),
  language: draftSchema.shape.language,
  tags: z.array(field).max(128),
  ai: draftSchema.shape.ai,
  explanation: field,
  prior: z.boolean(),
  source: field,
  reward: draftSchema.shape.reward,
  assets: z
    .array(image)
    .max(6)
    .refine((list) => new Set(list.map((a) => a.name)).size === list.length),
})
const base = z.strictObject({ seq: z.int().positive(), root: z.string().regex(/^[0-9a-f]{64}$/) })
const packet = z.strictObject({ base: base.nullable(), draft })
type History = Pick<Row, 'revision' | 'history' | 'discarded'>

// Each root already commits to the random article ID. Only retain the
// sequence and root inside the ciphertext. A key rotation keeps both stable.
export function draftBase(row: History, seq: number) {
  const revision = [row.revision, ...row.history, ...(row.discarded ?? [])].find((v) => v.seq === seq)
  if (!revision) throw Error('找不到草稿的起始稿版，請重新核對稿件進度')
  return { seq, root: revision.root }
}

const purpose = encode('tem-draft-v1')
const saltEnd = purpose.length + 16
const header = saltEnd + 12
const limit = 20_000_000

export async function encryptDraft(value: Draft, basis: z.infer<typeof base> | null, password: string) {
  if (password.length < 12) throw Error('草稿密碼至少需要 12 個字元')
  const result = packet.safeParse({ base: basis, draft: value })
  if (!result.success) throw Error('無法備份，請檢查草稿長度、欄位及附件格式')
  const plain = encode(JSON.stringify(result.data))
  if (plain.length + header + 16 > limit) throw Error('加密草稿不得超過 20 MB')
  // Binary framing avoids encoding multiple megabytes as a single JS string
  // of base64 a second time.
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: purpose },
    await backupKey(password, salt),
    plain,
  )
  return new Blob([purpose, salt, iv, cipher], { type: 'application/octet-stream' })
}

export async function decryptDraft(file: Blob, password: string, row: History | null) {
  if (file.size > limit || file.size <= header + 16) throw Error('請選擇不超過 20 MB 的加密草稿檔')
  let saved: z.infer<typeof packet>
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (!purpose.every((b, i) => bytes[i] === b)) throw Error()
    const salt = bytes.subarray(purpose.length, saltEnd)
    const iv = bytes.subarray(saltEnd, header)
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: purpose },
      await backupKey(password, salt),
      bytes.subarray(header),
    )
    saved = packet.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain)))
  } catch {
    throw Error('無法解開草稿，請核對檔案及草稿密碼')
  }
  if (saved.base) {
    if (!row) throw Error('請先用逐稿復原包取回原稿，再匯入修訂草稿')
    if (draftBase(row, saved.base.seq).root !== saved.base.root) throw Error('草稿與目前稿件的起始稿版不符')
  } else if (row) throw Error('請回到撰寫新稿頁面匯入這份草稿')
  return saved
}
