import { useState } from 'react'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import type { Row } from '../packages/shared.ts'
import { clipLimit, type Clip } from '../packages/clips.ts'
import type { Run } from './ui.tsx'

export type DeskPaper = Row & { mediaSources?: Clip[] }
type Job = Row['adaptations'][number]
const labels = { pending: '待核准', approved: '已核准', cancelled: '已停止' }

function Source({ base, id }: { base: string; id: string }) {
  const [anchor, part] = id.split('/')
  return (
    <a href={base + '#' + anchor} target="_blank" rel="noreferrer">
      段落 {anchor.slice('passage-'.length)} · 片段 {part} ↗
    </a>
  )
}

function Library({
  sources,
  selected,
  limit,
  base,
  save,
}: {
  sources: Clip[]
  selected: string[]
  limit: number
  base: string
  save: (clips: string[]) => void
}) {
  const [query, filter] = useState('')
  const [page, show] = useState(0)
  const q = query.trim().toLowerCase()
  const matches = q ? sources.filter((c) => c.text.toLowerCase().includes(q)) : sources
  const full = selected.length >= limit
  const size = 4
  return (
    <details>
      <summary>從全文加入片段</summary>
      <input
        className="wide"
        type="search"
        aria-label="搜尋原文片段"
        placeholder="搜尋本版原文…"
        value={query}
        onChange={(e) => {
          filter(e.target.value)
          show(0)
        }}
      />
      <p>
        {matches.length} 個片段{full && ' · 已達上限，請先移除一段'}
      </p>
      {matches.slice(page * size, (page + 1) * size).map((c) => (
        <div className="checks" key={c.id}>
          <Source id={c.id} base={base} />
          <p>{c.text}</p>
          {selected.includes(c.id) ? (
            <small>已選用</small>
          ) : (
            <button disabled={full} onClick={() => save([...selected, c.id])}>
              <Plus />
              加入草案
            </button>
          )}
        </div>
      ))}
      {matches.length > size && (
        <div className="inline">
          <button disabled={!page} onClick={() => show(page - 1)}>
            上一頁
          </button>
          {page + 1} / {Math.ceil(matches.length / size)}
          <button disabled={(page + 1) * size >= matches.length} onClick={() => show(page + 1)}>
            下一頁
          </button>
        </div>
      )}
    </details>
  )
}

export function Storyboard({
  job,
  paper,
  run,
  reader,
}: {
  job: Job
  paper: DeskPaper
  run: Run
  reader: string
}) {
  const { kind, clips, state, version = 1 } = job
  const [title, ...lines] = job.content.split('\n')
  const base = reader + 'v' + paper.revision.number + '/index.html'
  const limit = clipLimit(kind)
  const request = { kind, job: job.id, jobVersion: version }
  const active = !paper.locked && paper.consent?.permissions.includes(kind)
  const pending = active && state === 'pending'
  const save = (clips: string[]) => run('selectMedia', { ...request, clips })
  function move(i: number, step: number) {
    if (!clips) return
    const next = clips.slice()
    const [item] = next.splice(i, 1)
    next.splice(i + step, 0, item)
    save(next)
  }
  return (
    <section className="thread">
      <b>
        {kind} · {labels[state]} · 草案 {version}
      </b>
      <p>{title}</p>
      {clips ? (
        <>
          <small>
            刊出版 v{paper.revision.number}　·　已選 {clips.length} / {limit} 段
          </small>
          {pending && <p>調整順序或增減片段會立即儲存。</p>}
          <ol aria-label="出場順序" style={{ paddingLeft: '1.4em' }}>
            {clips.map((id, i) => (
              <li key={id} className="checks">
                <Source base={base} id={id} />
                <p>{lines[i]}</p>
                {pending && (
                  <>
                    <button
                      className="quiet"
                      aria-label={'上移第 ' + (i + 1) + ' 段'}
                      disabled={!i}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp />
                      上移
                    </button>
                    <button
                      className="quiet"
                      aria-label={'下移第 ' + (i + 1) + ' 段'}
                      disabled={i === clips.length - 1}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown />
                      下移
                    </button>
                    <button
                      className="quiet danger"
                      aria-label={'移除第 ' + (i + 1) + ' 段'}
                      disabled={clips.length === 1}
                      onClick={() => save(clips.filter((c) => c !== id))}
                    >
                      <X />
                      移除
                    </button>
                  </>
                )}
              </li>
            ))}
          </ol>
          {pending && paper.mediaSources && (
            <Library sources={paper.mediaSources} selected={clips} limit={limit} base={base} save={save} />
          )}
        </>
      ) : (
        <>
          <small>舊草案沒有段落編號。需要比對出處時，請另建草案。</small>
          <pre>{lines.join('\n')}</pre>
        </>
      )}
      {pending && (
        <>
          <button onClick={() => run('selectMedia', request)}>使用裝置端 AI 選段</button>
          <button
            className="primary"
            onClick={() =>
              window.confirm('已核對本版摘錄與順序，並取得所有素材的對應權利？') &&
              run('approveMedia', { ...request, rights: true })
            }
          >
            核准本機草案
          </button>
        </>
      )}
      {active && state === 'approved' && (
        <button
          className="primary"
          onClick={() =>
            window.confirm('再次核對本版素材權利後匯出？') &&
            run('exportMedia', { kind, job: job.id, rights: true })
          }
        >
          匯出本機作品
        </button>
      )}
    </section>
  )
}
