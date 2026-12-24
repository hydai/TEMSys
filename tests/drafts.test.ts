import assert from 'node:assert/strict'
import { createDecipheriv, pbkdf2Sync, randomFillSync } from 'node:crypto'
import test from 'node:test'
import { PNG } from 'pngjs'
import { decryptDraft, draftBase, encryptDraft } from '../apps/draft-file.ts'
import { submissionIssue } from '../apps/draft-validation.ts'
import { pack } from '../packages/proofs.ts'
import { blank, draftSchema, type Draft, type Revision } from '../packages/shared.ts'

const password = 'draft-test-passphrase'
const text = { ...blank(), title: '草稿測試', markdown: '正文' }
const revision = (article: string, seq: number): Revision => ({
  ...text,
  number: 1,
  previous: null,
  created: 1,
  seq,
  root: pack(article, text, 1, null).root,
})

test('submission feedback identifies the failing field without repeating personal data', () => {
  function problem(fields: Partial<Draft>) {
    const draft = { ...text, ...fields }
    const result = draftSchema.safeParse(draft)
    assert.ok(!result.success)
    return submissionIssue(draft, result.error)
  }
  const article: Partial<Draft> = {
    title: '',
    markdown: '# Hi\n## Hello\n\n- 1\n- 2\n- 3',
    ai: '大綱建議',
    explanation: '討論大綱',
    tags: ['ZK'],
  }
  assert.deepEqual(problem(article), { field: 'title', message: '請填寫文章標題' })
  assert.ok(draftSchema.safeParse({ ...text, ...article, title: 'Hi' }).success)
  assert.match(problem({ title: '過'.repeat(121) }).message, /文章標題最多 120/)
  assert.equal(problem({ byline: '  ' }).field, 'byline')
  assert.equal(problem({ markdown: '\n' }).field, 'markdown')
  assert.equal(problem({ ai: '大綱建議' }).field, 'explanation')
  assert.equal(problem({ prior: true }).field, 'source')
  assert.match(problem({ tags: ['ZK', ''] }).message, /空白標籤/)
  assert.match(problem({ tags: Array(7).fill('ZK') }).message, /六個/)
  const privateText = problem({ markdown: 'writer@example.test' })
  assert.match(privateText.message, /內文.*信箱/)
  assert.doesNotMatch(privateText.message, /writer@example.test/)
  const rights = 'CC0' as const
  const image = problem({
    assets: [
      { name: 'image-1.png', data: 'AAAA', rights, credit: '自行繪製' },
      { name: 'image-2.png', data: 'AAAA', rights, credit: '' },
    ],
  })
  assert.equal(image.index, 1)
  assert.match(image.message, /image-2.png/)
})

test('an unfinished draft round-trips verbatim with six attachments and no submission state', async () => {
  const png = new PNG({ width: 300, height: 300 })
  randomFillSync(png.data)
  const data = PNG.sync.write(png).toString('base64')
  const draft: Draft = {
    ...blank(),
    title: '  未完成  ',
    byline: '',
    markdown: '\ufeff\r\n🌳  \n' + 'x'.repeat(119980),
    ai: '部分生成',
    explanation: '',
    tags: ['合成', ''],
    language: 'ja',
    prior: true,
    source: '',
    reward: '捐給 TEM',
    assets: Array.from({ length: 6 }, (_, i) => ({
      name: 'image-' + (i + 1) + '.png',
      data,
      credit: '',
      rights: 'CC0',
    })),
  }
  assert.ok(!draftSchema.safeParse(draft).success)
  const file = await encryptDraft(draft, null, password)
  assert.ok(file.size > 500000)
  const bytes = Buffer.from(await file.arrayBuffer())
  assert.ok(!bytes.includes('未完成') && !bytes.includes('image-1.png'))
  assert.deepEqual(await decryptDraft(file, password, null), { base: null, draft })
  const copy = await encryptDraft(draft, null, password)
  assert.ok(!bytes.equals(Buffer.from(await copy.arrayBuffer())))
  const purpose = Buffer.from('tem-draft-v1')
  assert.ok(bytes.subarray(0, 12).equals(purpose))
  const key = pbkdf2Sync(password, bytes.subarray(12, 28), 600000, 32, 'sha256')
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(28, 40))
  decipher.setAAD(purpose)
  decipher.setAuthTag(bytes.subarray(-16))
  const plain = Buffer.concat([decipher.update(bytes.subarray(40, -16)), decipher.final()])
  assert.deepEqual(JSON.parse(plain.toString()), { base: null, draft })
})

test('a restored revision needs the original sequence and root even with identical manuscript text', async () => {
  const first = revision('a'.repeat(32), 1)
  const next = revision('a'.repeat(32), 2)
  const row = { revision: next, history: [first] }
  const base = draftBase(row, 1)
  const file = await encryptDraft(text, base, password)
  assert.deepEqual(await decryptDraft(file, password, row), { base, draft: text })
  assert.deepEqual(draftBase({ ...row, history: [], discarded: [first] }, 1), base)
  await assert.rejects(decryptDraft(file, password, null), /逐稿復原包/)
  await assert.rejects(decryptDraft(file, password, { revision: next, history: [] }), /找不到/)
  await assert.rejects(
    decryptDraft(file, password, { revision: revision('b'.repeat(32), 1), history: [] }),
    /不符/,
  )
  await assert.rejects(decryptDraft(await encryptDraft(text, null, password), password, row), /撰寫新稿/)
})

test('damaged files, oversized input and non-draft fields fail closed', async () => {
  await assert.rejects(encryptDraft(text, null, 'short'), /12/)
  for (const extra of [
    { kit: 'secret' },
    { invite: 'secret' },
    { assets: [{ name: 'image-1.png', credit: '', rights: 'CC0', data: '!'.repeat(44) }] },
  ])
    await assert.rejects(encryptDraft({ ...text, ...extra } as Draft, null, password), /無法備份/)
  const file = await encryptDraft(text, null, password)
  await assert.rejects(decryptDraft(file, password + '!', null), /無法解開/)
  await assert.rejects(decryptDraft(new Blob([new Uint8Array(20_000_001)]), password, null), /20 MB/)
  const bytes = new Uint8Array(await file.arrayBuffer())
  for (const index of [0, 12, 28, 40, bytes.length - 1]) {
    const bad = bytes.slice()
    bad[index] ^= 1
    await assert.rejects(decryptDraft(new Blob([bad]), password, null), /無法解開/)
  }
})
