import test from 'node:test'
import assert from 'node:assert/strict'
import { PNG } from 'pngjs'
import { blank, draftSchema, type Draft } from '../packages/shared.ts'
import { revision } from '../packages/editorial.ts'
import { render } from '../packages/render.ts'
import { passages } from '../packages/passages.ts'

const draft = (markdown: string): Draft => ({ ...blank(), title: '合成測試', markdown })
test('math macros remain available in one document and never leak into the next', () => {
  const ref = draft('$\\temMacro$')
  const before = render(ref).html
  const own = render(draft('$\\gdef\\temMacro{98765}$\n\n$\\temMacro$')).html
  assert.match(own, /<mn>98765<\/mn>/)
  assert.equal(render(ref).html, before)
})

test('normalized text always fits the archive boundary', () => {
  const exact = '中'.repeat(119999)
  const v = revision(draft(exact), 1, 'local', 1, null, 1)
  assert.equal(v.markdown.length, 120000)
  assert.equal(draftSchema.parse(draft(v.markdown)).markdown, v.markdown)
  const oversize = draft(exact + '文')
  assert.equal(draftSchema.safeParse(oversize).success, false)
  assert.throws(() => revision(oversize, 1, 'local', 1, null, 1))
})

test('attachments must be rendered images with alt text', () => {
  const asset = {
    name: 'image-1.png',
    credit: '作者',
    rights: 'CC0' as const,
    data: PNG.sync.write(new PNG({ width: 1, height: 1 })).toString('base64'),
  }
  const src = 'assets/' + asset.name
  const make = (md: string) => revision({ ...draft(md), assets: [asset] }, 1, 'local', 1, null, 1)
  for (const markdown of [
    src,
    '`' + src + '`',
    '~~~\n![圖](' + src + ')\n~~~',
    '[link](' + src + ')',
    'unused\n\n[image]: ' + src,
  ]) {
    assert.throws(() => make(markdown), /未引用/)
  }
  assert.throws(() => make('![](' + src + ')'), /替代文字/)
  assert.equal(make('![圖][image]\n\n[image]: ' + src).assets.length, 1)
})

test('standalone code blocks have distinct, searchable anchors including highlighted fences', () => {
  const { html } = render(
    draft('~~~rust\nfn rust_only() {}\n~~~\n\n    indented_only\n\n~~~\nplain_only\n~~~'),
  )
  const indexed = passages(html)
  assert.equal(indexed.length, 3)
  assert.equal(new Set(indexed.map((p) => p.anchor)).size, 3)
  for (const [i, word] of ['rust_only', 'indented_only', 'plain_only'].entries()) {
    assert.ok(indexed[i].text.includes(word))
    assert.equal(html.split('id="' + indexed[i].anchor + '"').length, 2)
  }
})
