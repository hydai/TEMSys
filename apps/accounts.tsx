import { useState, useEffect, useRef, type ReactNode } from 'react'
import { Mail, PenLine, RefreshCw, LogOut } from 'lucide-react'
import { randomID, statuses, type Row, type Draft, type Status, type Action } from '../packages/shared.ts'
import { Field, Shell, post, readCommand, useTask, date, UnconfirmedWrite } from './ui.tsx'

type Library = {
  email: string
  rows: { id: string; title: string; status: Status; updated: number; latest: string }[]
  drafts: { id: string; title: string; base: number; updated: number }[]
}
export type Account = {
  id: string
  token: string
  initial: Row | null
  drafts: Record<string, Draft>
  versions: Record<number, number>
  back: () => Promise<void>
  expire: () => void
}
const storage = 'tem.author'

export function Accounts({ children }: { children: (account: Account) => ReactNode }) {
  const [token, setToken] = useState(() => sessionStorage.getItem(storage) ?? '')
  const [email, setEmail] = useState(''),
    [code, setCode] = useState('')
  const [sent, setSent] = useState(false),
    [local, preview] = useState(false)
  const [library, setLibrary] = useState<Library | null>(null),
    [active, open] = useState<Account | null>(null)
  function clear() {
    sessionStorage.removeItem(storage)
    setToken('')
    setCode('')
    setSent(false)
    setLibrary(null)
    open(null)
  }
  const { task, busy, alert, setNotice } = useTask(clear)
  async function refresh(t: string) {
    const next = await post<Library>('account/library', {}, t)
    setLibrary(next)
  }
  useEffect(() => {
    if (token) void task(() => refresh(token))
  }, [])
  function select(id: string, submitted: boolean) {
    return task(async () => {
      const initial = submitted
        ? await post<Row>('account/message', { request: readCommand({ id, version: 0 }) }, token)
        : null
      const { drafts: entries } = await post<{
        drafts: { base: number; draft: Draft | null; version: number }[]
      }>('account/open', { id }, token)
      const drafts: Record<string, Draft> = {},
        versions: Record<number, number> = {}
      for (const e of entries) {
        versions[e.base] = e.version
        if (e.draft) drafts[e.base ? id + '/' + e.base : 'new'] = e.draft
      }
      open({
        token,
        id,
        initial,
        drafts,
        versions,
        expire: clear,
        back: async () => {
          await refresh(token)
          open(null)
        },
      })
    })
  }
  if (active) return <>{children(active)}</>
  if (token)
    return (
      <Shell
        tools={
          <button
            disabled={busy}
            onClick={() =>
              task(async () => {
                try {
                  await post('account/logout', {}, token)
                } finally {
                  clear()
                  setEmail('')
                }
              })
            }
          >
            <LogOut />
            登出
          </button>
        }
      >
        {alert}
        <div className="heading">
          <div>
            <p className="eyebrow">{library?.email}</p>
            <h1>我的稿件</h1>
          </div>
          <div className="inline">
            <button disabled={busy} onClick={() => task(() => refresh(token))}>
              <RefreshCw />
              更新
            </button>
            <button className="primary" disabled={busy || !library} onClick={() => select(randomID(), false)}>
              <PenLine />
              撰寫新稿
            </button>
          </div>
        </div>
        {library && (
          <div className="author-library">
            <section className="card">
              <h2>草稿</h2>
              {!library.drafts.length && <p className="meta">撰寫中的稿件會自動儲存在這裡。</p>}
              {library.drafts.map((d) => (
                <button key={d.id + '/' + d.base} disabled={busy} onClick={() => select(d.id, !!d.base)}>
                  <strong>{d.title || '未命名草稿'}</strong>
                  <small>
                    {d.base ? '第 ' + d.base + ' 版的修訂' : '未送出'} · {date(d.updated)}
                  </small>
                </button>
              ))}
            </section>
            <section className="card">
              <h2>投稿進度</h2>
              {!library.rows.length && <p className="meta">送出後，您可以在這裡查收意見與確認出刊。</p>}
              {library.rows.map((r) => (
                <button key={r.id} disabled={busy} onClick={() => select(r.id, true)}>
                  <strong>{r.title}</strong>
                  <small>
                    {statuses[r.status]} · {date(r.updated)}
                  </small>
                  <span>{r.latest}</span>
                </button>
              ))}
            </section>
          </div>
        )}
      </Shell>
    )
  return (
    <Shell>
      {alert}
      <section className="card author-login">
        <p className="eyebrow">TEM　 /　 AUTHOR DESK</p>
        <h1>{sent ? '查看驗證信' : '投稿與追蹤進度'}</h1>
        <p>
          {sent
            ? '請輸入寄到 ' + email + ' 的 8 位數驗證碼，10 分鐘內有效。'
            : '第一次驗證信箱會自動建立帳號。TEM 以 Email 通知審稿進度，公開署名可以選用筆名或匿名。'}
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            task(async () => {
              if (!sent) {
                const result = await post<{ local: boolean }>('account/code', { email })
                preview(result.local)
                setSent(true)
              } else {
                const { token: t } = await post<{ token: string }>('account/login', { email, code })
                sessionStorage.setItem(storage, t)
                setToken(t)
                setCode('')
                setSent(false)
                await refresh(t)
              }
            })
          }}
        >
          {sent ? (
            <Field label="Email 驗證碼">
              <input
                required
                maxLength={8}
                pattern="[0-9]{8}"
                autoComplete="one-time-code"
                inputMode="numeric"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </Field>
          ) : (
            <Field label="Email" hint="本機演練請使用 example.test 信箱">
              <input
                required
                type="email"
                autoComplete="email"
                placeholder="writer@example.test"
                value={email}
                onChange={(e) => setEmail(e.target.value.trim())}
              />
            </Field>
          )}
          {sent && local && (
            <p className="note">
              本機測試信箱可用終端機查看。<code>npm run manage -- mail {email}</code>
            </p>
          )}
          <button className="primary wide" disabled={busy}>
            <Mail />
            {sent ? '驗證並登入' : '取得驗證碼'}
          </button>
          {sent && (
            <button
              type="button"
              className="quiet wide"
              disabled={busy}
              onClick={() => {
                setSent(false)
                setCode('')
                setNotice('')
              }}
            >
              更換信箱或重寄
            </button>
          )}
        </form>
      </section>
    </Shell>
  )
}

// Keep a server revision per draft. Serialize outstanding saves so a slow
// response cannot replace newer keystrokes or race the final submission.
export function useAutosave(account: Account | undefined, key: string, draft: Draft | undefined) {
  const [state, show] = useState(''),
    [retry, again] = useState(0)
  const saved = useRef({ ...account?.drafts })
  const versions = useRef({ ...account?.versions })
  const chain = useRef(Promise.resolve())
  const latest = useRef(0)
  const base = key === 'new' ? 0 : Number(key.split('/')[1])
  function flush(value: Draft | null | undefined = draft) {
    if (!account || value === undefined) return Promise.resolve()
    const active = account
    const task = chain.current.then(async () => {
      if (saved.current[key] === value) return
      const version = versions.current[base] ?? 0
      const r = await post<{ version: number }>(
        'account/save',
        { id: active.id, base, draft: value, version },
        active.token,
      )
      if (r.version !== version + 1) throw Error('未收到儲存確認')
      versions.current[base] = r.version
      if (value) saved.current[key] = value
      else delete saved.current[key]
    })
    chain.current = task.catch(() => {})
    return task
  }
  useEffect(() => {
    if (!account) return
    const seq = ++latest.current
    if (!draft || draft === saved.current[key]) {
      show(draft ? '已自動儲存' : '開始編輯後自動儲存')
      return
    }
    show('儲存中…')
    const timer = setTimeout(
      () =>
        flush().then(
          () => {
            if (latest.current === seq) show('已自動儲存')
          },
          (err) => {
            if (latest.current === seq) show('儲存失敗 · ' + (err instanceof Error ? err.message : '請重試'))
          },
        ),
      450,
    )
    const warn = (event: BeforeUnloadEvent) => {
      if (draft !== saved.current[key]) event.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('beforeunload', warn)
    }
  }, [account, key, draft, retry])
  async function send<T>(request: Action): Promise<T> {
    if (!account) throw Error('請重新登入')
    const sending = ['submit', 'revise'].includes(request.action)
    if (sending) await flush()
    const result = await post<T>(
      'account/message',
      { request, ...(sending ? { draftVersion: versions.current[base] ?? 0 } : {}) },
      account.token,
    )
    if (request.action !== 'read') {
      const ack = result as { ok?: boolean; id?: string; op?: string }
      if (!ack.ok || ack.id !== request.id || ack.op !== request.op) throw new UnconfirmedWrite()
    }
    return result
  }
  return {
    send,
    flush,
    expire() {
      if (
        draft &&
        draft !== saved.current[key] &&
        !window.confirm(
          '登入已過期，這份草稿還沒儲存。按「取消」可先下載離線草稿。確定要捨棄變更並重新登入嗎？',
        )
      )
        return
      account?.expire()
    },
    status: (
      <span aria-live="polite">
        {state}{' '}
        {state.startsWith('儲存失敗') && (
          <button type="button" onClick={() => again((v) => v + 1)}>
            重試儲存
          </button>
        )}
      </span>
    ),
  }
}

export function PublicationLink({ url }: { url: string }) {
  const [copied, set] = useState('')
  return (
    <section className="note">
      <a href={url} target="_blank" rel="noreferrer">
        查看 TEMSys 原文 ↗
      </a>
      <button
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(url)
            set('已複製')
          } catch {
            set(url)
          }
        }}
      >
        複製原文網址
      </button>{' '}
      {copied}
      <p>
        如要轉載，請以此網址
        <a href="https://medium.com/p/import" target="_blank" rel="noreferrer">
          匯入 Medium
        </a>
        ，確認 canonical 指向 TEMSys 原文，再投稿至 TEM 專欄。
      </p>
    </section>
  )
}
