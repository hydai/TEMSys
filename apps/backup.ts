import { encode } from '../packages/shared.ts'

// Existing v1 recovery and credit files use the UTF-8 bytes of a hex salt.
export async function backupKey(password: string, salt: Uint8Array<ArrayBuffer>) {
  if (password.length < 12) throw Error('復原密碼至少需要 12 個字元')
  const key = await crypto.subtle.importKey('raw', encode(password), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', iterations: 600000, salt, hash: 'SHA-256' },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}
