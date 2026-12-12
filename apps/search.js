import { selectSources } from '../packages/selector.ts'

const input = document.querySelector('#search'),
  answers = document.querySelector('#answers')
const clear = document.querySelector('#clear'),
  useAI = document.querySelector('#local-ai')
const entries = document.querySelector('#entries')
const rows = entries.getElementsByClassName('entry')
const terms = new Intl.Segmenter('zh-TW', { granularity: 'word' })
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
  return a.index.length === b.index.length && a.index.every((e, i) => e.root === b.index[i].root)
}
function updateCatalog(fresh) {
  if (!Array.isArray(fresh?.index) || !Array.isArray(fresh.glossary)) throw Error()
  const changed = !data || !same(data, fresh)
  if (!changed) {
    data = fresh
    return false
  }
  reset()
  const links = fresh.index.map((e) => {
    const link = document.createElement('a')
    link.href = 'read/' + encodeURIComponent(e.id) + '/index.html'
    link.dataset.id = e.id
    link.className = 'entry'
    const label = document.createElement('span')
    label.className = 'eyebrow'
    label.textContent = e.date + '　·　' + e.tags.join(' / ')
    const title = document.createElement('h2')
    title.textContent = e.title
    const byline = document.createElement('span')
    byline.textContent = e.byline + '　↗'
    link.append(label, title, byline)
    return link
  })
  entries.replaceChildren(...links)
  if (!links.length) entries.textContent = '還沒有已出刊的文章。'
  document.querySelector('.list-title span').textContent = links.length + ' 篇'
  data = fresh
  return true
}
function unavailable() {
  reset()
  data = undefined
  entries.hidden = true
  entries.replaceChildren()
  document.querySelector('.list-title span').textContent = '待核對'
  answers.textContent = '無法核對目前公開版本，請稍後再試。'
}
async function search(ask, version) {
  const q = input.value.toLowerCase().trim()
  const snapshot = await current()
  if (version !== generation) return
  if (entries.hidden) reset()
  updateCatalog(snapshot)
  entries.hidden = false
  if (!q) {
    reset()
    for (const row of rows) row.hidden = false
    return
  }
  const { index, glossary } = data
  const words = new Set(
    [...terms.segment(q)]
      .filter(
        (x) =>
          x.isWordLike &&
          x.segment.length > 1 &&
          !['什麼', '可以', '如何', '怎麼', '有沒有', '哪些', 'the', 'how', 'what', 'and'].includes(
            x.segment,
          ),
      )
      .map((x) => x.segment),
  )
  words.add(q)
  for (const t of glossary) {
    const family = [t.from, t.to, ...t.aliases].map((v) => v.toLowerCase())
    if (family.some((x) => words.has(x) || q.includes(x))) family.forEach((x) => words.add(x))
  }
  const score = (v) =>
    [...words].reduce((s, w) => s + (v.toLowerCase().includes(w) ? (w === q ? 4 : 1) : 0), 0)
  const all = index.flatMap((e) =>
    e.paragraphs.map(({ text, anchor }) => ({ e, text, anchor, rank: score(text) })),
  )
  let matches = all.filter((m) => m.rank > 0).sort((a, b) => b.rank - a.rank || a.text.length - b.text.length)
  const found = new Set(matches.map((m) => m.e.id))
  index.filter((e) => score(e.title + ' ' + e.tags.join(' '))).forEach((e) => found.add(e.id))
  for (const r of rows) r.hidden = !found.has(r.dataset.id)
  if (!ask) return
  const question = document.createElement('h3')
  question.textContent = input.value
  answers.append(question)
  clear.hidden = false
  const note = document.createElement('small')
  answers.append(note)
  if (useAI.checked && all.length) {
    const controller = new AbortController()
    pending = { question, note, controller }
    note.textContent = '正在核對本機模型…'
    const options = (matches.length ? matches : all).slice(0, 12)
    const chosen = await selectSources(
      prior + '\n' + q,
      options.map((c) => c.text),
      4,
      controller.signal,
    ).catch(() => null)
    if (version !== generation) return
    const fresh = await current()
    if (version !== generation) return
    pending = undefined
    if (updateCatalog(fresh)) {
      answers.textContent = '文章狀態已變更，請重新搜尋。'
      return
    }
    if (chosen) {
      matches = chosen.map((i) => options[i])
      note.textContent = '裝置端 AI 選文 · 請核對原文'
    } else note.textContent = '沒有可用的本機模型，以下為關鍵字比對。'
  } else note.textContent = '依關鍵字與詞典摘錄'
  prior = q
  if (!matches.length) {
    note.textContent = '公開文章沒有足夠的相關資料。'
    return
  }
  for (const { e, text, anchor } of matches.slice(0, 4)) {
    const a = document.createElement('a')
    a.href = 'read/' + e.id + '/v' + e.number + '/index.html#' + anchor
    a.className = 'citation'
    a.textContent =
      text.slice(0, 240) +
      (text.length > 240 ? '…' : '') +
      '　— ' +
      e.title +
      ' · v' +
      e.number +
      ' · ' +
      anchor.replace('passage-', '段落 ')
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
