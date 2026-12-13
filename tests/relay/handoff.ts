// The controller can join the synthetic stores. Only these four files leave it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { authorHash, inspect, readerDigest, type Edition } from '../../packages/archive.ts'
import { sha } from '../../packages/proofs.ts'
import { git, mainTip } from '../../packages/publisher.ts'
import { recipientCheckpoint } from '../../packages/recipients.ts'
import { canonical, eligibility, policy, type Row } from '../../packages/shared.ts'
import { pin } from './fixture.ts'
import type { capture } from './replacement.ts'
import type { rehearse } from './standby.ts'

type Material = Awaited<ReturnType<typeof capture>>
type Restored = Awaited<ReturnType<typeof rehearse>>

function approved(dir: string, row: Row, editions: Edition[]) {
  assert.equal(row.status, 'Published')
  assert.deepEqual(row.votes, ['reviewer'])
  assert.equal(row.editor, 'editor')
  assert.deepEqual(
    row.threads.map((t) => [t.required, t.state]),
    [[true, 'resolved']],
  )
  assert.equal(row.releases.length, 1)
  const [release] = row.releases
  assert.equal(release.seq, 2)
  assert.equal(release.seq, row.revision.seq)
  assert.equal(release.number, 1)
  assert.equal(release.root, row.revision.root)
  assert.equal(release.consent?.root, release.root)
  assert.equal(release.consent.policy, policy)
  assert.ok(release.consent.signature)
  const edition = editions.find((e) => e.item.article === row.article)
  assert.ok(edition)
  assert.equal(edition.entry.root, release.root)
  assert.equal(edition.entry.authorHash, authorHash(release.consent.signature))
  assert.equal(edition.entry.number, release.number)
  assert.equal(edition.draft.markdown, row.revision.markdown)
  assert.equal(
    git(dir, 'log', '-1', '--format=%H', '--diff-filter=A', '--', edition.path + 'article.md'),
    release.commit,
  )
  return {
    article: row.article,
    status: row.status,
    approvedRevision: release.seq,
    edition: release.number,
    root: release.root,
    commit: release.commit,
    eligibility: eligibility(row.revision),
  }
}

function hashes(files: Record<string, Uint8Array>) {
  return Object.keys(files)
    .sort()
    .map((name) => sha(files[name]) + '  ' + name + '\n')
    .join('')
}

// ZIP timestamps can change between builds. Compare every uncompressed file,
// including the nested source package, and check each copy's own checksum list.
export function downloads(source: Buffer, offline: Buffer) {
  const originals = unzipSync(source)
  const { 'source.zip': nested, 'checksums.txt': checksums, ...pages } = unzipSync(offline)
  assert.ok(nested && source.equals(nested), 'offline copy contains a different source archive')
  assert.ok(
    checksums && Buffer.from(checksums).toString() === hashes({ ...pages, 'source.zip': nested }),
    'invalid offline checksums',
  )
  for (const [name, data] of Object.entries(originals))
    assert.ok(pages[name] && Buffer.from(pages[name]).equals(data), 'source and offline files differ')
  return { originals, pages, sourceTree: sha(hashes(originals)), offlineTree: sha(hashes(pages)) }
}

export function handoff(tmp: string, material: Material, restored: Restored, origin: string) {
  const { db, elapsed, payment, fresh } = restored
  const { publisher, published, inReview } = material
  const rows = [published, inReview].map((person) => db.getPaper(person.id)!.row)
  const tip = mainTip(db)
  const mirror = join(db.dir, 'mirror')
  assert.equal(readFileSync(join(mirror, 'LATEST'), 'utf8'), tip)
  const bundle = join(mirror, tip + '.bundle')
  const dir = join(tmp, 'library')
  git(tmp, 'clone', '--quiet', '--branch', 'main', bundle, dir)
  assert.equal(git(dir, 'rev-parse', 'HEAD'), tip)
  const reader = readFileSync('dist/reader.sha256', 'utf8')
  assert.equal(readerDigest(join(dir, 'reader')), reader)
  const { editions, catalog, batch } = inspect(dir, new Set([publisher]))
  assert.equal(catalog.length, 2)
  assert.equal(editions.length, 2)
  const articles = rows.map((row) => approved(dir, row, editions))

  const output = join(tmp, 'rebuilt')
  execFileSync(
    process.execPath,
    [
      '--permission',
      '--allow-fs-read=' + dir,
      '--allow-fs-read=' + output + '*',
      '--allow-fs-write=' + output + '*',
      'reader/rebuild.mjs',
      publisher,
      output,
      origin,
    ],
    { cwd: dir, env: { PATH: process.env.PATH }, timeout: 120000 },
  )
  const read = (folder: string, name: string) => readFileSync(join(folder, name))
  const site = join(db.dir, 'site')
  const source = read(site, 'source.zip')
  const offline = read(site, 'offline.zip')
  const actual = downloads(source, offline)
  const rebuilt = downloads(read(output, 'source.zip'), read(output, 'offline.zip'))
  assert.equal(actual.sourceTree, rebuilt.sourceTree)
  assert.equal(actual.offlineTree, rebuilt.offlineTree)
  assert.equal(Buffer.from(actual.originals['batch.json']).toString(), canonical(batch))
  const { index } = JSON.parse(Buffer.from(actual.pages['search.json']).toString())
  assert.deepEqual(index.map((e: { root: string }) => e.root).sort(), articles.map((a) => a.root).sort())
  const html = Buffer.from(actual.pages['read/' + articles[0].article + '/index.html']).toString()
  for (const marker of ['assets/image-1.png', 'shiki', 'katex', 'sameDigest'])
    assert.ok(html.includes(marker))

  const privateValues = [
    'PRIVATE_',
    '-----BEGIN PRIVATE KEY-----',
    'wallet:',
    '復原後新稿',
    '全新合成稿',
    ...db
      .papers()
      .flatMap((row) => [
        row.id,
        db.getPaper(row.id)!.key,
        row.submissionOp!,
        ...row.threads.flatMap((t) => [t.id, ...t.messages.map((m) => m.body)]),
      ]),
    ...material.spent.flatMap((c) => [c.message, c.proof]),
    material.usedGrant,
    material.unusedGrant,
    material.pending.request.grant,
    material.receipt.digest,
    material.receipt.previous!,
    material.checkpoint,
    fresh.digest,
    recipientCheckpoint(fresh),
  ]
  function check(data: Buffer | string) {
    for (const value of privateValues) assert.ok(value && !data.includes(value), 'private marker in handoff')
  }
  // The reader is pinned above. Check every ancestor also used that tree.
  const readerTree = git(dir, 'rev-parse', 'HEAD:reader')
  for (const commit of git(dir, 'rev-list', 'HEAD').split('\n'))
    assert.equal(git(dir, 'rev-parse', commit + ':reader'), readerTree)
  check(git(dir, 'log', '--all', '--format=fuller', '--patch', '--text', '--', '.', ':(exclude)reader'))
  for (const [name, data] of Object.entries(actual.pages)) {
    check(name)
    check(Buffer.from(data))
  }

  const artifacts = { 'library.bundle': readFileSync(bundle), 'source.zip': source, 'offline.zip': offline }
  const report = {
    format: 'tem-handoff-v1',
    scope: 'local-synthetic',
    policy,
    node: process.version,
    codeSha256: sha(
      canonical([
        ...['apps', 'packages', 'tests/relay', 'tools'].map(readerDigest),
        sha(readFileSync('package.json')),
        sha(readFileSync('package-lock.json')),
      ]),
    ),
    authorSha256: pin,
    readerSha256: reader,
    publisher,
    tip,
    origin,
    articles,
    recovery: {
      serviceReadyMs: elapsed,
      resumedRevision: articles[1].approvedRevision,
      spentCreditsRejected: 2,
      interruptedIssuanceRecovered: true,
      jointRollbackDetected: true,
    },
    royalty: {
      network: 'synthetic-v2',
      levels: [20, 80],
      status: payment.status,
      units: payment.units,
      priorRecipientDenied: true,
      priorSimulationDenied: true,
    },
    rebuild: { sourceTree: actual.sourceTree, offlineTree: actual.offlineTree },
    sha256: Object.fromEntries(Object.entries(artifacts).map(([name, data]) => [name, sha(data)])),
    privacy: {
      crossReadsDenied: 2,
      unassignedReadDenied: true,
      privateMarkersFound: 0,
      limits: [
        '單機合成演練，控制程序能關聯兩端。',
        '標記檢查無法排除時序、文風、串通及後續資金流關聯。',
        '真人投稿與實際領款仍暫緩。',
      ],
    },
  }
  const json = JSON.stringify(report, null, 2) + '\n'
  check(json)
  return { ...artifacts, 'report.json': Buffer.from(json) }
}

export function saveHandoff(files: ReturnType<typeof handoff>, parent: string) {
  const dir = mkdtempSync(join(parent, 'handoff-'))
  try {
    for (const name of ['library.bundle', 'source.zip', 'offline.zip', 'report.json'] as const)
      writeFileSync(join(dir, name), files[name], { flag: 'wx' })
    return { dir, digest: sha(files['report.json']) }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
