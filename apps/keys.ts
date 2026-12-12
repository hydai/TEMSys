import { encode, randomID, authorization, type Action, keySchema, id, statuses } from '../packages/shared.ts'
import { z } from 'zod'
import { post, UnconfirmedWrite } from './ui.tsx'
import type { Packet } from '../packages/quota.ts'
export type Kit = { id: string; secret: string; key: string }
const pack = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
const unpack = (s: string) =>
  Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (x) => x.charCodeAt(0))
export async function createKit(paper = randomID()): Promise<Kit> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
  return { id: paper, secret: jwk.d!, key: jwk.x! }
}
export async function signature(kit: Kit, value: string) {
  const key = await crypto.subtle.importKey(
    'jwk',
    { crv: 'Ed25519', kty: 'OKP', d: kit.secret, x: kit.key },
    { name: 'Ed25519' },
    false,
    ['sign'],
  )
  return { key: kit.key, signature: pack(await crypto.subtle.sign('Ed25519', key, encode(value))) }
}
async function wrap(password: string, salt: string) {
  if (password.length < 12) throw Error('復原密碼至少需要 12 個字元')
  const key = await crypto.subtle.importKey('raw', encode(password), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', iterations: 600000, salt: encode(salt), hash: 'SHA-256' },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
async function seal(value: Kit | Packet, password: string, purpose: string) {
  const salt = randomID(),
    iv = crypto.getRandomValues(new Uint8Array(12))
  return JSON.stringify({
    v: 1,
    salt,
    iv: pack(iv.buffer),
    cipher: pack(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encode(purpose) },
        await wrap(password, salt),
        encode(JSON.stringify(value)),
      ),
    ),
  })
}
async function unseal(file: string, password: string, purpose: string) {
  const { salt, iv, cipher, v } = JSON.parse(file)
  if (v !== 1) throw Error()
  return JSON.parse(
    new TextDecoder().decode(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: unpack(iv), additionalData: encode(purpose) },
        await wrap(password, salt),
        unpack(cipher),
      ),
    ),
  )
}
// Empty additional data keeps existing v1 manuscript kits readable.
const creditPurpose = 'tem-credit-backup-v1'
export const encryptPacket = (packet: Packet, password: string) => seal(packet, password, creditPurpose)
export const decryptPacket = (file: string, password: string): Promise<unknown> =>
  unseal(file, password, creditPurpose)
export const encrypt = (kit: Kit, password: string) => seal(kit, password, '')
export async function decrypt(file: string, password: string) {
  try {
    const kit = await unseal(file, password, '')
    id.parse(kit.id)
    keySchema.parse(kit.key)
    keySchema.parse(kit.secret)
    return kit as Kit
  } catch {
    throw Error('無法解開復原檔，請確認檔案與密碼')
  }
}
const accepted = z.strictObject({ ok: z.literal(true), id })
const acknowledgement = z.union([
  accepted.extend({ duplicate: z.literal(true) }),
  accepted.extend({ seq: z.literal(1), at: z.int().positive() }),
  accepted.extend({ version: z.int().positive(), status: z.enum(Object.values(statuses)) }),
])
export async function send<T>(kit: Kit, request: Action) {
  const { nonce, expires } = await post<{ nonce: string; expires: number }>('challenge')
  const proof = await signature(kit, authorization(kit.key, nonce, expires, request))
  const result = await post<T>('message', { request, nonce, ...proof })
  if (request.action === 'read') return result
  // Validate inside useWrites' delivery callback, before it forgets the
  // operation ID or the author discards any part of a local draft.
  const ack = acknowledgement.safeParse(result)
  if (!ack.success || ack.data.id !== request.id) throw new UnconfirmedWrite()
  if ('duplicate' in ack.data) return result
  if (request.action === 'submit') {
    if (!('seq' in ack.data)) throw new UnconfirmedWrite()
  } else if (
    !('version' in ack.data) ||
    ack.data.version !== request.version + 1 ||
    (request.action === 'revise' && ack.data.status !== statuses.Revised)
  )
    throw new UnconfirmedWrite()
  return result
}
export function download(name: string, s: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([s], { type: 'application/octet-stream' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}
