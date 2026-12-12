import { authorRelease, verifyAuthorRelease, type Approval } from '../../packages/author-release.ts'
import { keypair, sha, signed } from '../../packages/proofs.ts'
import { canonical } from '../../packages/shared.ts'

export type Edition = { record: string; approval: Approval }

// Simulate an offline publisher. Only the public statement and separately
// supplied approval leave this controller. Never issue from the restore path.
export function labEdition(authorSha256: string, issuer: JsonWebKey, publisher = keypair()): Edition {
  const release = authorRelease.parse({ purpose: 'tem-author-release-v1', authorSha256, issuer })
  const message = canonical(release)
  const { signature } = signed(message, publisher.privateKey)
  return {
    record: canonical({ release, signature }),
    approval: { publisher: publisher.key, releaseId: sha(message) },
  }
}

export function openEdition(dir: string, edition: Edition, pin: string, issuerId: string) {
  const verified = verifyAuthorRelease(dir, edition.record, edition.approval)
  if (verified.authorSha256 !== pin || verified.issuerId !== issuerId)
    throw Error('作者端與指定版本或簽發公鑰不符')
  return verified
}
