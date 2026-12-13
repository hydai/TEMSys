// Disposable public editions for the local qualification lab. The verifier
// receives only the source, never the fixture's signing capabilities.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { authorHash, trustMessage, type Catalog } from '../packages/archive.ts'
import { keypair, pack, sha, signed, tree } from '../packages/proofs.ts'
import { blank, canonical, randomID, releaseMessage } from '../packages/shared.ts'

export function samplePublications(includeAuthors = true) {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'qualification-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const publisher = keypair()
    const catalog: Catalog = []
    const articles = [99, 100, 101].map((count) => {
      const article = randomID()
      const author = keypair()
      const draft = {
        ...blank(),
        title: '合成文章 zk',
        markdown: 'ZK ' + 'zk'.repeat(count - 1) + '\n\n```text\nzk\n```\n',
      }
      const { root, files } = pack(article, draft, 1, null)
      const revision = { root, number: 1, previous: null }
      const sign = (data: string) => signed(data, author.privateKey)
      const proof = includeAuthors ? sign(releaseMessage(article, revision, 'author')) : undefined
      const path = join(dir, 'articles', article, 'v1')
      mkdirSync(path, { recursive: true })
      for (const [name, data] of Object.entries(files)) writeFileSync(join(path, name), data)
      writeFileSync(
        join(path, 'signatures.json'),
        canonical({
          publisher: signed(releaseMessage(article, revision, 'publisher'), publisher.privateKey),
          ...(proof && { author: proof }),
        }),
      )
      catalog.push({
        article,
        removed: 0,
        reason: '',
        entries: [{ number: 1, root, summary: '', at: 1, authorHash: authorHash(proof) }],
      })
      return { article, sign }
    })
    const leaves = catalog
      .slice()
      .sort((a, b) => a.article.localeCompare(b.article))
      .map((item) => item.entries[0].root)
    writeFileSync(join(dir, 'batch.json'), canonical({ ...tree(leaves), leaves }))
    function index(folder: string, records: Catalog) {
      mkdirSync(folder, { recursive: true })
      const message = trustMessage(records, [])
      writeFileSync(join(folder, 'catalog.json'), canonical(records))
      writeFileSync(join(folder, 'catalog.sig'), canonical(signed(message, publisher.privateKey)))
      writeFileSync(join(folder, 'publisher.pub'), publisher.key)
      writeFileSync(join(folder, 'glossary.json'), '[]')
      return { dir: folder, snapshot: sha(message) }
    }
    let reference = index(dir, catalog)
    function update(article: string, action: 'correct' | 'retract') {
      const item = catalog.find((item) => item.article === article)!
      if (action === 'retract') {
        item.reason = '測試撤稿'
        item.removed = 3
      } else {
        item.entries.push({
          number: 2,
          root: sha('synthetic correction'),
          at: 2,
          summary: '測試更正',
          authorHash: null,
        })
      }
      reference = index(join(dir, 'reference'), catalog)
    }
    const source = { dir, publisher: publisher.key, reference: () => reference }
    return { source, articles, update, cleanup }
  } catch (err) {
    cleanup()
    throw err
  }
}
