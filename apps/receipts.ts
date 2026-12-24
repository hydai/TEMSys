import { z } from 'zod'
import { canonical, id, keySchema, statuses, type Action, type Row } from '../packages/shared.ts'
import { simulate, simulationSchema } from '../packages/royalty.ts'

const accepted = z.strictObject({ ok: z.literal(true), id, op: id })
const duplicate = accepted.extend({ duplicate: z.literal(true) })
const invitation = accepted.extend({ invite: keySchema })
const updated = accepted.extend({ version: z.int().positive(), status: z.enum(Object.values(statuses)) })
const exported = accepted.extend({ filename: z.string(), content: z.string().min(1) })
const simulation = accepted.extend({
  paperVersion: z.int().positive(),
  route: simulationSchema.shape.route,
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
  return [
    'nominate',
    'decline',
    'retryMail',
    'vote',
    'term',
    'adapt',
    'approveMedia',
    'selectMedia',
  ].includes(action)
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
    const input = simulationSchema.safeParse(data).data
    if (
      !result ||
      !input ||
      !row?.royaltyTitle ||
      !row.fixtureRecipient ||
      row.id !== request.id ||
      row.version !== request.version ||
      (input.claim && input.levels.length < 2)
    )
      return
    const expected = simulate(row.royaltyTitle, input.route, input.levels, input.claim, row.fixtureRecipient)
    return canonical(result) === canonical({ ...binding, ...expected, paperVersion: row.version })
      ? result
      : undefined
  }
  // Internal review events deliberately leave the author's version unchanged.
  const receipt = updated.safeParse(value).data
  const autoAccepted =
    request.action === 'vote' && row?.workflow === 'email' && receipt?.status === statuses.Accepted
  const expected = request.version + (internal(request, row) && !autoAccepted ? 0 : 1)
  return receipt?.version === expected ? receipt : undefined
}
