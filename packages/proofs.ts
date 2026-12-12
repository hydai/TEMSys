import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import {
  canonical,
  license,
  normalize,
  releaseMessage,
  type Revision,
  type Draft,
  type Signature,
} from './shared.ts'

export const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex')
export function valid(key: string, data: string, signature: string) {
  try {
    const pub = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' })
    return (
      pub.export({ format: 'jwk' }).x === key &&
      verify(null, Buffer.from(data), pub, Buffer.from(signature, 'base64url'))
    )
  } catch {
    return false
  }
}
export function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    key: publicKey.export({ format: 'jwk' }).x!,
  }
}
export function signed(data: string, privateKey: KeyObject | string): Signature {
  return {
    key: createPublicKey(privateKey).export({ format: 'jwk' }).x!,
    signature: sign(null, Buffer.from(data), privateKey).toString('base64url'),
  }
}
export function pack(article: string, d: Draft, number: number, previous: string | null) {
  const metadata = {
    article_id: article,
    revision: number,
    title: d.title,
    byline: d.byline,
    language: d.language,
    license,
    ...(d.tags.length ? { tags: d.tags } : {}),
    ...(d.assets.length
      ? { assets: d.assets.map((a) => ({ path: 'assets/' + a.name, credit: a.credit, rights: a.rights })) }
      : {}),
  }
  const files: Record<string, Buffer> = {
    'article.md': Buffer.from(normalize(d.markdown)),
    'metadata.json': Buffer.from(canonical(metadata)),
  }
  for (const a of d.assets) files['assets/' + a.name] = Buffer.from(a.data, 'base64')
  const manifest = {
    schema: 'tem-release-v1',
    previous_root: previous,
    files: Object.keys(files)
      .sort()
      .map((path) => ({ path, sha256: sha(files[path]) })),
  }
  files['manifest.json'] = Buffer.from(canonical(manifest))
  return { files, root: sha(files['manifest.json']), manifest, metadata }
}
export function checkRelease(
  article: string,
  r: Revision,
  s: Signature,
  role: 'author' | 'publisher',
  trusted: Set<string>,
) {
  return trusted.has(s.key) && valid(s.key, releaseMessage(article, r, role), s.signature)
}
const leaf = (v: string) => sha(Buffer.concat([Buffer.from([0]), Buffer.from(v, 'hex')]))
const parent = (a: string, b: string) => sha(Buffer.concat([Buffer.from([1]), Buffer.from(a + b, 'hex')]))
type Branch = { side: 'left' | 'right'; hash: string }
export function tree(roots: string[]) {
  if (!roots.length || new Set(roots).size !== roots.length || roots.some((x) => !/^[0-9a-f]{64}$/.test(x)))
    throw Error('批次重複或無效')
  const paths: Branch[][] = roots.map(() => [])
  function build(start: number, n: number): string {
    if (n === 1) return leaf(roots[start])
    const size = 2 ** Math.floor(Math.log2(n - 1))
    const l = build(start, size),
      r = build(start + size, n - size)
    for (let i = start; i < start + n; i++)
      paths[i].push(i < start + size ? { side: 'right', hash: r } : { side: 'left', hash: l })
    return parent(l, r)
  }
  return { root: build(0, roots.length), paths, size: roots.length }
}
export function included(root: string, index: number, batch: { size: number; root: string }, path: Branch[]) {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= batch.size ||
    !Number.isSafeInteger(batch.size) ||
    !/^[0-9a-f]{64}$/.test(root)
  )
    return false
  let value = leaf(root),
    n = batch.size
  const expected: string[] = []
  while (n > 1) {
    const size = 2 ** Math.floor(Math.log2(n - 1))
    if (index < size) {
      expected.push('right')
      n = size
    } else {
      index -= size
      expected.push('left')
      n -= size
    }
  }
  for (const { side, hash } of path) {
    if (expected.pop() !== side || !/^[0-9a-f]{64}$/.test(hash)) return false
    value = side === 'left' ? parent(hash, value) : parent(value, hash)
  }
  return expected.length === 0 && value === batch.root
}
export function zkCount(markdown: string) {
  return normalize(markdown).split('zk').length - 1
}
