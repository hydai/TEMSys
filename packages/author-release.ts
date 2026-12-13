import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { list } from './archive.ts'
import { sha, valid } from './proofs.ts'
import { publicKey as issuerKeySchema } from './quota.ts'
import { canonical, keySchema, signatureSchema } from './shared.ts'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
export const authorRelease = z.strictObject({
  purpose: z.literal('tem-author-release-v1'),
  authorSha256: digest,
  issuer: issuerKeySchema,
})
const envelope = z.strictObject({ release: authorRelease, signature: signatureSchema.shape.signature })
const approval = z.strictObject({ publisher: keySchema, releaseId: digest })
export type Approval = z.infer<typeof approval>

// Use the approved file list before opening any assets. Only the in-memory
// snapshot is served, even if the directory changes after verification.
export function verifiedClient(dir: string, pin: string) {
  const paths = list(dir)
  if (!paths.includes('checksums.txt') || !paths.includes('index.html') || !paths.includes('app.js'))
    throw Error('作者端缺少必要檔案')
  const checksums = readFileSync(join(dir, 'checksums.txt'))
  if (sha(checksums) !== pin) throw Error('作者端與指定版本不符')
  const assets = paths.filter((path) => path !== 'checksums.txt')
  const lines = checksums.toString('utf8').split('\n')
  if (lines.pop() !== '' || lines.length !== assets.length) throw Error('作者端與指定版本不符')
  const files = new Map([['checksums.txt', checksums]])
  for (const [i, name] of assets.entries()) {
    if (!/^[a-zA-Z0-9./_-]+$/.test(name) || lines[i].slice(64) !== '  ' + name) throw Error('作者端路徑不符')
    const bytes = readFileSync(join(dir, name))
    if (sha(bytes) !== lines[i].slice(0, 64)) throw Error('作者端與指定版本不符')
    files.set(name, bytes)
  }
  return files
}

// The approved release ID and publisher come from outside the distribution.
// An authentic signature alone also validates an older or targeted build.
export function verifyAuthorRelease(dir: string, raw: string, expected: Approval) {
  const { publisher, releaseId } = approval.parse(expected)
  const record = envelope.parse(JSON.parse(raw))
  if (canonical(record) !== raw) throw Error('作者端發行紀錄格式不符')
  const { release, signature } = record
  const message = canonical(release)
  if (
    Buffer.from(signature, 'base64url').toString('base64url') !== signature ||
    !valid(publisher, message, signature)
  )
    throw Error('作者端發行簽章不符')
  if (sha(message) !== releaseId) throw Error('非指定發行版本')
  return {
    files: verifiedClient(dir, release.authorSha256),
    publicKey: Object.freeze(release.issuer),
    issuerId: sha(canonical(release.issuer)),
    authorSha256: release.authorSha256,
  }
}
