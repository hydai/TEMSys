import { z } from 'zod'
import { id, keySchema, statuses, type Action, type Row } from '../packages/shared.ts'

const accepted = z.strictObject({ ok: z.literal(true), id, op: id })
const duplicate = accepted.extend({ duplicate: z.literal(true) })
const invitation = accepted.extend({ invite: keySchema })
const updated = accepted.extend({ version: z.int().positive(), status: z.enum(Object.values(statuses)) })
const exported = accepted.extend({ filename: z.string(), content: z.string().min(1) })
const simulation = accepted.extend({
  mode: z.literal('simulation'),
  network: z.literal('local'),
  contract: z.literal('fixture-v2'),
  source: z.literal('synthetic'),
  title: z.string(),
  titleHash: z.string().regex(/^0x[a-f0-9]{64}$/),
  total: z.int().nonnegative(),
  count: z.int().min(0).max(10),
  units: z.string().regex(/^\d+$/),
  status: z.enum(['評級中', '模擬已領', '模擬可領']),
})

function internal({ action, data }: Action, row: Row | null) {
  if (action === 'comment') return data.internal === true
  if (['resolve', 'reopen', 'reply'].includes(action))
    return row?.threads.find((t) => t.id === data.thread)?.internal
  return ['vote', 'term', 'adapt', 'approveMedia', 'selectMedia'].includes(action)
}
export function staffReceipt(request: Action, value: unknown, row: Row | null) {
  const binding = accepted.strip().safeParse(value).data
  if (!binding || binding.id !== request.id || binding.op !== request.op) return
  const replay = duplicate.safeParse(value).data
  if (replay) return replay
  const { action, data } = request
  if (action === 'invite') return invitation.safeParse(value).data
  if (['staff', 'retry', 'termApproval', 'termRevert'].includes(action))
    return accepted.safeParse(value).success ? { global: true } : undefined
  if (action === 'exportMedia') {
    const file = exported.safeParse(value).data
    const expected = data.kind === '摘要' ? 'summary.txt' : 'tem-' + data.kind + '.html'
    return file?.filename === expected ? file : undefined
  }
  if (action === 'simulation') {
    const result = simulation.safeParse(value).data
    if (
      result &&
      result.title === row?.royaltyTitle &&
      Array.isArray(data.levels) &&
      result.count === data.levels.length
    )
      return result
    return
  }
  // Internal review events deliberately leave the author's version unchanged.
  const receipt = updated.safeParse(value).data
  const expected = request.version + (internal(request, row) ? 0 : 1)
  return receipt?.version === expected ? receipt : undefined
}
