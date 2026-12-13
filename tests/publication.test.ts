import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { authorHash, trustMessage, verifyPublication, type Catalog } from '../packages/archive.ts'
import { included, keypair, pack, sha, signed, tree } from '../packages/proofs.ts'
import { blank, canonical, releaseMessage } from '../packages/shared.ts'

function fixture(t: TestContext) {
  mkdirSync('.local', { recursive: true })
  const dir = mkdtempSync(resolve('.local', 'proof-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const publisher = keypair(),
    author = keypair()
  const article = 'b'.repeat(32)
  const edition = join(dir, 'articles', article, 'v1')
  mkdirSync(edition, { recursive: true })
  const { files, root } = pack(article, { ...blank(), title: '樹', markdown: 'zkZKzkzk。' }, 1, null)
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(edition, name), bytes)
  const revision = { number: 1, root, previous: null }
  const proofs = {
    author: signed(releaseMessage(article, revision, 'author'), author.privateKey),
    publisher: signed(releaseMessage(article, revision, 'publisher'), publisher.privateKey),
  }
  writeFileSync(join(edition, 'signatures.json'), canonical(proofs))
  // The other article and its two editions are represented solely by their signed records.
  const leaves = [sha('first'), sha('correction'), root]
  const entry = { number: 1, root, summary: '', at: 1, authorHash: authorHash(proofs.author) }
  const catalog: Catalog = [
    { article, entries: [entry], removed: 0, reason: '' },
    {
      article: 'a'.repeat(32),
      entries: leaves.slice(0, 2).map((root, i) => ({
        ...entry,
        root,
        authorHash: null,
        number: i + 1,
        at: i + 1,
      })),
      removed: 0,
      reason: '',
    },
  ]
  const signIndex = (folder: string, records: Catalog) => {
    mkdirSync(folder, { recursive: true })
    const message = trustMessage(records, [])
    writeFileSync(join(folder, 'publisher.pub'), publisher.key)
    writeFileSync(join(folder, 'catalog.json'), canonical(records))
    writeFileSync(join(folder, 'glossary.json'), '[]')
    writeFileSync(join(folder, 'catalog.sig'), canonical(signed(message, publisher.privateKey)))
    return { dir: folder, snapshot: sha(message) }
  }
  const { snapshot } = signIndex(dir, catalog)
  const batch = { ...tree(leaves), leaves }
  writeFileSync(join(dir, 'batch.json'), canonical(batch))
  const verify = (against?: { dir: string; snapshot: string }) =>
    verifyPublication(dir, publisher.key, article, 1, against)
  return { dir, edition, article, root, author, publisher, snapshot, verify, catalog, batch, signIndex }
}

test('one edition and a signed index prove inclusion without other manuscripts or reader code', (t) => {
  const { verify, root, snapshot, author, batch, dir, article, publisher } = fixture(t)
  const proof = verify()
  assert.equal(proof.root, root)
  assert.equal(proof.previous, null)
  assert.equal(proof.author, author.key)
  assert.equal(proof.zkCount, 3)
  assert.equal(proof.comparison, null)
  assert.deepEqual(proof.archive, { snapshot, latest: 1, status: 'latest-in-snapshot' })
  assert.deepEqual(proof.batch, { root: batch.root, size: 3, index: 2, path: batch.paths[2] })
  assert.ok(included(root, 2, proof.batch, proof.batch.path))
  assert.throws(() => verifyPublication(dir, keypair().key, article, 1))
  assert.throws(() => verifyPublication(dir, publisher.key, article, 2))
  assert.throws(() => verifyPublication(dir, publisher.key, '../', 1))
  const fake = [...batch.leaves].reverse()
  writeFileSync(join(dir, 'batch.json'), canonical({ ...tree(fake), leaves: fake }))
  assert.throws(() => verify(), /批次/)
  batch.paths[2][0].side = 'right'
  writeFileSync(join(dir, 'batch.json'), canonical(batch))
  assert.throws(() => verify(), /批次/)
})

test('changed files, extra files, links and ambiguous signed JSON fail closed', (t) => {
  const { dir, edition, verify } = fixture(t)
  for (const file of ['article.md', 'metadata.json', 'manifest.json', 'signatures.json']) {
    const path = join(edition, file)
    const before = readFileSync(path)
    writeFileSync(path, Buffer.concat([before, Buffer.from(' ')]))
    assert.throws(() => verify(), file)
    writeFileSync(path, before)
  }
  const extra = join(edition, 'notes')
  writeFileSync(extra, 'extra')
  assert.throws(() => verify(), /清單外/)
  rmSync(extra)
  const file = join(dir, 'catalog.json')
  const original = readFileSync(file, 'utf8')
  writeFileSync(file, original.replace('"removed":0', '"removed":1,"removed":0'))
  assert.throws(() => verify())
  writeFileSync(file, original)
  writeFileSync(join(dir, 'glossary.json'), '[{}]')
  assert.throws(() => verify(), /簽章/)
  writeFileSync(join(dir, 'glossary.json'), '[]')
  symlinkSync(file, extra)
  assert.throws(() => verify(), /連結/)
})

test('comparison requires the pinned publisher, snapshot and unaltered article history', (t) => {
  const { dir, article, publisher, verify, catalog, signIndex } = fixture(t)
  const reference = join(dir, 'reference')
  const current = signIndex(reference, catalog)
  assert.equal(verify(current).comparison?.status, 'latest-in-snapshot')
  const changed = structuredClone(catalog)
  changed[0].entries[0].root = sha('different history')
  assert.throws(() => verify(signIndex(reference, changed)), /出版歷史/)
  assert.throws(() => verify(signIndex(reference, catalog.slice(1))), /出版歷史/)
  const removed = signIndex(reference, [{ ...catalog[0], removed: 2, reason: '撤稿' }])
  assert.throws(() => verify(current), /摘要/)
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [resolve('dist/reader/verify.mjs'), dir, publisher.key, article, ...args], {
      cwd: dir,
      encoding: 'utf8',
    })
  const ok = run('1', '--against', reference, removed.snapshot)
  assert.equal(ok.status, 0)
  assert.equal(JSON.parse(ok.stdout).comparison.status, 'retracted')
  assert.equal(run('01').status, 2)
  assert.equal(run('1', '--against', reference).status, 2)
  const fail = run('1', '--against', 'not-the-reference', removed.snapshot)
  assert.equal(fail.status, 1)
  assert.equal(fail.stdout, '')
  assert.doesNotMatch(fail.stderr, /not-the-reference|proof-/)
})
