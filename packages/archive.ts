import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  blank,
  canonical,
  draftSchema,
  id,
  keySchema,
  license,
  signatureSchema,
  text,
  optionalText,
  type Draft,
  type Signature,
} from './shared.ts'
import { checkRelease, included, pack, sha, tree, valid, zkCount } from './proofs.ts'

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
function readCanonical<T>(file: string, schema: z.ZodType<T>): T {
  const bytes = readFileSync(file)
  const value = schema.parse(JSON.parse(bytes.toString('utf8')))
  if (!bytes.equals(Buffer.from(canonical(value)))) throw Error('非標準的公開資料格式')
  return value
}
function signedIndex(dir: string, trusted: Set<string>) {
  if (!lstatSync(dir).isDirectory()) throw Error('無效的目錄')
  for (const file of ['catalog.json', 'catalog.sig', 'glossary.json', 'publisher.pub']) {
    if (!lstatSync(join(dir, file)).isFile()) throw Error('無效的公開檔案')
  }
  const catalog = readCanonical(join(dir, 'catalog.json'), catalogSchema)
  const glossary = readCanonical(join(dir, 'glossary.json'), z.array(z.unknown()))
  const auth = readCanonical(join(dir, 'catalog.sig'), signatureSchema)
  const message = trustMessage(catalog, glossary)
  if (
    readFileSync(join(dir, 'publisher.pub'), 'utf8') !== auth.key ||
    !trusted.has(auth.key) ||
    !valid(auth.key, message, auth.signature)
  )
    throw Error('目錄簽章不符')
  if (new Set(catalog.map((i) => i.article)).size !== catalog.length) throw Error('重複文章識別碼')
  for (const item of catalog)
    if (item.entries.some((entry, i) => entry.number !== i + 1)) throw Error('版本不連續')
  return { catalog, glossary, auth, snapshot: sha(message) }
}

// The signed catalog defines all leaves, including prior editions of live
// articles. Never infer membership from the untrusted batch file alone.
function catalogBatch(catalog: Catalog) {
  const leaves = catalog
    .filter((item) => !item.removed)
    .sort((a, b) => (a.article < b.article ? -1 : a.article > b.article ? 1 : 0))
    .flatMap((item) => item.entries.map((entry) => entry.root))
  return leaves.length ? { ...tree(leaves), leaves } : null
}

function readEdition(dir: string, item: Catalog[number], entry: Edition['entry'], trusted: Set<string>) {
  const read = (p: string) => readFileSync(join(dir, p), 'utf8')
  const previous = item.entries[entry.number - 2]?.root ?? null
  const expected: string[] = []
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
  const proofs = readCanonical(
    join(dir, path, 'signatures.json'),
    z.strictObject({ publisher: signatureSchema, author: signatureSchema.optional() }),
  )
  const r = { ...d, number: entry.number, previous, root, seq: entry.number, created: entry.at }
  if (!checkRelease(item.article, r, proofs.publisher, 'publisher', trusted)) throw Error('發行者簽章無效')
  if (entry.authorHash !== authorHash(proofs.author)) throw Error('作者簽章與出版目錄不符')
  if (proofs.author && !checkRelease(item.article, r, proofs.author, 'author', new Set([proofs.author.key])))
    throw Error('作者簽章無效')
  expected.push(path + 'signatures.json')
  return { edition: { item, entry, draft: d, path }, expected, author: proofs.author?.key ?? null }
}

export function inspect(dir: string, trusted: Set<string>) {
  const index = signedIndex(dir, trusted)
  if (!lstatSync(join(dir, 'README.md')).isFile()) throw Error('無效的公開檔案')
  list(join(dir, 'reader'))
  const editions: Edition[] = []
  const expected: string[] = []
  const actual = existsSync(join(dir, 'articles')) ? list(join(dir, 'articles'), 'articles/') : []
  for (const item of index.catalog) {
    if (item.removed) continue
    for (const entry of item.entries) {
      const checked = readEdition(dir, item, entry, trusted)
      expected.push(...checked.expected)
      editions.push(checked.edition)
    }
  }
  if (canonical(actual) !== canonical(expected.sort())) throw Error('發現清單外檔案或缺漏')
  return { ...index, editions, batch: catalogBatch(index.catalog) }
}

function disposition(item: Catalog[number], number: number, snapshot: string) {
  const latest = item.entries.length
  return {
    snapshot,
    latest,
    status: item.removed ? 'retracted' : number < latest ? 'superseded' : 'latest-in-snapshot',
  }
}

// No network or executable assets are needed. Only the requested edition
// must be present, with the complete signed index and its derived batch.
export function verifyPublication(
  dir: string,
  publisher: string,
  article: string,
  number: number,
  against?: { dir: string; snapshot: string },
) {
  const trusted = new Set([keySchema.parse(publisher)])
  id.parse(article)
  z.int().positive().parse(number)
  const { catalog, snapshot } = signedIndex(dir, trusted)
  const item = catalog.find((i) => i.article === article)
  const entry = item?.entries[number - 1]
  if (!item || item.removed || !entry) throw Error('此目錄未收錄指定版本的公開內容')
  for (const folder of [join(dir, 'articles'), join(dir, 'articles', article)])
    if (!lstatSync(folder).isDirectory()) throw Error('無效的文章目錄')
  const folder = join(dir, 'articles', article, 'v' + number)
  const files = list(folder)
  const { edition, expected, author } = readEdition(dir, item, entry, trusted)
  if (canonical(files.map((name) => edition.path + name)) !== canonical(expected.sort()))
    throw Error('發現清單外檔案或缺漏')

  const batch = catalogBatch(catalog)
  const file = join(dir, 'batch.json')
  if (!batch || !lstatSync(file).isFile() || !readFileSync(file).equals(Buffer.from(canonical(batch))))
    throw Error('批次與簽署目錄不符')
  const index = batch.leaves.indexOf(entry.root)
  const path = batch.paths[index]
  if (!included(entry.root, index, batch, path)) throw Error('無法核對批次路徑')

  // An old signature cannot tell us which catalog is current. A separate
  // reference must match a pinned snapshot and retain this article's history.
  let comparison = null
  if (against) {
    const reference = signedIndex(against.dir, trusted)
    const other = reference.catalog.find((i) => i.article === article)
    if (
      against.snapshot !== reference.snapshot ||
      !other ||
      canonical(other.entries.slice(0, item.entries.length)) !== canonical(item.entries)
    )
      throw Error('參照目錄與指定摘要或出版歷史不符')
    comparison = disposition(other, number, reference.snapshot)
  }
  return {
    article,
    number,
    root: entry.root,
    previous: item.entries[number - 2]?.root ?? null,
    publisher,
    author,
    zkCount: zkCount(edition.draft.markdown),
    batch: { root: batch.root, size: batch.size, index, path },
    archive: disposition(item, number, snapshot),
    comparison,
  }
}
