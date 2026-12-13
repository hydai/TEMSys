// Local R16 experiment. These roles and credentials never authorize editorial actions.
import { Group } from '@semaphore-protocol/group'
import { verifyProof } from '@semaphore-protocol/proof'
import { z } from 'zod'
import { verifyPublication } from '../packages/archive.ts'
import { sha, valid } from '../packages/proofs.ts'
import { canonical, randomID, signatureSchema } from '../packages/shared.ts'

type Role = 'author' | 'editor'
type Roster = { version: number; expires: number; root: string; active: boolean }
type Source = { dir: string; publisher: string; reference: () => { dir: string; snapshot: string } }
type Edition = { publisher: string; article: string; number: number; root: string }
type Claim = { purpose: Role; version: number; groupRoot: string } | { purpose: 'zk-100'; key: string }
type Challenge = Edition & { snapshot: string; claim: Claim; nonce: string; expires: number }

export function statement(ticket: Challenge) {
  return canonical({ domain: 'tem-local-qualification-v1', ticket })
}

const asInteger = (s: string) => BigInt('0x' + sha(s))

export function signals(ticket: Challenge) {
  const { publisher, article, number, root, claim } = ticket
  if (claim.purpose === 'zk-100') throw Error('次數主張須由發表金鑰簽署')
  // Keep the scope stable across challenges, roster changes and glossary updates.
  const scope = canonical({
    domain: 'tem-local-qualification-scope-v1',
    purpose: claim.purpose,
    publisher,
    article,
    number,
    root,
  })
  return { message: asInteger(statement(ticket)), scope: asInteger(scope) }
}

const decimal = z.string().regex(/^(0|[1-9][0-9]{0,77})$/)
// Scalar field used by the pinned Semaphore circuit and Poseidon tree.
const field = 21888242871839275222246405745257275088548364400416034343698204186575808495617n
const proofSchema = z.strictObject({
  merkleTreeDepth: z.literal(2),
  merkleTreeRoot: decimal,
  nullifier: decimal.refine((s) => BigInt(s) < field),
  message: decimal,
  scope: decimal,
  points: z.array(decimal).length(8),
})

export async function verifiedNullifier(response: unknown, root: string, message: bigint, scope: bigint) {
  try {
    const proof = proofSchema.parse(response) as Parameters<typeof verifyProof>[0]
    if (proof.merkleTreeRoot !== root || proof.message !== String(message) || proof.scope !== String(scope))
      return null
    return (await verifyProof(proof)) ? proof.nullifier : null
  } catch {
    return null
  }
}

// The synthetic issuer sees commitments and roles, never an article or a challenge.
export class LocalGroups {
  #rosters = new Map<Role, Roster>()
  #roles = new Map<bigint, Role>()
  lookup = (role: Role) => this.#rosters.get(role)

  install(role: Role, version: number, expires: number, members: bigint[]) {
    if (
      !Number.isSafeInteger(version) ||
      version <= (this.#rosters.get(role)?.version ?? 0) ||
      !Number.isSafeInteger(expires)
    )
      throw Error('無效或過舊的群組版本')
    // removeMember leaves a zero in the tree. Install the new version even
    // when the active population drops below the depth-two experiment's floor.
    const active =
      members.length === 4 &&
      new Set(members).size === 4 &&
      members.every(
        (m) =>
          typeof m === 'bigint' &&
          m > 0n &&
          m < field &&
          (!this.#roles.has(m) || this.#roles.get(m) === role),
      )
    const root = active ? String(new Group(members).root) : ''
    if (active) for (const member of members) this.#roles.set(member, role)
    this.#rosters.set(role, Object.freeze({ version, expires, active, root }))
  }
}

// The verifier holds its own trust inputs and outstanding challenges. The
// holder supplies only a nonce and proof, never a roster or publication record.
export class QualificationLab {
  #source: Source
  #lookup: LocalGroups['lookup']
  #now: () => number
  #pending = new Map<string, Challenge>()
  #spent = new Set<string>()

  constructor(source: Source, lookup: LocalGroups['lookup'], now = Date.now) {
    this.#source = { ...source }
    this.#lookup = lookup
    this.#now = now
  }

  #publication(article: string, number: number) {
    const { dir, publisher, reference } = this.#source
    const publication = verifyPublication(dir, publisher, article, number, reference())
    if (publication.comparison?.status !== 'latest-in-snapshot') throw Error('參照目錄未列為現行版本')
    return { ...publication, snapshot: publication.comparison.snapshot }
  }

  issue(purpose: Role | 'zk-100', article: string, number: number): Challenge {
    const publication = this.#publication(article, number)
    const now = this.#now()
    for (const [nonce, ticket] of this.#pending) if (!this.#current(ticket)) this.#pending.delete(nonce)
    let expires = now + 60_000
    let claim: Claim
    if (purpose === 'zk-100') {
      if (publication.zkCount !== 100 || !publication.author) throw Error('次數不符或缺少作者簽章')
      claim = { purpose, key: publication.author }
    } else {
      const roster = this.#lookup(purpose)
      if (!roster?.active || now >= roster.expires) throw Error('群組未達門檻或已過期')
      claim = { purpose, version: roster.version, groupRoot: roster.root }
      expires = Math.min(expires, roster.expires)
    }
    const ticket = {
      publisher: publication.publisher,
      article,
      number,
      root: publication.root,
      snapshot: publication.snapshot,
      claim,
      nonce: randomID(),
      expires,
    }
    this.#pending.set(ticket.nonce, structuredClone(ticket))
    return ticket
  }

  #current(ticket: Challenge) {
    const { nonce, claim, expires } = ticket
    if (this.#pending.get(nonce) !== ticket || this.#now() >= expires) return false
    if (claim.purpose === 'zk-100') return true
    const roster = this.#lookup(claim.purpose)
    return roster?.active && roster.version === claim.version && roster.root === claim.groupRoot
  }

  async accept(nonce: string, response: unknown) {
    const ticket = this.#pending.get(nonce)
    if (!ticket || !this.#current(ticket)) return false
    try {
      const { claim } = ticket
      let spent: string | undefined
      if (claim.purpose === 'zk-100') {
        const signature = signatureSchema.parse(response)
        if (signature.key !== claim.key || !valid(claim.key, statement(ticket), signature.signature))
          return false
      } else {
        const { message, scope } = signals(ticket)
        const nullifier = await verifiedNullifier(response, claim.groupRoot, message, scope)
        if (nullifier === null) return false
        spent = sha(canonical([String(scope), nullifier]))
      }
      // During proof verification the roster, disposition or challenge can change.
      // No asynchronous work between this final check and spending the challenge.
      const current = this.#publication(ticket.article, ticket.number)
      if (
        current.root !== ticket.root ||
        current.snapshot !== ticket.snapshot ||
        !this.#current(ticket) ||
        (spent && this.#spent.has(spent))
      )
        return false
      this.#pending.delete(nonce)
      if (spent) this.#spent.add(spent)
      return true
    } catch {
      return false
    }
  }
}
