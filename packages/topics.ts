import type { Term } from './shared.ts'

export type SearchEntry = {
  id: string
  title: string
  byline: string
  date: string
  number: number
  root: string
  tags: string[]
  paragraphs: { anchor: string; text: string }[]
}

type GlossaryEntry = Pick<Term, 'from' | 'to' | 'aliases'>
const segmenter = new Intl.Segmenter('zh-TW', { granularity: 'word' })
const stop = new Set(['什麼', '可以', '如何', '怎麼', '有沒有', '哪些', 'the', 'how', 'what', 'and'])
const technical = /([a-z0-9_]+(?:[.-][a-z0-9_]+)+|[a-z0-9_]+(?:\+\+|#))/i
const escape = (s: string) => s.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')

// Avoid treating an acronym like DA inside "data" as a glossary reference.
function literal(s: string) {
  const left = /^[a-z0-9_]/i.test(s) ? '(?<![a-z0-9_])' : ''
  const right = /[a-z0-9_]$/i.test(s) ? '(?![a-z0-9_])' : ''
  return left + escape(s) + right
}

// Match the longest approved phrases before segmenting the remaining question.
// A term and its translations/aliases contribute at most one unit of coverage.
function concepts(q: string, glossary: GlossaryEntry[]) {
  const groups = new Map<string, { label: string; pattern: RegExp }>()
  const phrases: { start: number; value: string; family: string[] }[] = []
  const lower = q.toLowerCase()
  // Multiple approved translations of one source term share the same credit.
  const families = new Map<string, Set<string>>()
  for (const term of glossary) {
    const source = term.from.trim().toLowerCase()
    const names = families.get(source) ?? new Set([source])
    for (const name of [term.to, ...term.aliases]) names.add(name.trim().toLowerCase())
    families.set(source, names)
  }
  for (const names of families.values()) {
    const family = [...names].filter(Boolean)
    for (const value of family) {
      if (!lower.includes(value)) continue
      for (const match of q.matchAll(new RegExp(literal(value), 'giu')))
        phrases.push({ start: match.index, value: match[0], family })
    }
  }
  function add(label: string, family?: string[]) {
    const key = family?.[0] ?? label.toLowerCase()
    if (groups.has(key)) return
    const pattern = family
      ? family
          .slice()
          .sort((a, b) => b.length - a.length)
          .map(literal)
          .join('|')
      : technical.test(label) || /^[a-z]{1,2}$/i.test(label)
        ? literal(label)
        : escape(label)
    groups.set(key, { label, pattern: new RegExp(pattern, 'iu') })
  }
  function words(text: string) {
    for (const part of text.split(technical)) {
      if (technical.test(part)) add(part)
      else
        for (const { segment, isWordLike } of segmenter.segment(part)) {
          if (isWordLike && segment.length > 1 && !stop.has(segment.toLowerCase())) add(segment)
        }
    }
  }
  let end = 0
  for (const { start, value, family } of phrases.sort(
    (a, b) => a.start - b.start || b.value.length - a.value.length,
  )) {
    if (start < end) continue
    words(q.slice(end, start))
    add(value, family)
    end = start + value.length
  }
  words(q.slice(end))
  if (!groups.size) add(q)
  return [...groups.values()]
}

type Passage = { anchor: string; text: string; start: number; length: number; score: number }
export type TopicResult = {
  entry: SearchEntry
  topics: string[]
  metadata: number
  passages: Passage[]
}

// Center both the visible quotation and the model input on the actual match.
// Keep full code points at the edges, even in long code blocks.
export function excerpt(p: Passage) {
  const { text, start, length } = p
  let left = Math.max(0, start - 70)
  let right = Math.min(text.length, Math.max(left + 200, start + length))
  if (left && /[\uDC00-\uDFFF]/.test(text[left])) left--
  if (right < text.length && /[\uDC00-\uDFFF]/.test(text[right])) right++
  return {
    before: (left ? '…' : '') + text.slice(left, start),
    match: text.slice(start, start + length),
    after: text.slice(start + length, right) + (right < text.length ? '…' : ''),
  }
}

export function topicSearch(query: string, index: SearchEntry[], glossary: GlossaryEntry[]) {
  const q = query.trim()
  if (!q) return []
  const terms = concepts(q, glossary)
  const lower = q.toLowerCase()
  const results: TopicResult[] = []
  for (const entry of index) {
    const found = new Set<string>()
    function scan(text: string) {
      let first: RegExpExecArray | undefined
      let count = 0
      for (const { label, pattern } of terms) {
        const hit = pattern.exec(text)
        if (!hit) continue
        if (!first || hit.index < first.index) first = hit
        found.add(label)
        count++
      }
      return { first, count }
    }
    scan(entry.title)
    for (const tag of entry.tags) scan(tag)
    const metadata = found.size
    const passages: Passage[] = []
    for (const { text, anchor } of entry.paragraphs) {
      const { first, count } = scan(text)
      if (!first) continue
      const score = count * 2 + Number(text.toLowerCase().includes(lower))
      const passage = { text, anchor, score, start: first.index, length: first[0].length }
      // Bound per-article work even for a manuscript with thousands of matches.
      const ahead = passages.findIndex((p) => p.score < score)
      if (ahead !== -1) passages.splice(ahead, 0, passage)
      else passages.push(passage)
      if (passages.length > 12) passages.pop()
    }
    if (found.size) results.push({ entry, topics: [...found], metadata, passages })
  }
  // The public index is already newest first. Stable ties retain its order.
  return results.sort(
    (a, b) =>
      b.topics.length - a.topics.length ||
      b.metadata - a.metadata ||
      (b.passages[0]?.score ?? 0) - (a.passages[0]?.score ?? 0),
  )
}

export function candidates(results: TopicResult[]) {
  const selected: { entry: SearchEntry; passage: Passage }[] = []
  for (let i = 0; i < 12; i++) {
    const before = selected.length
    for (const { entry, passages } of results) {
      if (passages[i]) selected.push({ entry, passage: passages[i] })
      if (selected.length === 12) return selected
    }
    if (selected.length === before) break
  }
  return selected
}
