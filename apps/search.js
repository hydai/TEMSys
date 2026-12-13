import { selectSources } from '../packages/selector.ts'
import { candidates, excerpt, topicSearch } from '../packages/topics.ts'
import './search.css'

const input = document.querySelector('#search'),
  answers = document.querySelector('#answers')
const clear = document.querySelector('#clear'),
  useAI = document.querySelector('#local-ai')
const entries = document.querySelector('#entries')
const heading = document.querySelector('.list-title h2')
// The HTML and script may come from consecutive site generations.
const found = document.createElement('strong')
found.id = 'found'
const total = document.createElement('span')
document.querySelector('.list-title span').replaceChildren(found, total)
let data,
  pending,
  prior = '',
  generation = 0
function reset() {
  pending?.controller.abort()
  pending = undefined
  prior = ''
  answers.replaceChildren()
  clear.hidden = true
}
async function current() {
  if (location.protocol === 'file:') return data
  const res = await fetch('search.json', { cache: 'no-store' })
  if (!res.ok) throw Error()
  return res.json()
}
function same(a, b) {
  return (
    a.index.length === b.index.length &&
    a.index.every(
      (e, i) => e.root === b.index[i].root && e.id === b.index[i].id && e.number === b.index[i].number,
    ) &&
    JSON.stringify(a.glossary) === JSON.stringify(b.glossary)
  )
}
function sourceLink(entry, passage) {
  return (
    'read/' +
    encodeURIComponent(entry.id) +
    '/v' +
    entry.number +
    '/index.html' +
    (passage ? '#' + encodeURIComponent(passage.anchor) : '')
  )
}
function sourceLabel(entry, passage) {
  return (
    'v' + entry.number + ' · ' + (passage ? passage.anchor.replace('passage-', '段落 ') : '僅標題或標籤符合')
  )
}
function quote(parent, passage) {
  const { before, match, after } = excerpt(passage)
  const mark = document.createElement('mark')
  mark.textContent = match
  parent.append(before, mark, after)
}
function row(e, result) {
  const link = document.createElement('a')
  const passage = result?.passages[0]
  link.href = result ? sourceLink(e, passage) : 'read/' + encodeURIComponent(e.id) + '/index.html'
  link.dataset.id = e.id
  link.className = 'entry'
  const label = document.createElement('span')
  label.className = 'eyebrow'
  label.textContent = e.date + '　·　' + e.tags.join(' / ')
  const title = document.createElement('h2')
  title.textContent = e.title
  link.append(label, title)
  if (result) {
    const topics = document.createElement('span')
    topics.className = 'topic-terms'
    topics.textContent = '符合　' + result.topics.join('、')
    link.append(topics)
    if (passage) {
      const snippet = document.createElement('span')
      snippet.className = 'topic-passage'
      quote(snippet, passage)
      link.append(snippet)
    }
  }
  const byline = document.createElement('span')
  byline.textContent = e.byline + (result ? '　·　' + sourceLabel(e, passage) : '') + '　↗'
  link.append(byline)
  return link
}
function updateCatalog(fresh, q = '') {
  if (!Array.isArray(fresh?.index) || !Array.isArray(fresh.glossary)) throw Error()
  const changed = !data || !same(data, fresh)
  if (changed || entries.hidden) reset()
  const { index, glossary } = fresh
  const results = topicSearch(q, index, glossary)
  const links = q ? results.map((result) => row(result.entry, result)) : index.map((e) => row(e))
  entries.replaceChildren(...links)
  if (!links.length) {
    const empty = document.createElement('p')
    empty.className = 'topic-empty'
    empty.textContent = index.length ? '找不到符合的文章。請改用其他關鍵詞。' : '還沒有已出刊的文章。'
    entries.append(empty)
  }
  heading.textContent = q ? '題材比對' : '所有文章'
  found.textContent = q ? '符合 ' + results.length + ' / ' : ''
  total.textContent = index.length + ' 篇'
  data = fresh
  entries.hidden = false
  return results
}
function unavailable() {
  reset()
  data = undefined
  entries.hidden = true
  entries.replaceChildren()
  found.textContent = ''
  total.textContent = '待核對'
  answers.textContent = '無法核對目前公開版本，請稍後再試。'
}
async function search(ask, version) {
  const q = input.value.trim()
  const snapshot = await current()
  if (version !== generation) return
  const results = updateCatalog(snapshot, q)
  if (!q) {
    reset()
    return
  }
  if (!ask) return
  const question = document.createElement('h3')
  question.textContent = input.value
  answers.append(question)
  clear.hidden = false
  const note = document.createElement('small')
  answers.append(note)
  const options = candidates(results)
  let matches = options
  if (useAI.checked && options.length) {
    const controller = new AbortController()
    pending = { question, note, controller }
    note.textContent = '正在核對本機模型…'
    const chosen = await selectSources(
      prior + '\n' + q.toLowerCase(),
      options.map(({ passage }) => {
        const { before, match, after } = excerpt(passage)
        return before + match + after
      }),
      4,
      controller.signal,
    ).catch(() => null)
    if (version !== generation) return
    const fresh = await current()
    if (version !== generation) return
    pending = undefined
    if (!same(data, fresh)) {
      updateCatalog(fresh, q)
      answers.textContent = '文章或詞典已更新，請重新搜尋。'
      return
    }
    if (chosen) {
      matches = chosen.map((i) => options[i])
      note.textContent = '裝置端 AI 選文 · 請核對原文'
    } else note.textContent = '沒有可用的本機模型，以下為關鍵字比對。'
  } else note.textContent = '依關鍵字與詞典摘錄'
  if (!matches.length) {
    note.textContent = '公開文章沒有足夠的相關資料。'
    prior = ''
    return
  }
  prior = q.toLowerCase()
  for (const { entry, passage } of matches.slice(0, 4)) {
    const a = document.createElement('a')
    a.href = sourceLink(entry, passage)
    a.className = 'citation'
    quote(a, passage)
    a.append('　— ' + entry.title + ' · ' + sourceLabel(entry, passage))
    answers.append(a)
  }
}
let timer
function requestSearch(ask, delay = 0) {
  // Invalidate in-flight reads immediately, including while typing is debounced.
  const version = ++generation
  clearTimeout(timer)
  // Stop the previous selection before the next debounced search starts.
  if (pending) {
    pending.controller.abort()
    pending.question.remove()
    pending.note.remove()
    pending = undefined
    clear.hidden = !answers.childElementCount
  }
  const run = () =>
    search(ask, version).catch(() => {
      if (version !== generation) return
      unavailable()
    })
  if (delay) timer = setTimeout(run, delay)
  else run()
}
input.oninput = () => requestSearch(false, 200)
input.onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing) requestSearch(true)
}
document.querySelector('#ask').onclick = () => requestSearch(true)
clear.onclick = () => {
  input.value = ''
  reset()
  requestSearch(false)
}
// Install the handlers first so a missing data script cannot disable retries.
// The HTML may have been fetched just before a promotion or retraction.
try {
  updateCatalog(window.temData)
} catch {
  unavailable()
  if (location.protocol !== 'file:') requestSearch(false)
}
