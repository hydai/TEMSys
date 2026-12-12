import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  blank,
  canonical,
  draftSchema,
  id,
  license,
  signatureSchema,
  text,
  optionalText,
  type Draft,
  type Signature,
} from './shared.ts'
import { checkRelease, pack, sha, tree, valid } from './proofs.ts'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
const entry = z.strictObject({
  number: z.int().positive(),
  root: digest,
  // Missing only on old catalogs. Offline verification rejects such editions.
  authorHash: digest.nullable().optional(),
  summary: optionalText(300),
  at: z.int().positive(),
})
export const catalogSchema = z.array(
  z.strictObject({
    article: id,
    entries: z.array(entry).min(1),
    reason: optionalText(300),
    removed: z.int().nonnegative(),
  }),
)
export type Catalog = z.infer<typeof catalogSchema>
export type Edition = {
  item: Catalog[number]
  entry: Catalog[number]['entries'][number]
  draft: Draft
  path: string
}
export function loadCatalog(dir: string): Catalog {
  const file = join(dir, 'catalog.json')
  return existsSync(file) ? catalogSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : []
}
export function trustMessage(catalog: Catalog, glossary: unknown) {
  return canonical({ purpose: 'tem-index-v1', catalog, glossary })
}
export function list(dir: string, prefix = ''): string[] {
  if (!lstatSync(dir).isDirectory()) throw Error('無效的目錄')
  return readdirSync(dir)
    .flatMap((name) => {
      const stat = lstatSync(join(dir, name))
      if (stat.isSymbolicLink() || !(stat.isFile() || stat.isDirectory())) throw Error('禁止連結與特殊檔案')
      return stat.isDirectory() ? list(join(dir, name), prefix + name + '/') : [prefix + name]
    })
    .sort()
}
export function authorHash(author?: Signature) {
  return author ? sha(canonical(author)) : null
}
export function readerDigest(dir: string) {
  return sha(canonical(list(dir).map((name) => [name, sha(readFileSync(join(dir, name)))])))
}
const metaSchema = z.strictObject({
  article_id: id,
  revision: z.int().positive(),
  title: text(120),
  byline: text(40),
  language: draftSchema.shape.language,
  license: z.literal(license),
  tags: draftSchema.shape.tags.optional(),
  assets: z
    .array(
      z.strictObject({
        path: z.string().regex(/^assets\/image-\d{1,2}\.png$/),
        credit: text(140),
        rights: text(40),
      }),
    )
    .max(6)
    .optional(),
})
export function inspect(dir: string, trusted: Set<string>) {
  if (!lstatSync(dir).isDirectory()) throw Error('無效的目錄')
  for (const file of ['catalog.json', 'catalog.sig', 'glossary.json', 'publisher.pub', 'README.md']) {
    if (!lstatSync(join(dir, file)).isFile()) throw Error('無效的公開檔案')
  }
  list(join(dir, 'reader'))
  const read = (p: string) => readFileSync(join(dir, p), 'utf8')
  const catalog = loadCatalog(dir)
  const glossary = JSON.parse(read('glossary.json'))
  const auth = signatureSchema.parse(JSON.parse(read('catalog.sig')))
  if (
    read('publisher.pub') !== auth.key ||
    !trusted.has(auth.key) ||
    !valid(auth.key, trustMessage(catalog, glossary), auth.signature)
  )
    throw Error('目錄簽章不符')
  if (new Set(catalog.map((i) => i.article)).size !== catalog.length) throw Error('重複文章識別碼')
  const editions: Edition[] = []
  const expected: string[] = []
  const actual = existsSync(join(dir, 'articles')) ? list(join(dir, 'articles'), 'articles/') : []
  for (const item of catalog) {
    if (item.removed) continue
    let previous: string | null = null
    let number = 0
    for (const entry of item.entries) {
      if (++number !== entry.number) throw Error('版本不連續')
      const path = 'articles/' + item.article + '/v' + entry.number + '/'
      const meta = metaSchema.parse(JSON.parse(read(path + 'metadata.json')))
      const d = draftSchema.parse({
        ...blank(),
        ...{ title: meta.title, language: meta.language, byline: meta.byline, tags: meta.tags ?? [] },
        markdown: read(path + 'article.md'),
        assets:
          meta.assets?.map((a) => ({
            name: a.path.slice(7),
            credit: a.credit,
            rights: a.rights,
            data: readFileSync(join(dir, path, a.path)).toString('base64'),
          })) ?? [],
      })
      const { files, root } = pack(item.article, d, entry.number, previous)
      if (entry.root !== root) throw Error('清單與目錄摘要不符')
      for (const [name, data] of Object.entries(files)) {
        expected.push(path + name)
        if (!readFileSync(join(dir, path + name)).equals(data)) throw Error('檔案驗證失敗 ' + path + name)
      }
      const proofs = z
        .strictObject({ publisher: signatureSchema, author: signatureSchema.optional() })
        .parse(JSON.parse(read(path + 'signatures.json')))
      const r = { ...d, number: entry.number, previous, root, seq: entry.number, created: entry.at }
      if (!checkRelease(item.article, r, proofs.publisher, 'publisher', trusted))
        throw Error('發行者簽章無效')
      if (entry.authorHash !== authorHash(proofs.author)) throw Error('作者簽章與出版目錄不符')
      if (
        proofs.author &&
        !checkRelease(item.article, r, proofs.author, 'author', new Set([proofs.author.key]))
      )
        throw Error('作者簽章無效')
      expected.push(path + 'signatures.json')
      previous = root
      editions.push({ item, entry, draft: d, path })
    }
  }
  if (canonical(actual) !== canonical(expected.sort())) throw Error('發現清單外檔案或缺漏')
  const ordered = [...editions].sort(
    (a, b) => a.item.article.localeCompare(b.item.article) || a.entry.number - b.entry.number,
  )
  const batch = ordered.length
    ? { ...tree(ordered.map((e) => e.entry.root)), leaves: ordered.map((e) => e.entry.root) }
    : null
  return { catalog, editions, glossary, batch, auth: auth as Signature }
}
