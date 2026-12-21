import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server'
import { Store, ensure } from './store.ts'
import { z } from 'zod'

export async function passkey(db: Store, token: string, origin: string, data: unknown) {
  const { action, name, challenge, response } = z
    .strictObject({
      action: z.enum(['enroll', 'authenticate']),
      name: z.string().min(3).max(32),
      challenge: z.string().max(128).optional(),
      response: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(data)
  const rpID = new URL(origin).hostname
  const user = db.user(name),
    enroll = action === 'enroll'
  db.limit('passkey', 60, 60)
  // GitHub accounts sign in through GitHub only, so membership is checked.
  ensure(
    db.local(user) && (enroll ? db.session(token).name === name : user.passkey),
    '請確認帳號與通行密鑰',
    401,
  )
  const purpose = action + '/' + name + '/' + user.salt
  const stored = user.passkey ? JSON.parse(user.passkey) : null
  if (!challenge) {
    const options = enroll
      ? await generateRegistrationOptions({
          rpName: 'TEM 編輯室',
          rpID,
          userName: name,
          authenticatorSelection: { userVerification: 'required' },
        })
      : await generateAuthenticationOptions({
          rpID,
          allowCredentials: [{ id: stored.id }],
          userVerification: 'required',
        })
    db.challenge(purpose, options.challenge)
    return options
  }
  db.consume(challenge, purpose)
  ensure(response)
  const common = {
    expectedChallenge: challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  }
  if (enroll) {
    const result = await verifyRegistrationResponse({
      ...common,
      response: response as unknown as RegistrationResponseJSON,
    })
    ensure(result.verified && result.registrationInfo && db.session(token).name === name)
    const c = result.registrationInfo.credential
    db.run(
      'UPDATE staff SET passkey=?,accountVersion=accountVersion+1 WHERE name=?',
      JSON.stringify({ ...c, publicKey: Buffer.from(c.publicKey).toString('base64') }),
      name,
    )
    db.record(name, name, 'passkey')
    return { ok: true }
  }
  const result = await verifyAuthenticationResponse({
    ...common,
    response: response as unknown as AuthenticationResponseJSON,
    credential: { ...stored, publicKey: Buffer.from(stored.publicKey, 'base64') },
  })
  ensure(result.verified)
  ensure(
    db.run(
      'UPDATE staff SET passkey=? WHERE name=? AND salt=? AND passkey=? AND active',
      JSON.stringify({ ...stored, counter: result.authenticationInfo.newCounter }),
      name,
      user.salt,
      user.passkey,
    ).changes,
  )
  return { token: db.token(name) }
}
