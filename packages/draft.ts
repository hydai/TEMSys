import { z } from 'zod'
import { attachment, draftSchema } from './shared.ts'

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
export const savedDraft = z.strictObject({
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
