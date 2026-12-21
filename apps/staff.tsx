import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { startRegistration, startAuthentication } from '@simplewebauthn/browser'
import {
  ArrowLeft,
  ArrowRight,
  RefreshCw,
  KeyRound,
  Search,
  BookOpen,
  ClipboardCheck,
  LogOut,
  ListChecks,
  LogIn,
} from 'lucide-react'
import {
  statuses,
  roles,
  type Action,
  type Row,
  type Staff,
  type Term,
  eligibility,
} from '../packages/shared.ts'
import { selectSources } from '../packages/selector.ts'
import { download } from './keys.ts'
import { staffReceipt } from './receipts.ts'
import { Storyboard, type DeskPaper } from './storyboard.tsx'
import {
  AccessRevoked,
  SessionExpired,
  UnconfirmedWrite,
  Reading,
  Field,
  Shell,
  post,
  useTask,
  useReplyDrafts,
  useWrites,
  readCommand,
  Status,
  date,
  type Run,
} from './ui.tsx'

type Dashboard = {
  staff: Staff
  people: (Staff & {
    usable?: boolean
    accountVersion?: number
    github?: string
    githubState?: string
    held?: boolean
  })[]
  passkey?: boolean
  github: { synced: number; error: { at: number; message: string } | null; orphaned: string[] } | null
  rows: (Row & { title: string; seq: number })[]
  terms: Term[]
  notifications: { id: string; message: string; due: number }[]
  reports: { k: string; state: string }[]
  audit: { at: number; actor: string; action: string; state: string }[]
}
const githubReasons: Record<string, string> = {
  none: '此 GitHub 帳號不在任何 TEM 角色團隊',
  conflict: '此 GitHub 帳號同時在多個角色團隊，請先調整團隊成員',
  held: '帳號已由管理員停用',
  denied: '已取消 GitHub 授權',
  failed: 'GitHub 登入失敗，請重新嘗試',
}
// Claim the session the OAuth callback left in an HttpOnly cookie. The
// shared post() omits cookies, so this call sends same-origin credentials.
async function claimGitHub() {
  const r = await fetch('/api/github/session', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  const json = await r.json()
  if (!r.ok || typeof json?.token !== 'string') throw Error(json?.error ?? githubReasons.failed)
  return json.token as string
}
function Admin({ db, run, invite, busy }: { db: Dashboard; run: Run; invite: string; busy: boolean }) {
  const [name, setName] = useState(''),
    [password, pw] = useState(''),
    [accountVersion, selectVersion] = useState(0),
    [role, setRole] = useState<Staff['role']>('reviewer'),
    [active, enable] = useState(true)
  const selected = db.people.find((p) => p.name === name)
  return (
    <div className="columns">
      <section className="card">
        <h2>帳號與權限</h2>
        {db.github && (
          <p>
            <small>
              GitHub 團隊同步：{db.github.synced ? date(db.github.synced) : '尚未同步'}
              {db.github.error && ' · 最近失敗 ' + date(db.github.error.at) + ' ' + db.github.error.message}
            </small>
            {db.github.orphaned.length > 0 && (
              <>
                <br />
                待移交（責任編輯已失去權限）：{db.github.orphaned.map((id) => id.slice(0, 8)).join('、')}
              </>
            )}
          </p>
        )}
        {db.people.map((s) => (
          <div key={s.name} className="accountline">
            <b>{s.name}</b>
            <small>
              {s.role} · {s.active ? '有效' : '停用'}
              {s.github &&
                ' · GitHub @' +
                  s.github +
                  (s.held ? ' · 管理員停用' : s.githubState !== 'member' ? ' · ' + s.githubState : '')}
            </small>
            <button
              disabled={busy || db.staff.name === s.name}
              onClick={() => {
                setName(s.name)
                selectVersion(s.accountVersion ?? 0)
                setRole(s.role)
                enable(s.active)
                pw('')
              }}
            >
              管理
            </button>
          </div>
        ))}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            run('staff', { name, role, active, accountVersion, ...(password ? { password } : {}) }).then(
              (saved) => {
                if (saved) {
                  selectVersion(0)
                  setName('')
                  setRole('reviewer')
                  enable(true)
                }
              },
            )
            pw('')
          }}
        >
          <fieldset className="draft-fields" disabled={busy}>
            <Field label="帳號">
              <input
                required
                value={name}
                onChange={(e) => {
                  selectVersion(0)
                  setName(e.target.value)
                }}
                placeholder="英文字母開頭，3 到 32 字元"
              />
            </Field>
            <Field label="角色" hint={selected?.github ? '由 GitHub 團隊決定' : undefined}>
              <select
                value={role}
                disabled={!!selected?.github}
                onChange={(e) => setRole(e.target.value as Staff['role'])}
              >
                {roles.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </Field>
            <Field label="新密碼" hint="新增或復原時填寫。更改密碼會撤銷通行密鑰。">
              <input
                disabled={!!selected?.github}
                minLength={12}
                maxLength={128}
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => pw(e.target.value)}
              />
            </Field>
            <label>
              <input type="checkbox" checked={active} onChange={(e) => enable(e.target.checked)} /> 啟用帳號　
            </label>
            <button>儲存權限</button>
          </fieldset>
        </form>
        <h2>逐稿權限</h2>
        {db.rows.map((r) => (
          <div className="accountline" key={r.id}>
            <b>{r.id.slice(0, 8)}</b>
            <select
              aria-label="移交編輯"
              value={r.editor}
              onChange={(e) => run('transfer', { row: r, to: e.target.value })}
            >
              {/* Keep an editor who lost access visible, so choosing any
                  usable editor is a change. */}
              {!db.people.some((a) => a.usable && a.role === 'editor' && a.name === r.editor) && (
                <option value={r.editor} disabled>
                  {r.editor}（待移交）
                </option>
              )}
              {db.people
                .filter((a) => a.usable && a.role === 'editor')
                .map((s) => (
                  <option key={s.name}>{s.name}</option>
                ))}
            </select>
            <button onClick={() => run('lock', { row: r, locked: !r.locked })}>
              {r.locked ? '恢復' : '停權'}
            </button>
          </div>
        ))}
      </section>
      <aside className="rail">
        <section className="card">
          <h2>單次匿名額度</h2>
          <p>僅顯示一次，不記錄領取者。</p>
          <button disabled={busy} onClick={() => run('invite')}>
            產生額度
          </button>
          <p className="digest">{invite}</p>
        </section>
        <section className="card">
          <h2>背景工作</h2>
          {db.reports.length ? (
            db.reports.map((j) => (
              <p key={j.k}>
                {j.k}
                <button onClick={() => run('retry', { job: j.k })}>重試</button>
              </p>
            ))
          ) : (
            <small>沒有失敗工作</small>
          )}
        </section>
        <section className="card">
          <h2>操作紀錄</h2>
          {db.audit.map((log, i) => (
            <p key={i}>
              <small>
                {date(log.at)} · {log.actor}
              </small>
              <br />
              {log.action} {log.state}
            </p>
          ))}
        </section>
      </aside>
    </div>
  )
}
type SimulationResult = {
  id: string
  version: number
  recipient: string
  route: 'mail' | 'admin'
  levels: string
  text: string
}
function Decisions({
  db,
  r,
  run,
  result,
  busy,
}: {
  db: Dashboard
  r: DeskPaper
  busy: boolean
  run: Run
  result: SimulationResult | null
}) {
  const [reviewers, assign] = useState(r.reviewers),
    [when, schedule] = useState(''),
    [reason, note] = useState(''),
    [statement, setStatement] = useState('')
  const [level, vote] = useState('20,80'),
    [route, setRoute] = useState('mail')
  const levels = level.split(',').filter(Boolean).map(Number)
  const s = r.status
  const editor = db.staff.role === 'editor'
  const reader =
    'http://' + location.hostname + ':' + (Number(location.port) + 1) + '/read/' + r.article + '/'
  const open = r.threads.filter((t) => t.required && t.state !== 'resolved')
  const eligible = eligibility(r.revision) === '可模擬評級'
  const canAssign = ['Submitted', 'Delayed', 'Revised', 'InReview', 'ChangesRequested'].includes(s)
  const reviewersAvailable = db.people.filter(
    (p) => p.role === 'reviewer' && p.active && (r.reviewers.includes(p.name) || (canAssign && p.usable)),
  )
  const removed = r.reviewers.filter((name) => !reviewers.includes(name))
  const removing = !canAssign || (!reviewers.length && removed.length > 0)
  return (
    <section className="card decisions">
      <h2>
        <ClipboardCheck /> {editor ? '責任編輯' : '審查結論'}
      </h2>
      <p className="meta">
        {r.votes.length} 位已同意 · {open.length} 項必要意見未結案
      </p>
      {r.reason && <blockquote>{r.reason}</blockquote>}
      {!editor && s === 'InReview' && (
        <button
          className="primary wide"
          disabled={!!open.length || r.votes.includes(db.staff.name)}
          onClick={() => run('vote')}
        >
          同意本版出刊
        </button>
      )}
      {editor && s !== 'Publishing' && (canAssign || r.reviewers.length > 0) && (
        <details open={canAssign && (s !== 'InReview' || !r.reviewers.length)}>
          <summary>{canAssign ? '指派與移除審稿人' : '移除審稿人'}</summary>
          {s === 'InReview' && !r.reviewers.length && <p>尚未指派審稿人，無法核准定稿。</p>}
          {['Accepted', 'Scheduled'].includes(s) && <p>撤銷指派也會取消核准與出刊安排。</p>}
          {reviewersAvailable.map((t) => (
            <label className="tick" key={t.name}>
              <input
                type="checkbox"
                checked={reviewers.includes(t.name)}
                onChange={(e) =>
                  assign(e.target.checked ? [...reviewers, t.name] : reviewers.filter((n) => n !== t.name))
                }
              />{' '}
              {t.name}
            </label>
          ))}
          <button
            className="wide"
            disabled={removing ? !removed.length : !reviewers.length}
            onClick={() =>
              removing ? run('unassign', { reviewers: removed }) : run('assign', { reviewers })
            }
          >
            {removing ? '撤銷指派' : s === 'Revised' ? '交回重審' : '確認指派'}
          </button>
        </details>
      )}
      {editor && canAssign && (
        <>
          {s === 'InReview' && (
            <>
              <button className="wide" onClick={() => run('return')}>
                要求修訂
              </button>
              <button
                className="primary wide"
                disabled={!!open.length || !r.votes.length}
                onClick={() => run('accept')}
              >
                核准定稿
              </button>
            </>
          )}
          {['Submitted', 'InReview'].includes(s) && (
            <details>
              <summary>延遲或退稿</summary>
              <textarea value={reason} placeholder="給作者的說明" onChange={(e) => note(e.target.value)} />
              <button onClick={() => run('delay', { reason })}>延遲三天</button>{' '}
              {s === 'InReview' && (
                <button
                  className="danger"
                  onClick={() => window.confirm('確認退稿？') && run('reject', { reason })}
                >
                  退稿
                </button>
              )}
            </details>
          )}
        </>
      )}
      {editor &&
        s === 'Accepted' &&
        (r.consent ? (
          <>
            <p>作者已同意定稿及 CC BY-SA 4.0</p>
            <Field label="預定出刊時間（台北）">
              <input type="datetime-local" value={when} onChange={(e) => schedule(e.target.value)} />
            </Field>
            <button
              className="primary wide"
              onClick={() => run('schedule', { when: when ? Date.parse(when + '+08:00') : 0 })}
            >
              {when ? '排程出刊' : '立即出刊'}
            </button>
          </>
        ) : (
          <p>等待作者確認定稿。</p>
        ))}
      {editor && ['Scheduled', 'Accepted'].includes(s) && (
        <button className="wide" onClick={() => run('cancel')}>
          取消核准
        </button>
      )}
      {s === 'Scheduled' && <p>排定 {date(r.scheduled)} 出刊</p>}
      {s === 'Published' && (
        <>
          <a href={reader} target="_blank" rel="noreferrer">
            查看出刊頁 ↗
          </a>
          {editor && eligible && !r.royaltyTitle && <p>稿費標題待核對，暫停模擬領款。</p>}
          {editor && eligible && r.royaltyTitle && (
            <details>
              <summary>模擬稿費 v2</summary>
              <small>離線假資料 · 正式領款暫緩</small>
              <p>公開登記會連結稿費標題與收款地址，改址後仍可看見舊址。</p>
              <p>{r.royaltyTitle}</p>
              <p className="digest">{r.fixtureRecipient ?? '等待作者確認合成地址'}</p>
              <Field label="登記方式">
                <select value={route} onChange={(e) => setRoute(e.target.value)}>
                  <option value="mail">合成憑證</option>
                  <option value="admin">管理員</option>
                </select>
              </Field>
              <p>
                {route === 'mail'
                  ? '寄件方可見標題與收件信箱，使用常用信箱可能暴露身分。'
                  : '管理員登記不需要信箱，須逐次核對作者確認的地址。'}
              </p>
              <Field label="評級（逗號分隔）">
                <input value={level} onChange={(e) => vote(e.target.value)} />
              </Field>
              {[false, true].map((claim) => (
                <button key={String(claim)} onClick={() => run('simulation', { levels, route, claim })}>
                  {claim ? '模擬領取' : '計算評級'}
                </button>
              ))}
              {result?.route === route && result.levels === JSON.stringify(levels) && (
                <p>
                  {route === 'mail' ? '合成憑證' : '管理員'} · {result.text}
                </p>
              )}
            </details>
          )}
          {editor && (
            <details>
              <summary>官方內容工作</summary>
              <fieldset className="draft-fields" disabled={busy || r.locked}>
                <small>{r.locked ? '稿件已停權' : '僅供已授權的本機草案'}</small>
                {!r.consent?.permissions.length && <p>作者未開放官方改作</p>}
                {r.consent?.permissions.map((kind) => (
                  <button key={kind} onClick={() => run('adapt', { kind })}>
                    建立{kind}草案
                  </button>
                ))}
                {r.adaptations
                  .filter((j) => j.root === r.revision.root)
                  .map((job) => (
                    <Storyboard key={job.id} job={job} paper={r} run={run} reader={reader} />
                  ))}
              </fieldset>
            </details>
          )}
        </>
      )}
      {editor && r.releases.length > 0 && s !== 'Retracted' && (
        <details>
          <summary>更正與撤稿</summary>
          <Field label="公開的更正或撤稿原因">
            <textarea value={statement} onChange={(e) => setStatement(e.target.value)} />
          </Field>
          {s === 'Published' && (
            <button onClick={() => run('correct', { summary: statement })}>開啟更正</button>
          )}
          <button
            className="danger"
            onClick={() =>
              window.confirm('撤稿後主站將顯示原因。繼續？') && run('retract', { reason: statement })
            }
          >
            確認撤稿
          </button>
        </details>
      )}
    </section>
  )
}

function Desk() {
  const [db, setDb] = useState<Dashboard | null>(null),
    [row, load] = useState<DeskPaper | null>(null)
  const [name, user] = useState(''),
    [password, pw] = useState(''),
    [query, search] = useState(''),
    [result, show] = useState<SimulationResult | null>(null),
    [invite, setInvite] = useState(''),
    [status, filter] = useState('')
  const [token, auth] = useState(() => sessionStorage.getItem('tem.staff') ?? '')
  const [selection, setSelection] = useState<AbortController | null>(null)
  const { task, alert, busy, setNotice } = useTask(clear)
  const { write, clearWrites } = useWrites()
  const replies = useReplyDrafts(row?.id)
  function clear() {
    clearWrites()
    sessionStorage.removeItem('tem.staff')
    auth('')
    user('')
    pw('')
    search('')
    filter('')
    show(null)
    setNotice('')
    setDb(null)
    load(null)
    setInvite('')
  }
  function forgetPaper(id: string) {
    load(null)
    show(null)
    clearWrites(id)
    setDb(
      (d) =>
        d && {
          ...d,
          rows: d.rows.filter((r) => r.id !== id),
          notifications: d.notifications.filter((n) => n.id !== id),
        },
    )
  }
  async function message<T>(request: Action, t: string) {
    try {
      return await post<T>('message', request, t)
    } catch (e) {
      if (e instanceof AccessRevoked) forgetPaper(request.id)
      throw e
    }
  }
  async function refresh(t: string, current?: Row | null, acknowledged = false) {
    try {
      const overview = await post<Dashboard>('overview', {}, t)
      if (
        !overview.staff ||
        ![
          overview.rows,
          overview.terms,
          overview.people,
          overview.notifications,
          overview.audit,
          overview.reports,
        ].every(Array.isArray)
      )
        throw Error('伺服器回應異常')
      setDb(overview)
      if (!current) return
      if (!overview.rows.some((r) => r.id === current.id)) {
        forgetPaper(current.id)
        throw new AccessRevoked('無法再讀取這篇稿件')
      }
      const paper = await message<DeskPaper>(readCommand(current), t)
      if (paper.id !== current.id || !paper.revision || !Array.isArray(paper.threads))
        throw Error('伺服器回應異常')
      load(paper)
    } catch (e) {
      if (!acknowledged || e instanceof SessionExpired || e instanceof AccessRevoked) throw e
      // The write already committed. A failed follow-up read must not invite
      // submitting the same internal comment again with a fresh operation ID.
      setNotice((notice) => (notice || '操作已完成') + '。讀取進度失敗，請按「更新」重試。')
    }
  }
  const [github, setGithub] = useState(false)
  useEffect(() => {
    fetch('/api/github', { cache: 'no-store' })
      .then((r) => r.json())
      .then((v) => setGithub(v?.enabled === true))
      .catch(() => {})
    const reason = new URLSearchParams(location.search).get('github')
    if (reason) {
      history.replaceState(null, '', '/')
      if (reason === 'ok') task(async () => login(await claimGitHub()))
      else task(async () => Promise.reject(Error(githubReasons[reason] ?? githubReasons.failed)))
    } else if (token) task(() => refresh(token))
  }, [])
  const login = async (t: string) => {
    await refresh(t)
    auth(t)
    sessionStorage.setItem('tem.staff', t)
    pw('')
  }
  function key(enroll = false) {
    task(async () => {
      const body = { name: db?.staff.name ?? name, action: enroll ? 'enroll' : 'authenticate' }
      const opt = await post<
        Parameters<typeof startRegistration>[0]['optionsJSON'] &
          Parameters<typeof startAuthentication>[0]['optionsJSON']
      >('passkey', body, token)
      const response = enroll
        ? await startRegistration({ optionsJSON: opt })
        : await startAuthentication({ optionsJSON: opt })
      const info = await post<{ token: string }>(
        'passkey',
        { ...body, challenge: opt.challenge, response },
        token,
      )
      if (!enroll) await login(info.token)
      else setNotice('已設定通行密鑰')
    })
  }
  const run: Run = (action, payload = {}) =>
    task(async () => {
      if (!db) return
      if (action === 'invite') setInvite('')
      if (action === 'simulation') show(null)
      const { row: target, ...data } = payload
      const generate = async (): Promise<Record<string, unknown>> => {
        if (action === 'delay') return { followUp: Date.now() + 72 * 3600_000 }
        if (action !== 'selectMedia' || data.clips !== undefined) return {}
        const job = row?.adaptations.find((j) => j.id === data.job && j.state === 'pending')
        if (!job) throw Error('請重新確認草案')
        const lines = job.content.split('\n')
        const controller = new AbortController()
        setSelection(controller)
        try {
          const chosen = await selectSources(
            'Choose the most useful passages to explain ' + lines[0],
            lines.slice(1),
            3,
            controller.signal,
          )
          if (controller.signal.aborted) throw Error('已取消選段，保留原草案')
          if (!chosen?.length) throw Error('裝置端模型不可用或缺少合適段落，保留原草案')
          return { indices: chosen }
        } finally {
          setSelection(null)
        }
      }
      const info = await write(
        db.staff.name,
        action,
        (target as Row) ?? row,
        data,
        async (request) => {
          const result = await message<unknown>(request, token)
          const receipt = staffReceipt(request, result, row)
          if (!receipt) throw new UnconfirmedWrite()
          return receipt
        },
        generate,
      )
      if ('invite' in info) setInvite(info.invite)
      if ('filename' in info) download(info.filename, info.content)
      if ('duplicate' in info)
        setNotice(action === 'invite' ? '額度已產生，但邀請碼只顯示一次，無法重新取得。' : '原操作已完成')
      else if ('units' in info && row?.fixtureRecipient)
        show({
          id: row.id,
          version: row.version,
          recipient: row.fixtureRecipient,
          route: info.route,
          levels: JSON.stringify(data.levels),
          text: info.status + ' · ' + info.count + ' 票 · ' + info.units + ' 最小單位',
        })
      else setNotice('已更新')
      await refresh(token, row, true)
    })
  if (!db)
    return (
      <Shell staff>
        {alert}
        <div className="login">
          <section>
            <div className="eyebrow">TAIPEI ETHEREUM MEETUP　 /　 DESK</div>
            <h1>編輯室</h1>
            <p>從第一則建議，到最後一次校對。</p>
            <div className="motif" aria-hidden="true">
              {Array.from({ length: 7 }, (_, i) => (
                <i
                  key={i}
                  style={{ transform: 'translate(' + i * 18 + 'px,' + i * 7 + 'px) rotate(-27deg)' }}
                />
              ))}
            </div>
          </section>
          <form
            className="card"
            onSubmit={(e) => {
              e.preventDefault()
              task(async () => login((await post<{ token: string }>('login', { name, password })).token))
            }}
          >
            <h2>工作人員登入</h2>
            <Field label="帳號">
              <input required autoComplete="username" value={name} onChange={(e) => user(e.target.value)} />
            </Field>
            <Field label="密碼">
              <input
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => pw(e.target.value)}
              />
            </Field>
            <button className="primary wide" disabled={busy}>
              登入 <ArrowRight />
            </button>
            <button type="button" className="wide" onClick={() => key()}>
              <KeyRound /> 使用通行密鑰
            </button>
            {github && (
              <>
                <small>編輯與審稿人以 GitHub 團隊登入，本機密碼僅供管理員。</small>
                <button type="button" className="wide" onClick={() => location.assign('/auth/github')}>
                  <LogIn /> 以 GitHub 登入
                </button>
              </>
            )}
          </form>
        </div>
      </Shell>
    )
  const list = db.rows.filter(
    (r) => (!status || r.status === status) && r.title.toLowerCase().includes(query.toLowerCase()),
  )
  const session = db
  return (
    <Shell
      staff
      tools={
        <>
          {db.passkey ? (
            <button className="quiet" title="設定通行密鑰" onClick={() => key(true)}>
              <KeyRound />
              {db.staff.name}
            </button>
          ) : (
            <span className="quiet">{db.staff.name}</span>
          )}
          <button
            disabled={busy}
            onClick={() =>
              task(async () => {
                try {
                  await post('logout', {}, token)
                } finally {
                  clear()
                }
              })
            }
          >
            <LogOut /> 登出
          </button>
        </>
      }
    >
      {selection ? (
        <div className="toast" role="status">
          裝置端 AI 選段中…
          <button onClick={() => selection.abort()}>取消選段</button>
        </div>
      ) : (
        alert
      )}
      <div className="heading">
        <div>
          {row ? (
            <button
              className="quiet"
              disabled={busy}
              onClick={() => {
                load(null)
                show(null)
              }}
            >
              <ArrowLeft /> 稿件清單
            </button>
          ) : (
            <p className="eyebrow">TEM / {db.staff.role.toUpperCase()}</p>
          )}
          <h1>
            {row ? (
              <>
                審稿工作區 <Status r={row} />
              </>
            ) : db.staff.role === 'admin' ? (
              '平台管理'
            ) : (
              '稿件清單'
            )}
          </h1>
        </div>
        <button onClick={() => task(() => refresh(token, row))}>
          <RefreshCw /> 更新
        </button>
      </div>
      {db.staff.role === 'admin' ? (
        <Admin db={db} run={run} invite={invite} busy={busy} />
      ) : row ? (
        <Reading
          key={row.id + row.revision.seq}
          r={row}
          replies={replies}
          terms={db.terms}
          busy={busy}
          staff={db.staff}
          run={run}
          extra={
            <Decisions
              key={row.version}
              db={db}
              busy={busy}
              r={row}
              run={run}
              result={
                result?.id === row.id &&
                result.version === row.version &&
                result.recipient === row.fixtureRecipient
                  ? result
                  : null
              }
            />
          }
        />
      ) : (
        <div className="columns">
          <section className="paper">
            <div className="toolbar">
              <div className="inline">
                <Search />
                <input placeholder="搜尋標題" value={query} onChange={(e) => search(e.target.value)} />
              </div>
              <select value={status} aria-label="狀態" onChange={(e) => filter(e.target.value)}>
                <option value="">全部狀態</option>
                {Object.entries(statuses).map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
              </select>
            </div>
            {!list.length && (
              <div className="empty">
                <BookOpen />
                <h2>沒有符合的稿件</h2>
                <p>收件或完成指派後，稿件會出現在這裡。</p>
              </div>
            )}
            {list.map((r) => (
              <button className="entry row" key={r.id} onClick={() => task(() => refresh(token, r))}>
                <div>
                  <small>
                    第 {r.seq} 版　·　{date(r.updated)}
                  </small>
                  <h2>{r.title}</h2>
                </div>
                <Status r={r} />
                <ArrowRight />
              </button>
            ))}
          </section>
          <aside className="rail">
            <section className="card">
              <h2>
                <ListChecks /> 工作提醒
              </h2>
              {!db.notifications.length && <small>目前沒有新提醒</small>}
              {db.notifications.slice(0, 10).map((n, i) => (
                <button
                  className="update"
                  key={i}
                  onClick={() =>
                    task(() =>
                      refresh(
                        token,
                        session.rows.find((r) => r.id === n.id),
                      ),
                    )
                  }
                >
                  <small>{date(n.due)}</small>
                  {n.message}
                </button>
              ))}
            </section>
            {db.staff.role === 'editor' && (
              <section className="card">
                <h2>共享詞典</h2>
                {!db.terms.length && <small>尚無提案</small>}
                {db.terms.map((t) => (
                  <div key={t.version}>
                    <p>
                      {t.from} → {t.to}
                    </p>
                    <small>
                      {t.context} · v{t.version}
                    </small>
                    <p>語言　{t.language}</p>
                    <p>同義詞　{t.aliases.join('、') || '無'}</p>
                    <p>例外　{t.exceptions.join('、') || '無'}</p>
                    <button
                      onClick={() => run(t.approved ? 'termRevert' : 'termApproval', { version: t.version })}
                    >
                      {t.approved ? '回復上一版' : '核准譯名'}
                    </button>
                  </div>
                ))}
              </section>
            )}
          </aside>
        </div>
      )}
    </Shell>
  )
}
createRoot(document.getElementById('root')!).render(<Desk />)
