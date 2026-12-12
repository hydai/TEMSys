// Disposable public example for testing the verifier on a separate machine.
// No signing secrets are saved. This issuer can never redeem an invitation.
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { verifiedClient } from '../../packages/author-release.ts'
import { labEdition } from './edition.ts'
import { authorDir, pin } from './fixture.ts'

const target = process.argv[2]
if (process.argv.length !== 3 || !target) throw Error('請指定新的發行紀錄路徑')
verifiedClient(authorDir, pin)
const issuer = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' })
const { record, approval } = labEdition(pin, issuer)
writeFileSync(target, record, { mode: 0o600, flag: 'wx' })
console.log(JSON.stringify(approval))
