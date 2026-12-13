import assert from 'node:assert/strict'
import { test } from 'node:test'
import { candidates, excerpt, topicSearch, type SearchEntry } from '../packages/topics.ts'

function entry(id: string, texts: string[], title = '', tags: string[] = []): SearchEntry {
  return {
    id,
    title,
    tags,
    date: '2026-12-13',
    number: 1,
    root: id.repeat(64),
    byline: '匿名',
    paragraphs: texts.map((text, i) => ({ text, anchor: 'passage-' + (i + 1) })),
  }
}
const glossary = [
  { from: 'Data Availability', to: '資料可用性', aliases: ['DA'] },
  { from: 'Merkle Tree', to: '梅克爾樹', aliases: ['雜湊樹'] },
]

test('different concepts outrank repeated hits, with one result per article and stable ties', () => {
  const repeated = entry('a', Array(2000).fill('DA 資料可用性 Data Availability'))
  const focused = entry('b', ['資料可用性', '使用雜湊樹檢查 DA'])
  const later = entry('c', ['使用雜湊樹檢查 DA'])
  const results = topicSearch('Merkle Tree DA 資料可用性', [repeated, focused, later], glossary)
  assert.deepEqual(
    results.map((r) => r.entry.id),
    ['b', 'c', 'a'],
  )
  assert.equal(results[0].topics.length, 2)
  assert.equal(results[0].passages[0].anchor, 'passage-2')
  assert.equal(results[2].topics.length, 1)
  assert.equal(results[2].passages.length, 12)
  const selected = candidates(results)
  assert.equal(selected.length, 12)
  assert.deepEqual(
    selected.slice(0, 4).map((c) => c.entry.id),
    ['b', 'c', 'a', 'b'],
  )
})

test('use the longest approved phrase and avoid matching acronym fragments or evaluating regex syntax', () => {
  const index = [
    entry('a', ['database and metadata']),
    entry('b', ['資料可用性']),
    entry('c', ['普通資料']),
    entry('d', ['DA']),
  ]
  const terms = [...glossary, { from: 'Data', to: '資料', aliases: [] }]
  assert.deepEqual(
    topicSearch('DA', index, []).map((r) => r.entry.id),
    ['d'],
  )
  for (const q of ['Data Availability', 'DA', '資料可用性']) {
    assert.deepEqual(
      topicSearch(q, index, terms)
        .map((r) => r.entry.id)
        .sort(),
      ['b', 'd'],
    )
  }
  assert.deepEqual(
    topicSearch('Data Availability', index, []).filter((r) => r.entry.id === 'b'),
    [],
  )
  const literal = [{ from: 'a[b]+', to: '常值', aliases: ['.*'] }]
  assert.equal(
    topicSearch('常值', [entry('x', ['aaaa', 'a[b]+']), entry('y', ['abcd'])], literal)[0].passages[0].anchor,
    'passage-2',
  )
  assert.equal(topicSearch('.*', [entry('x', ['not generic'])], literal).length, 0)
})

test('approved translations share one concept regardless of glossary order', () => {
  const entries = [entry('a', ['資料可用性']), entry('b', ['データ可用性'])]
  const terms = [...glossary, { from: 'Data Availability', to: 'データ可用性', aliases: [] }]
  for (const list of [terms, [...terms].reverse()]) {
    const results = topicSearch('DA データ可用性', entries, list)
    assert.deepEqual(
      results.map((r) => r.topics),
      [['DA'], ['DA']],
    )
  }
})

test('specific technical identifiers avoid near misses and retain mixed-language matches', () => {
  for (const [q, miss] of [
    ['EIP-4844', 'EIP-1559 and 4844'],
    ['ERC-4337', 'ERC-43370'],
    ['C++', 'C'],
    ['v1.2', 'v132'],
  ]) {
    const matches = topicSearch(
      q,
      [entry('a', [miss]), entry('b', ['介紹' + q.toLowerCase() + '的用法'])],
      [],
    )
    assert.deepEqual(
      matches.map((r) => r.entry.id),
      ['b'],
      q,
    )
  }
  const groups = topicSearch(
    '如何驗證 Merkle Tree 與 EIP-4844？',
    [entry('a', ['梅克爾樹與 EIP-4844'])],
    glossary,
  )
  assert.deepEqual(groups[0].topics, ['Merkle Tree', 'EIP-4844'])
})

test('title and tag matches are visible but never turn unrelated text into citations', () => {
  const index = [
    entry('a', ['other'], 'Ethereum'),
    entry('b', ['other'], '', ['Ethereum']),
    entry('c', ['other']),
  ]
  index[2].byline = 'Ethereum'
  const results = topicSearch('Ethereum', index, [])
  assert.deepEqual(
    results.map((r) => r.entry.id),
    ['a', 'b'],
  )
  assert.deepEqual(candidates(results), [])
  assert.deepEqual(topicSearch('missing', index, []), [])
  assert.deepEqual(topicSearch('   ', index, []), [])
})

test('quoted text includes a late match and does not cut UTF-16 pairs at either boundary', () => {
  const text = '🌳'.repeat(29000) + '。Data Availability' + '🌳'.repeat(29000)
  const [result] = topicSearch('DA', [entry('a', [text])], glossary)
  const { before, match, after } = excerpt(result.passages[0])
  assert.equal(match, 'Data Availability')
  assert.ok(before.startsWith('…') && after.endsWith('…'))
  const quote = before + match + after
  assert.ok(quote.length <= 204)
  assert.equal(Buffer.from(quote).toString(), quote)
  assert.ok(text.includes(quote.slice(1, -1)))
})

test('an exact phrase wins ties among paragraphs and search leaves the public index unchanged', () => {
  const index = [entry('a', ['tree and merkle', 'Merkle Tree'])]
  const original = structuredClone(index)
  const [result] = topicSearch('merkle tree', index, [])
  assert.equal(result.passages[0].anchor, 'passage-2')
  assert.deepEqual(index, original)
})
