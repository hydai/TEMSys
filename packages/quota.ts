import { RSABSSA } from '@cloudflare/blindrsa-ts'
import { encode } from './shared.ts'

export const suite = RSABSSA.SHA384.PSS.Randomized()
export const protocol = 'tem-local-submission-v1'
export const algorithm = { name: 'RSA-PSS', hash: 'SHA-384' }
export type Credit = { message: string; proof: string }
const encode64 = (v: Uint8Array) => btoa(String.fromCharCode(...v))
const decode64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0))

// Blind a fresh serial before exchanging a grant. The signed credential is a bearer token.
export async function redeem(
  grant: string,
  issuer: JsonWebKey,
  issue: (request: { grant: string; blinded: string }) => Promise<string>,
) {
  const key = await crypto.subtle.importKey('jwk', issuer, algorithm, true, ['verify'])
  const message = suite.prepare(encode(protocol))
  const { blindedMsg, inv } = await suite.blind(key, message)
  const blindSig = await issue({ grant, blinded: encode64(blindedMsg) })
  const signature = await suite.finalize(key, message, decode64(blindSig), inv)
  return { message: encode64(message), proof: encode64(signature) }
}
