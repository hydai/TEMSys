import { memo, useState, useRef, useMemo, useLayoutEffect, type ReactNode } from 'react'
import { diffLines } from 'diff'
import { ArrowUpRight, MessageSquare, X, Archive, GitCompareArrows } from 'lucide-react'
import {
  type Draft,
  type Action,
  type Term,
  type Staff,
  type Row,
  type Revision,
  type Anchor,
  statuses,
  eligibility,
  randomID,
  canonical,
  encode,
  hex,
  licenseURL,
} from '../packages/shared.ts'
import { lint, render, checkLinks } from '../packages/render.ts'
export const date = (t: number) =>
  new Date(t).toLocaleString('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
export type Run = (action: string, data?: Record<string, unknown>) => Promise<boolean>
export class UnconfirmedWrite extends Error {
  constructor() {
    super('未收到完整回應，請以相同內容重試')
  }
}
export class SessionExpired extends Error {}
export class AccessRevoked extends Error {}
export async function post<T>(path: string, data: unknown = {}, token = ''): Promise<T> {
  let r: Response, json
  try {
    r = await fetch('/api/' + path, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Tem-Token': token } : {}) },
      body: JSON.stringify(data),
    })
    if (token && r.status === 401) throw new SessionExpired('請重新登入')
    if (token && (r.status === 403 || r.status === 404)) {
      if (path === 'overview') throw new SessionExpired('請重新登入')
      if (path === 'message') {
        const command = data as Action
        // A denied action (403) does not by itself revoke read access.
        if (command.action === 'read' || (command.version > 0 && r.status === 404))
          throw new AccessRevoked('無法再讀取這篇稿件')
      }
    }
    json = await r.json()
    if (r.status >= 500 || !json || typeof json !== 'object') throw Error('伺服器回應異常')
  } catch (e) {
    if (e instanceof SessionExpired || e instanceof AccessRevoked) throw e
    if (path === 'message' || path === 'account/message') {
      const body = data as { action?: string; request?: Action }
      if ((body.request?.action ?? body.action) !== 'read') throw new UnconfirmedWrite()
    }
    throw e
  }
  if (!r.ok) throw Error(json.error ?? '操作失敗')
  return json as T
}
export function useTask(onSessionExpired?: () => void) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('')
  const guard = useRef(false)
  async function task(fn: () => Promise<void>) {
    if (guard.current) return false
    guard.current = true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await fn()
      return true
    } catch (e) {
      if (e instanceof SessionExpired) onSessionExpired?.()
      setError(e instanceof Error ? e.message : '操作失敗')
      return false
    } finally {
      guard.current = false
      setBusy(false)
    }
  }
  return {
    busy,
    task,
    setNotice,
    alert:
      error || notice || busy ? (
        <div className={'toast ' + (error ? 'bad' : '')} role="status">
          {busy ? '處理中…' : error || notice}
          {!busy && (
            <button
              aria-label="關閉"
              onClick={() => {
                setNotice('')
                setError('')
              }}
            >
              <X size={16} />
            </button>
          )}
        </div>
      ) : null,
  }
}
export function readCommand(r: Pick<Row, 'id' | 'version'>): Action {
  return { action: 'read', id: r.id, version: r.version, data: {}, op: randomID() }
}
type Target = Pick<Row, 'id' | 'version'> | null
type Fields = Record<string, unknown>
// Keep only the IDs and generated fields of unacknowledged commands in this
// tab. User input (including passwords and drafts) is supplied again on retry.
export function useWrites() {
  const pending = useRef(new Map<string, { id: string; op: string; generated: Fields }>())
  async function write<T>(
    scope: string,
    action: string,
    target: Target,
    data: Fields,
    deliver: (request: Action) => Promise<T>,
    generate?: () => Promise<Fields>,
  ) {
    const version = target?.version ?? 0
    const identity = canonical([scope, action, target?.id ?? null, version, data])
    const key = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', encode(identity))))
    const attempt = pending.current.get(key) ?? {
      id: target?.id ?? randomID(),
      op: randomID(),
      generated: generate ? await generate() : {},
    }
    const request = {
      id: attempt.id,
      op: attempt.op,
      action,
      version,
      data: { ...data, ...attempt.generated },
    }
    try {
      const result = await deliver(request)
      pending.current.delete(key)
      return result
    } catch (e) {
      if (e instanceof UnconfirmedWrite) pending.current.set(key, attempt)
      throw e
    }
  }
  function clearWrites(id?: string) {
    if (!id) return pending.current.clear()
    for (const [key, attempt] of pending.current) if (attempt.id === id) pending.current.delete(key)
  }
  return { write, clearWrites }
}
export function Shell({
  children,
  staff,
  tools,
}: {
  children: ReactNode
  staff?: boolean
  tools?: ReactNode
}) {
  const base = Number(location.port) - (staff ? 1 : 0)
  return (
    <>
      <header>
        <div className="bar">
          <a href="/" className="brand">
            <svg width="30" height="34" viewBox="0 0 30 34" fill="none" aria-hidden="true">
              <path d="M15 0 1 12l14 8 14-8z" fill="currentColor" />
              <path d="m1 16 14 8 14-8v5l-14 9-14-9z" fill="#de5d34" />
              <path d="M15 0v20l14-8z" fill="#2b7069" />
            </svg>
            TEM<span>{staff ? '編輯室' : '投稿工作區'}</span>
          </a>
          <nav>
            <a target="_blank" rel="noreferrer" href={'http://' + location.hostname + ':' + (base + 2) + '/'}>
              閱讀專欄 <ArrowUpRight />
            </a>
            {tools}
          </nav>
        </div>
      </header>
      <main>{children}</main>
      <footer>TAIPEI ETHEREUM MEETUP　 /　 本機試辦 · 僅使用合成資料 · 正式領款暫緩</footer>
    </>
  )
}
export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}
export function Status({ r }: { r: Row }) {
  return (
    <span className={'pill ' + r.status}>
      {r.locked ? '已停用' : r.status === 'Accepted' && r.consent ? '已授權' : statuses[r.status]}
    </span>
  )
}
export function Preview({ draft, selection }: { draft: Draft; selection?: (a: Anchor | null) => void }) {
  const markup = useMemo(() => ({ __html: render(draft).html }), [draft])
  const body = useRef<HTMLDivElement>(null)
  const urls = useRef(new Map<string, string>())
  // Keep bytes out of the HTML. Reuse one object URL per attachment across
  // references and Markdown edits, then release it with the attachment list.
  useLayoutEffect(() => {
    const active = urls.current
    for (const asset of draft.assets) {
      const bytes = Uint8Array.from(atob(asset.data), (ch) => ch.charCodeAt(0))
      active.set(asset.name, URL.createObjectURL(new Blob([bytes], { type: 'image/png' })))
    }
    return () => {
      for (const url of active.values()) URL.revokeObjectURL(url)
      active.clear()
    }
  }, [draft.assets])
  useLayoutEffect(() => {
    for (const img of body.current!.querySelectorAll<HTMLImageElement>('img[data-asset]')) {
      const url = urls.current.get(img.dataset.asset!)
      if (url) img.src = url
    }
  }, [markup, draft.assets])
  return (
    <div
      ref={body}
      className="prose"
      onMouseUp={(e) => {
        const current = window.getSelection()
        if (!selection || !current?.rangeCount || current.isCollapsed) return
        const range = current.getRangeAt(0)
        if (!e.currentTarget.contains(range.commonAncestorContainer)) return selection(null)
        const before = document.createRange()
        before.selectNodeContents(e.currentTarget)
        before.setEnd(range.startContainer, range.startOffset)
        const body = e.currentTarget.textContent ?? '',
          value = range.toString(),
          exact = value.trim()
        if (!exact || exact.length > 600) return selection(null)
        const position = before.toString().length + value.indexOf(exact)
        const left = Array.from(body.slice(0, position))
        selection({
          exact,
          start: left.length,
          end: left.length + Array.from(exact).length,
          prefix: left.slice(-42).join(''),
          suffix: Array.from(body.slice(position + exact.length))
            .slice(0, 42)
            .join(''),
        })
      }}
      dangerouslySetInnerHTML={markup}
    />
  )
}
export function Checks({ draft, terms, onRefresh }: { draft: Draft; terms: Term[]; onRefresh?: () => void }) {
  const issues = useMemo(() => lint(draft, terms), [draft, terms])
  const links = useMemo(() => checkLinks(render(draft)).filter((l) => l.state !== '有效'), [draft])
  return (
    <details className="checks">
      <summary>
        用詞檢查　{issues.length + links.length ? issues.length + links.length + ' 則建議' : '未發現問題'}
      </summary>
      {issues.map((t, i) => (
        <p key={i}>
          第 {t.line} 行 · {t.rule}　{t.detail}
        </p>
      ))}
      {links.map((l) => (
        <p key={l.index}>
          連結 {l.index} · {l.state}
          {l.state === '未驗證' ? '（隔離測試不連外）' : ''}
        </p>
      ))}
      <small>詞典與用詞提示供參考，保留審稿裁量。</small>
      {onRefresh && (
        <button type="button" className="quiet" onClick={onRefresh}>
          更新詞典
        </button>
      )}
    </details>
  )
}
export function Dictionary({ run }: { run: Run }) {
  return (
    <details className="checks">
      <summary>提議新譯名</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          const form = e.currentTarget
          const f = new FormData(form)
          run('term', {
            from: f.get('from'),
            to: f.get('to'),
            context: f.get('context'),
            language: 'zh-TW',
            aliases: String(f.get('aliases')).split(',').filter(Boolean),
            exceptions: String(f.get('exceptions')).split(',').filter(Boolean),
          })
        }}
      >
        {Object.entries({
          from: '原詞',
          to: '推薦譯名',
          context: '使用情境',
          aliases: '同義詞，以逗號分隔',
          exceptions: '例外，以逗號分隔',
        }).map(([n, l]) => (
          <Field key={n} label={l}>
            <input required={!['aliases', 'exceptions'].includes(n)} name={n} />
          </Field>
        ))}
        <button>交給編輯審核</button>
      </form>
    </details>
  )
}
// Anchors count Unicode code points, DOM ranges count UTF-16 code units.
function highlightQuote(root: Element | null, a: Anchor) {
  if (!root) return
  const chars = Array.from(root.textContent ?? '')
  if (chars.slice(a.start, a.end).join('') !== a.exact) return
  const start = chars.slice(0, a.start).join('').length
  const end = start + a.exact.length
  const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let offset = 0
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const next = offset + (node.textContent?.length ?? 0)
    if (offset <= start && start < next) range.setStart(node, start - offset)
    if (end <= next) {
      range.setEnd(node, end - offset)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      range.startContainer.parentElement?.scrollIntoView({ block: 'center' })
      return
    }
    offset = next
  }
}
// Discussion edits do not change either revision, so keep the comparison
// mounted without redoing the line diff or rebuilding its DOM on each key.
const RevisionDiff = memo(function RevisionDiff({ prior, rev }: { prior: Revision; rev: Revision }) {
  const display = (v: Draft) =>
    v.title +
    '\n' +
    v.byline +
    ' · ' +
    v.language +
    ' · ' +
    v.tags.join('、') +
    '\n' +
    v.markdown +
    '\n' +
    v.assets.map((a) => a.name + ' / ' + a.credit + ' / ' + a.rights).join('\n')
  const before = display(prior)
  const after = display(rev)
  const delta = diffLines(before, after, { timeout: 60, maxEditLength: 512 })
  return (
    <>
      {delta ? (
        <pre className="delta">
          {delta.map((p, i) => (
            <span key={i} className={p.added ? 'add' : p.removed ? 'del' : ''}>
              {p.value}
            </span>
          ))}
        </pre>
      ) : (
        <>
          <p>差異較大，已停止逐行比對。可展開兩版原文核對。</p>
          <details>
            <summary>第 {prior.seq} 版原文</summary>
            <pre className="delta">{before}</pre>
          </details>
          <details>
            <summary>第 {rev.seq} 版原文</summary>
            <pre className="delta">{after}</pre>
          </details>
        </>
      )}
      {rev.assets
        .filter((a) => !prior.assets.some((b) => a.data === b.data && a.name === b.name))
        .map((a) => (
          <p key={a.name}>新增或更新圖片 · {a.name}</p>
        ))}
    </>
  )
})
// Keep unsent replies with the active paper while the discussion view is
// filtered, showing history, or temporarily replaced by a receipt.
export function useReplyDrafts(paper?: string) {
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  useLayoutEffect(() => setDrafts({}), [paper])
  function set(thread: string, text: string) {
    setDrafts((current) => {
      const next = { ...current }
      if (text) next[thread] = text
      else delete next[thread]
      return next
    })
  }
  return { drafts, set }
}
export function Reading({
  r,
  staff,
  run,
  replies,
  terms,
  busy,
  extra,
}: {
  r: Row
  staff?: Staff
  busy: boolean
  run: Run
  replies: ReturnType<typeof useReplyDrafts>
  terms: Term[]
  extra?: ReactNode
}) {
  const [seq, setSeq] = useState(r.revision.seq),
    [mode, setMode] = useState('閱讀')
  const [anchor, setAnchor] = useState<Anchor | null>(null),
    [body, setBody] = useState(''),
    [internal, setInternal] = useState(false),
    [required, setRequired] = useState(true)
  const [filter, setFilter] = useState('全部')
  const versions = [...r.history, r.revision]
  const rev = versions.find((x) => x.seq === seq) ?? r.revision
  const prior = versions[versions.indexOf(rev) - 1]
  const preview = useRef<HTMLDivElement>(null)
  const current = rev.seq === r.revision.seq
  const reviewing = current && ['InReview', 'ChangesRequested', 'Revised'].includes(r.status)
  const d = r.revision
  return (
    <div className="columns">
      <section className="paper">
        <div className="toolbar">
          <select
            disabled={busy}
            aria-label="稿件版本"
            value={rev.seq}
            onChange={(e) => {
              setSeq(Number(e.target.value))
              setMode('閱讀')
              setAnchor(null)
            }}
          >
            {versions.map((v) => (
              <option key={v.seq} value={v.seq}>
                第 {v.seq} 版 · {date(v.created)}
              </option>
            ))}
          </select>
          <div className="tabs">
            {['閱讀', '原文', '差異'].map((m) => (
              <button
                key={m}
                className={mode === m ? 'on' : ''}
                disabled={busy || (m === '差異' && !prior)}
                onClick={() => setMode(m)}
              >
                {m === '差異' && <GitCompareArrows />}
                {m}
              </button>
            ))}
          </div>
        </div>
        <div className="readbody" ref={preview}>
          <h1>{rev.title}</h1>
          <p className="meta">
            {rev.byline}　·　{rev.language}　·　{rev.tags.join(' / ')}
          </p>
          {mode === '閱讀' ? (
            <Preview draft={rev} selection={staff && current && !busy ? setAnchor : undefined} />
          ) : mode === '差異' && prior ? (
            <RevisionDiff prior={prior} rev={rev} />
          ) : (
            <pre className="delta">{rev.markdown}</pre>
          )}
          <Checks draft={rev} terms={terms} />
          <Dictionary run={run} />
          <details className="checks">
            <summary>揭露與權利資料</summary>
            <p>
              AI · {rev.ai} {rev.explanation}
            </p>
            <p>既刊 · {rev.prior ? '是 ' + rev.source : '否'}</p>
            <p>獎勵 · {r.workflow === 'email' && !rev.prior ? rev.reward : eligibility(rev)}</p>
            <a href={licenseURL} target="_blank" rel="noreferrer">
              CC BY-SA 4.0 ↗
            </a>
            {rev.assets.map((a) => (
              <p key={a.name}>
                {a.name} · {a.credit} · {a.rights}
              </p>
            ))}
            <p className="digest">{rev.root}</p>
          </details>
        </div>
      </section>
      <aside className="rail">
        {current ? (
          extra
        ) : (
          <section className="card">
            <p>正在檢視第 {rev.seq} 版，請回到最新版再操作。</p>
            <button
              onClick={() => {
                setSeq(d.seq)
                setMode('閱讀')
                setAnchor(null)
              }}
            >
              回到最新版
            </button>
          </section>
        )}
        <section className="card">
          <h2>
            <MessageSquare /> 修訂討論{' '}
            <small>{r.threads.filter((t) => t.state !== 'resolved').length} 未結案</small>
          </h2>
          {staff && reviewing && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                run('comment', { body, internal, required: !internal && required, anchor }).then(
                  (success) => {
                    if (!success) return
                    setBody('')
                    setAnchor(null)
                  },
                )
              }}
            >
              {anchor ? (
                <blockquote>
                  {anchor.exact}
                  <button disabled={busy} onClick={() => setAnchor(null)} type="button">
                    清除
                  </button>
                </blockquote>
              ) : (
                <small>在最新稿選取文字，或直接留下全文意見。</small>
              )}
              <textarea
                disabled={busy}
                aria-label="審稿意見"
                required
                placeholder="留下審稿意見…"
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
              <div className="inline">
                <label>
                  <input
                    type="checkbox"
                    checked={required && !internal}
                    disabled={busy || internal}
                    onChange={(e) => setRequired(e.target.checked)}
                  />{' '}
                  必要
                </label>
                <label>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={internal}
                    onChange={(e) => setInternal(e.target.checked)}
                  />{' '}
                  僅內部
                </label>
                <button disabled={busy}>送出意見</button>
              </div>
            </form>
          )}
          <div className="tabs">
            {['全部', '待答', '待確認', '已結案', '需定位'].map((f) => (
              <button
                disabled={busy}
                key={f}
                className={filter === f ? 'on' : ''}
                onClick={() => setFilter(f)}
              >
                {f}
              </button>
            ))}
          </div>
          {!r.threads.length && <p className="meta">尚無討論</p>}
          {r.threads.map((t) => {
            const position = t.seq === rev.seq ? t.anchor : current ? t.currentAnchor : null
            const status = { open: '待答', answered: '待確認', resolved: '已結案' }[t.state]
            if (filter === '需定位' ? !t.needsAnchor : filter !== '全部' && status !== filter) return null
            return (
              <div key={t.id} className="thread">
                <small>
                  {t.internal ? '內部' : t.required ? '必要' : '建議'} · {status} · 第 {t.seq} 版{' '}
                  {t.needsAnchor ? '· 需重新定位' : ''}
                </small>
                {t.anchor && <blockquote>{t.anchor.exact}</blockquote>}
                {position && mode === '閱讀' && (
                  <button
                    onClick={() => highlightQuote(preview.current?.querySelector('.prose') ?? null, position)}
                  >
                    定位引文
                  </button>
                )}
                {t.messages.map((m, i) => (
                  <p key={i}>
                    <b>{m.who === 'author' ? '作者' : m.who === 'review' ? '審稿' : m.who}</b>　{m.body}
                  </p>
                ))}
                {reviewing && t.state !== 'resolved' && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault()
                      run('reply', { body: replies.drafts[t.id], thread: t.id }).then((success) => {
                        if (success) replies.set(t.id, '')
                      })
                    }}
                  >
                    <input
                      disabled={busy}
                      name="body"
                      required
                      placeholder="逐項回覆…"
                      value={replies.drafts[t.id] ?? ''}
                      onChange={(e) => replies.set(t.id, e.target.value)}
                    />
                    <button disabled={busy}>回覆</button>
                  </form>
                )}
                {reviewing && staff?.role === 'reviewer' && (
                  <button
                    disabled={busy || (t.required && t.state === 'open')}
                    onClick={() => run(t.state === 'resolved' ? 'reopen' : 'resolve', { thread: t.id })}
                  >
                    {t.state === 'resolved' ? '重新開啟' : '確認結案'}
                  </button>
                )}
              </div>
            )
          })}
        </section>
        <section className="card">
          <h2>
            <Archive /> 稿件信箱
          </h2>
          {r.inbox.slice(0, 20).map((m, i) => (
            <p className="update" key={i}>
              <small>{date(m.at)}</small>
              {m.message}
            </p>
          ))}
        </section>
      </aside>
    </div>
  )
}
