import test from 'node:test'
import assert from 'node:assert/strict'
import { blank, media, licenseURL, type Revision } from '../packages/shared.ts'
import { mediaSources, storyboard, adaptation } from '../packages/media.ts'

const article = 'a'.repeat(32)
function edition(markdown: string): Revision {
  return {
    ...blank(),
    title: '首行\n次行',
    byline: '合成作者',
    markdown,
    seq: 7,
    number: 2,
    created: 0,
    previous: 'b'.repeat(64),
    root: 'c'.repeat(64),
    explanation: 'PRIVATE_AI',
    source: 'PRIVATE_SOURCE',
  }
}

test('storyboard keeps separate references to identical sentences and the tail of a long passage', () => {
  const long = '甲'.repeat(85) + '🌲'
  const r = edition('同文。同文。\n\n' + long + '最後一句。\n\n同文。')
  assert.deepEqual(mediaSources(r), [
    { id: 'passage-1/1', text: '同文。' },
    { id: 'passage-1/2', text: '同文。' },
    { id: 'passage-2/1', text: long },
    { id: 'passage-2/2', text: '最後一句。' },
    { id: 'passage-3/1', text: '同文。' },
  ])
  const job = storyboard(r, '摘要', ['passage-3/1', 'passage-2/2', 'passage-1/2'])
  assert.equal(job.content, '首行 次行\n同文。\n最後一句。\n同文。')
  const summary = adaptation(r, article, '摘要', job.content, job.clips)
  assert.equal(summary.filename, 'summary.txt')
  assert.ok(summary.content.includes('1 · read/' + article + '/v2/index.html#passage-3 · 片段 1'))
  assert.ok(summary.content.includes('3 · read/' + article + '/v2/index.html#passage-1 · 片段 2'))
})

test('all official formats credit the approved edition and exclude private fields and unselected text', () => {
  const r = edition(
    ['開頭。', '相同。', '段三。', '段四。', '段五。', '段六。', 'UNUSED。', '<script>晚段</script>。'].join(
      '\n\n',
    ),
  )
  for (const kind of media) {
    const limit = { 動畫: 6, 音訊: 6, 宣傳: 2, 摘要: 4 }[kind]
    assert.equal(storyboard(r, kind).clips.length, limit)
    assert.throws(() =>
      storyboard(
        r,
        kind,
        mediaSources(r)
          .slice(0, limit + 1)
          .map((c) => c.id),
      ),
    )
    const job = storyboard(r, kind, ['passage-8/1', 'passage-2/1'])
    const { content } = adaptation(r, article, kind, job.content, job.clips)
    assert.doesNotMatch(content, /PRIVATE_|UNUSED|開頭/)
    for (const field of [article, r.root, r.byline, 'CC BY-SA 4.0', licenseURL, 'v2/index.html#passage-8'])
      assert.ok(content.includes(field))
    if (kind !== '摘要') {
      assert.ok(content.includes('&lt;script&gt;晚段&lt;/script&gt;'))
      assert.ok(!content.includes('<script>晚段'))
      assert.equal(content.includes('speechSynthesis'), kind === '音訊')
      assert.equal(content.includes('播放控制'), kind !== '音訊')
    }
  }
})

test('storyboard rejects a title without usable body text and invalid or repeated sources', () => {
  assert.throws(() => storyboard(edition('---\n'), '動畫'))
  const r = edition('正文。')
  for (const clips of [[], ['passage-1/0'], ['passage-2/1'], ['passage-1/1', 'passage-1/1'], ['自訂文案']])
    assert.throws(() => storyboard(r, '動畫', clips))
})
