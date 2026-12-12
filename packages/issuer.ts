import { generateKeyPairSync, verify, constants, createPrivateKey, createPublicKey } from 'node:crypto'
import { Store, ensure, hour } from './store.ts'
import { sha } from './proofs.ts'
import { canonical } from './shared.ts'
import { algorithm, protocol, suite, requestSchema, type Credit } from './quota.ts'
export { creditSchema } from './quota.ts'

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
// In a split installation a missing key is a recovery error. Never bootstrap
// a new signing identity or accept a combined demo store for either role.
export function verifyIsolatedStore(db: Store, role: 'issuer' | 'editorial', pin: string) {
  const storedRole = db.get('isolated-role')
  ensure(!storedRole || storedRole === role, '隔離服務角色不符')
  const raw = db.get('issuer')
  ensure(raw, '缺少已核對的簽發金鑰')
  const key = JSON.parse(raw) as import('node:crypto').JsonWebKey
  const { n, e, kty } = key
  const pub = { n, e, kty }
  ensure(kty === 'RSA' && e === 'AQAB' && n?.length === 342 && sha(canonical(pub)) === pin, '簽發公鑰不符')
  if (role === 'issuer') {
    ensure(
      key.d &&
        !db.one('SELECT 1 FROM spent UNION ALL SELECT 1 FROM papers UNION ALL SELECT 1 FROM staff LIMIT 1'),
      '簽發端資料不符',
    )
    const privateKey = createPrivateKey({ key, format: 'jwk' })
    ensure(canonical(privateKey.export({ format: 'jwk' })) === canonical(key), '簽發私鑰格式不符')
  } else {
    ensure(
      canonical(pub) === canonical(key) &&
        !db.one('SELECT 1 FROM invites UNION ALL SELECT 1 FROM issue_receipts LIMIT 1'),
      '收稿端含簽發資料',
    )
  }
  return pub
}
export async function issue(db: Store, input: unknown) {
  ensure(db.get('restored') !== 'hold', '復原尚未核對')
  const { issuerId, ...request } = requestSchema.parse(input)
  const error = '邀請碼無效、已用於其他請求或已過重試期限'
  const digest = sha(request.grant)
  const keyData = issuer(db)
  const { n, e, kty } = keyData
  const changed = '簽發公鑰不符'
  ensure(issuerId === sha(canonical({ n, e, kty })), changed, 409)
  // Keep the original v1 retry digest. It already commits to the full key.
  const receipt = sha(canonical({ service: 'tem-issue-retry-v1', issuer: { n, e, kty }, request }))
  const canRetry = (now: number) =>
    db.one('SELECT 1 FROM issue_receipts WHERE digest=? AND expires>?', receipt, now)
  const now = db.clock()
  db.run('DELETE FROM issue_receipts WHERE expires<=?', now)
  ensure(db.one('SELECT 1 FROM invites WHERE digest=?', digest) || canRetry(now), error)
  // All randomness is on the client. Signing the same blinded bytes under
  // the same key recovers the same response without storing the signature.
  const key = await crypto.subtle.importKey('jwk', keyData, algorithm, true, ['sign'])
  const sig = await suite.blindSign(key, Buffer.from(request.blinded, 'base64'))
  db.tx(() => {
    ensure(db.get('restored') !== 'hold', '復原尚未核對')
    ensure(db.get('issuer') === JSON.stringify(keyData), changed, 409)
    const at = db.clock()
    if (canRetry(at)) return
    ensure(db.run('DELETE FROM invites WHERE digest=?', digest).changes, error)
    // Keep only a coarse deadline. A retry never extends the original window.
    const day = 24 * hour
    db.run('INSERT INTO issue_receipts VALUES(?,?)', receipt, (Math.floor(at / day) + 2) * day)
  })
  return Buffer.from(sig).toString('base64')
}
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
