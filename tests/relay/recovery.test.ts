import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { zipSync } from 'fflate'
import { scratch } from './fixture.ts'
import { downloads, handoff, saveHandoff } from './handoff.ts'
import { capture } from './replacement.ts'
import { rehearse } from './standby.ts'

delete process.env.TEM_MIRROR
delete process.env.TEM_REVIEWED_LEGACY_TIP
const origin = 'http://127.0.0.1:4175'
process.env.TEM_READER_ORIGIN = origin

test('a replacement issuer and editorial service resume from independent recovery points', async (t) => {
  const archives = scratch(t)
  const material = await capture(archives)
  const restored = await rehearse(t, archives, material)
  const result = handoff(scratch(t), material, restored, origin)
  t.diagnostic('Both approved revisions verified against the public mirror and both downloads.')
  const { dir, digest } = saveHandoff(result, scratch(t))
  const verify = (hash: string) => spawnSync(process.execPath, ['tools/verify-handoff.ts', dir, hash]).status
  assert.equal(verify(digest), 0)
  assert.equal(verify('0'.repeat(64)), 1)
  for (const name of ['library.bundle', 'offline.zip', 'source.zip', 'report.json'] as const) {
    writeFileSync(join(dir, name), 'damaged')
    assert.equal(verify(digest), 1)
    writeFileSync(join(dir, name), result[name])
  }
  writeFileSync(join(dir, 'backup.tem'), 'private')
  assert.equal(verify(digest), 1)
  if (process.env.TEM_LAB_HANDOFF === '1') {
    const saved = saveHandoff(result, '.local')
    t.diagnostic(saved.dir + '/report.json SHA-256 ' + saved.digest)
  }
})

test('an offline download must carry the matching source and intact file checksums', () => {
  const source = Buffer.from(zipSync({ 'article.md': Buffer.from('approved') }))
  const offline = (nested: Buffer) =>
    Buffer.from(
      zipSync({
        'source.zip': nested,
        'checksums.txt': Buffer.from('stale'),
        'article.md': Buffer.from('different'),
      }),
    )
  assert.throws(() => downloads(source, offline(Buffer.from('old'))), /different source/)
  assert.throws(() => downloads(source, offline(source)), /invalid offline checksums/)
})
