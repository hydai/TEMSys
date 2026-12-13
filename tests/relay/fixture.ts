import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { publicIssuer, verifyIsolatedStore } from '../../packages/issuer.ts'
import { sha } from '../../packages/proofs.ts'
import { canonical } from '../../packages/shared.ts'
import { Store, secret } from '../../packages/store.ts'
import { launcher } from './client.ts'
import { labEdition, openEdition, type Edition } from './edition.ts'

type Receipt = {
  type: 'received'
  role: string
  headers: string[]
  fields: string[]
  data: string[]
  marker: boolean
  issued: boolean
  accepted: boolean
}
type Flow = {
  type: 'flow'
  role: string
  handshake: boolean
  plaintext: boolean
  reply: boolean
  bytes?: { request: number; response: number }
}
// An observer who can combine both streams guesses the nth issuance paid for
// the nth new submission. Only the test controller knows the true pairing.
export function orderProbe(received: Receipt[], db: Store, issuedFor: string[]) {
  let issued = 0
  const outstanding: number[] = []
  for (const event of received) {
    if (event.issued) issued++
    if (event.accepted) outstanding.push(issued - outstanding.length)
  }
  const rows = db.all<{ id: string }>("SELECT id FROM audit WHERE action='submit' ORDER BY seq")
  if (issued !== issuedFor.length || outstanding.length !== rows.length || rows.length !== issued)
    throw Error('不完整的簽發與收稿紀錄')
  return { outstanding, matches: rows.filter((row, i) => row.id === issuedFor[i]).length }
}
export const authorDir = resolve('dist/author')
export const pin = process.env.TEM_LAB_AUTHOR_SHA256 ?? readFileSync('dist/author.sha256', 'utf8').trim()

export function scratch(t?: TestContext) {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'relay-'))
  t?.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

export async function fixture(
  t: TestContext,
  options?: { parent: string; issuerId: string; edition: Edition } | { measure: 'baseline' | 'padded' },
) {
  const restored = options && 'parent' in options ? options : undefined
  const measure = options && 'measure' in options ? options.measure : undefined
  const mode = measure ?? 'padded'
  // Only this disposable test controller can inspect both stores.
  const parent = restored?.parent ?? scratch()
  const db = new Store(join(parent, 'editorial', 'data'))
  const children: ChildProcess[] = []
  const received: Receipt[] = []
  const flows: Flow[] = []
  let logBytes = 0
  let client: ReturnType<typeof launcher> | undefined
  t.after(async () => {
    client?.close()
    client?.closeAllConnections()
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode) return
        const stopped = once(child, 'exit')
        child.kill()
        await stopped
      }),
    )
    db.close()
    if (!restored) rmSync(parent, { force: true, recursive: true })
  })
  const authority = new Store(join(parent, 'issuer', 'data'))
  const { publicKey, grants } = (() => {
    try {
      if (restored) {
        if (db.get('restored') !== 'checked' || authority.get('restored') !== 'checked')
          throw Error('復原尚未核對')
        verifyIsolatedStore(db, 'editorial', restored.issuerId)
        return {
          publicKey: verifyIsolatedStore(authority, 'issuer', restored.issuerId),
          grants: [] as string[],
        }
      }
      authority.set('isolated-role', 'issuer')
      return {
        publicKey: publicIssuer(authority),
        grants: Array.from({ length: 4 }, () => authority.invite()),
      }
    } finally {
      authority.close()
    }
  })()
  if (!restored) {
    db.set('isolated-role', 'editorial')
    db.set('issuer', JSON.stringify(publicKey))
    db.manage('editor', 'editor', secret())
    db.manage('reviewer', 'reviewer', secret())
  }
  const issuerId = restored?.issuerId ?? sha(canonical(publicKey))
  const edition = restored ? restored.edition : labEdition(pin, publicKey)
  const verified = openEdition(authorDir, edition, pin, issuerId)
  async function start<T>(role: 'issuer' | 'editorial' | 'forwarder') {
    const relay = role === 'forwarder'
    const args = relay ? (measure ? ['measure'] : []) : [role, issuerId, mode]
    const child = fork(resolve('tests/relay', relay ? 'forwarder.ts' : 'service.ts'), args, {
      cwd: relay ? parent : join(parent, role),
      silent: true,
      env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1' },
      execArgv: [],
    })
    children.push(child)
    for (const stream of [child.stdout, child.stderr])
      stream?.on('data', (s: Buffer) => {
        logBytes += s.length
      })
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error(role + ' 啟動逾時')), 10000)
      child.once('error', reject)
      child.once('exit', () => {
        clearTimeout(timer)
        reject(Error(role + ' 未啟動'))
      })
      child.on('message', (m: Receipt | Flow | ({ type: 'ready' } & T)) => {
        if (m.type === 'ready') {
          clearTimeout(timer)
          resolve(m)
        } else if (m.type === 'flow') flows.push(m)
        else received.push(m)
      })
    })
  }

  const issuer = await start<{ cert: string }>('issuer')
  const editorial = await start<{ cert: string }>('editorial')
  const ports = await start<{ issuer: number; editorial: number }>('forwarder')
  const trust = {
    issuer: { port: ports.issuer, cert: issuer.cert },
    editorial: { port: ports.editorial, cert: editorial.cert },
    publicKey: verified.publicKey,
  }
  client = launcher(verified, trust, mode)
  client.listen(0, '127.0.0.1')
  await once(client, 'listening')
  const origin = 'http://127.0.0.1:' + (client.address() as AddressInfo).port
  return {
    db,
    grants,
    issuerId,
    origin,
    trust,
    flows,
    received,
    parent,
    logBytes: () => logBytes,
    async stopRelay() {
      const relay = children.at(-1)!
      const stopped = once(relay, 'exit')
      relay.kill()
      await stopped
    },
  }
}
