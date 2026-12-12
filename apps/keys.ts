import { encode, randomID, authorization, type Action, keySchema, id } from '../packages/shared.ts'
import { post } from './ui.tsx'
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
export async function encrypt(kit: Kit, password: string) {
  const salt = randomID(),
    iv = crypto.getRandomValues(new Uint8Array(12))
  return JSON.stringify({
    v: 1,
    salt,
    iv: pack(iv.buffer),
    cipher: pack(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv },
        await wrap(password, salt),
        encode(JSON.stringify(kit)),
      ),
    ),
  })
}
export async function decrypt(file: string, password: string) {
  try {
    const { salt, iv, cipher, v } = JSON.parse(file)
    if (v !== 1) throw Error()
    const kit = JSON.parse(
      new TextDecoder().decode(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: unpack(iv) },
          await wrap(password, salt),
          unpack(cipher),
        ),
      ),
    )
    id.parse(kit.id)
    keySchema.parse(kit.key)
    keySchema.parse(kit.secret)
    return kit as Kit
  } catch {
    throw Error('無法解開復原檔，請確認檔案與密碼')
  }
}
export async function send<T>(kit: Kit, request: Action) {
  const { nonce, expires } = await post<{ nonce: string; expires: number }>('challenge')
  const proof = await signature(kit, authorization(kit.key, nonce, expires, request))
  return post<T>('message', { request, nonce, ...proof })
}
export function download(name: string, s: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([s], { type: 'application/octet-stream' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}
