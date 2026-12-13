import { RSABSSA } from '@cloudflare/blindrsa-ts'
import { z } from 'zod'
import { canonical, encode, hex, keySchema } from './shared.ts'

export const suite = RSABSSA.SHA384.PSS.Randomized()
export const protocol = 'tem-local-submission-v1'
export const algorithm = { name: 'RSA-PSS', hash: 'SHA-384' }
const encode64 = (v: Uint8Array) => btoa(String.fromCharCode(...v))
const decode64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

// A canonical 256-byte RSA value in padded base64, including zero pad bits.
const rsaValue = z.string().regex(/^[A-Za-z0-9+/]{341}[AQgw]==$/)
export const publicKey = z.strictObject({
  kty: z.literal('RSA'),
  n: z.string().regex(/^[A-Za-z0-9_-]{341}[AQgw]$/),
  e: z.literal('AQAB'),
})
const serial = z
  .base64()
  .max(120)
  .pipe(
    z.string().refine((s) => {
      const raw = atob(s)
      return raw.length === 32 + protocol.length && raw.slice(32) === protocol && btoa(raw) === s
    }),
  )
export const requestSchema = z.strictObject({
  grant: keySchema,
  blinded: rsaValue,
  issuerId: z.string().regex(/^[a-f0-9]{64}$/),
})
export const creditSchema = z.strictObject({ message: serial, proof: rsaValue })
const pendingSchema = z.strictObject({
  issuer: publicKey,
  request: requestSchema,
  message: serial,
  inv: rsaValue,
})
export type Credit = z.infer<typeof creditSchema>
export type Pending = z.infer<typeof pendingSchema>
export type Packet = { pending: Pending } | { credit: Credit }
type Issue = (request: Pending['request']) => Promise<string>

function verifier(issuer: JsonWebKey) {
  return crypto.subtle.importKey('jwk', publicKey.parse(issuer), algorithm, true, ['verify'])
}
async function issuerId(issuer: JsonWebKey) {
  const bytes = encode(canonical(publicKey.parse(issuer)))
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
}

// Persist the client randomness before the first attempt. Only request is
// ever sent to the issuer, and only the final credit goes to editorial.
export async function prepareCredit(grant: string, issuer: JsonWebKey): Promise<Pending> {
  if (!keySchema.safeParse(grant).success) throw Error('請檢查邀請碼格式')
  const key = await verifier(issuer)
  const message = suite.prepare(encode(protocol))
  const { blindedMsg, inv } = await suite.blind(key, message)
  return {
    issuer: publicKey.parse(issuer),
    request: { grant, blinded: encode64(blindedMsg), issuerId: await issuerId(issuer) },
    message: encode64(message),
    inv: encode64(inv),
  }
}
export async function finishCredit(pending: Pending, issue: Issue): Promise<Credit> {
  if (pending.request.issuerId !== (await issuerId(pending.issuer))) throw Error('簽發公鑰不符')
  const key = await verifier(pending.issuer)
  const result = rsaValue.safeParse(await issue(pending.request))
  if (!result.success) throw Error('簽發回應不完整，請重試原請求')
  const signature = await suite.finalize(
    key,
    decode64(pending.message),
    decode64(result.data),
    decode64(pending.inv),
  )
  return { message: pending.message, proof: encode64(signature) }
}
export async function restorePacket(value: unknown, issuer: JsonWebKey): Promise<Packet> {
  // A legacy encrypted packet contains the full issuer key but no key ID.
  // Reconstruct the binding only after checking that key against the live one.
  const saved = pendingSchema.extend({ request: requestSchema.partial({ issuerId: true }) })
  const packet = z
    .union([z.strictObject({ pending: saved }), z.strictObject({ credit: creditSchema })])
    .parse(value)
  const key = await verifier(issuer)
  if ('pending' in packet) {
    const { pending } = packet
    const current = await issuerId(issuer)
    if (
      pending.issuer.n !== issuer.n ||
      (pending.request.issuerId !== undefined && pending.request.issuerId !== current)
    )
      throw Error('簽發公鑰不符')
    return { pending: { ...pending, request: { ...pending.request, issuerId: current } } }
  } else if (!(await suite.verify(key, decode64(packet.credit.proof), decode64(packet.credit.message)))) {
    throw Error('額度簽章無效')
  }
  return packet
}
export async function redeem(grant: string, issuer: JsonWebKey, issue: Issue) {
  return finishCredit(await prepareCredit(grant, issuer), issue)
}
