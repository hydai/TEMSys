import { generateKeyPairSync, verify, constants, createPublicKey } from 'node:crypto'
import { z } from 'zod'
import { Store, ensure } from './store.ts'
import { sha } from './proofs.ts'
import { keySchema } from './shared.ts'
import { algorithm, protocol, suite, type Credit } from './quota.ts'

function issuer(db: Store) {
  if (!db.get('issuer'))
    db.tx(() => {
      if (!db.get('issuer')) {
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
        db.set('issuer', JSON.stringify(privateKey.export({ format: 'jwk' })))
      }
    })
  return JSON.parse(db.get('issuer')!) as JsonWebKey
}
export function publicIssuer(db: Store) {
  const { n, e, kty } = issuer(db)
  return { n, e, kty }
}
export async function issue(db: Store, input: unknown) {
  const request = z.strictObject({ grant: keySchema, blinded: z.base64().length(344) }).parse(input)
  const digest = sha(request.grant)
  const bytes = Buffer.from(request.blinded, 'base64')
  ensure(bytes.length === 256 && db.one('SELECT 1 FROM invites WHERE digest=?', digest), '額度無效或已兌換')
  const key = await crypto.subtle.importKey('jwk', issuer(db), algorithm, true, ['sign'])
  const sig = await suite.blindSign(key, bytes)
  // A second request racing the first never receives a second signature.
  ensure(db.run('DELETE FROM invites WHERE digest=?', digest).changes, '額度無效或已兌換')
  return Buffer.from(sig).toString('base64')
}
export const creditSchema = z.strictObject({ message: z.base64().max(120), proof: z.base64().length(344) })
export function spend(db: Store, credit: Credit) {
  const message = Buffer.from(credit.message, 'base64')
  const key = JSON.parse(db.get('issuer') ?? 'null') as JsonWebKey | null
  const error = '投稿額度無效或已使用'
  ensure(
    key && message.length === 32 + protocol.length && message.subarray(32).equals(Buffer.from(protocol)),
    error,
  )
  ensure(
    verify(
      'sha384',
      message,
      {
        key: createPublicKey({ key: { n: key.n, e: key.e, kty: key.kty }, format: 'jwk' }),
        padding: constants.RSA_PKCS1_PSS_PADDING,
        saltLength: 48,
      },
      Buffer.from(credit.proof, 'base64'),
    ),
    error,
  )
  ensure(db.run('INSERT OR IGNORE INTO spent VALUES(?)', sha(message)).changes, error)
}
