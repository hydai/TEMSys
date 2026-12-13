import { useState, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import CodeMirror from '@uiw/react-codemirror'
import { markdown } from '@codemirror/lang-markdown'
import {
  ArrowRight,
  ArrowUpFromLine,
  Download,
  Eye,
  FileKey2,
  KeyRound,
  ImagePlus,
  RefreshCw,
  ShieldCheck,
  Bold,
  Heading2,
  Braces,
  SquareSigma,
  Columns2,
  PenLine,
  BookOpen,
} from 'lucide-react'
import {
  aiLevels,
  rewards,
  releaseMessage,
  media,
  blank,
  draftSchema,
  replySchema,
  termSchema,
  policy,
  licenseURL,
  randomID,
  encode,
  hex,
  eligibility,
  type Draft,
  type Row,
  type Term,
  type Medium,
} from '../packages/shared.ts'
import { createKit, send, signature, download, decrypt, encrypt, type Kit } from './keys.ts'
import { CreditPanel, type Quota } from './credit.tsx'
import { DraftPanel } from './drafts.tsx'
import { RecipientHistory, useRecipientReceipts } from './recipients.tsx'
import type { Credit } from '../packages/quota.ts'
import {
  Field,
  Shell,
  Checks,
  Preview,
  Reading,
  readCommand,
  Status,
  useTask,
  useReplyDrafts,
  useWrites,
  UnconfirmedWrite,
  type Run,
} from './ui.tsx'
import { render } from '../packages/render.ts'
const ext = [markdown()]
const sample: Draft = {
  ...blank(),
  title: '用一棵樹驗證整份名單',
  tags: ['Ethereum', 'Merkle Tree'],
  ai: '文法校正',
  explanation: '合成範例 · 僅供本機試驗',
  reward: '領取',
  markdown: [
    '當我們只想證明一筆資料在名單中，需要下載整份名單嗎？',
    '',
    '## 從兩個葉節點開始',
    '',
    '先把兩段資料分別雜湊，再將結果依固定順序組合。',
    '',
    '$$',
    'R = H(H(a) \\parallel H(b))',
    '$$',
    '',
    '```rust',
    'fn parent(left: &[u8], right: &[u8]) -> Vec<u8> {',
    '    [left, right].concat()',
    '}',
    '```',
    '',
    '這段程式只示範串接。實際的 Merkle Tree 還需要區分葉節點與內部節點。',
  ].join('\n'),
}
async function imageAsset(file: File, index: number) {
  if (!['image/png', 'image/webp', 'image/jpeg'].includes(file.type) || file.size > 5000000)
    throw Error('請使用小於 5 MB 的 PNG、JPEG 或 WebP')
  const im = await createImageBitmap(file),
    canvas = document.createElement('canvas')
  if (!im.height || im.height * im.width > 8e6) throw Error('圖片超過八百萬像素')
  canvas.width = im.width
  canvas.height = im.height
  canvas.getContext('2d')!.drawImage(im, 0, 0)
  im.close()
  const data = canvas.toDataURL('image/png').split(',')[1]
  if (data.length > 2800000) throw Error('轉檔後圖片超過 2 MB')
  return { name: 'image-' + index + '.png', data, credit: '', rights: '自製 CC BY-SA 4.0' as const }
}
function editableDraft(draft: Draft, base?: Draft): Draft {
  if (draft.ai === '未使用' && draft.explanation) draft = { ...draft, explanation: '' }
  return base?.prior && !draft.prior ? { ...draft, prior: true, source: base.source } : draft
}
type Receipt = { kit: Kit; message: string; rotation?: 'confirmed' | 'pending' }
async function creditFingerprint(credit: Credit) {
  const bytes = encode('tem-local-credit-recovery-v1/' + credit.message)
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
}
function Author() {
  const [terms, setTerms] = useState<Term[]>([])
  const [drafts, saveDrafts] = useState<Record<string, Draft>>({}),
    [mode, modeSet] = useState('撰寫'),
    [row, load] = useState<Row | null>(null),
    [edit, toggle] = useState<number | null>(null)
  const [receipt, acknowledge] = useState<Receipt | null>(null)
  // Keep the last usable dictionary if a refresh fails. Ignore responses from
  // older visits so that a slow request cannot undo a later approval or rollback.
  const glossary = useRef<AbortController | null>(null)
  async function refreshTerms() {
    glossary.current?.abort()
    const controller = new AbortController()
    glossary.current = controller
    const response = await fetch('/api/glossary', {
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    })
    const value = response.ok && (await response.json())
    if (!Array.isArray(value)) throw Error('無法取得詞典，請稍後重試')
    if (!controller.signal.aborted) setTerms(value)
  }
  // Obtaining a credit alone must not contact the editorial service.
  const writing = !!drafts.new
  const [importCount, imported] = useState(0)
  const lastImport = useRef(0)
  useEffect(() => {
    // Opening a local file must not notify the service, even on a blank tab.
    if (lastImport.current !== importCount) {
      lastImport.current = importCount
      return
    }
    if (row || writing) refreshTerms().catch(() => {})
    return () => glossary.current?.abort()
  }, [row, edit, writing, importCount])
  // Keep drafts in this tab only. Reading or replying can advance row.version
  // without changing the manuscript revision the local edits were based on.
  const draftKey = row ? row.id + '/' + (edit ?? row.revision.seq) : 'new'
  const draft = editableDraft(drafts[draftKey] ?? blank(), row?.revision)
  const stale = !!row && (edit !== row.revision.seq || row.status !== 'ChangesRequested')
  const otherBases = row
    ? Object.keys(drafts).filter(
        (k) => k.startsWith(row.id + '/') && (k !== draftKey || row.status !== 'ChangesRequested'),
      )
    : []
  const [restore, open] = useState(false),
    [activeKit, store] = useState<Kit | null>(null),
    [newKit, saveKit] = useState<Kit | null>(null),
    [restorePassword, unlock] = useState(''),
    [recoveryPassword, setRecoveryPassword] = useState(''),
    [publicationPassword, setPublicationPassword] = useState(''),
    [quota, setQuota] = useState<Quota>({ grant: '' }),
    [rights, choose] = useState(''),
    [permissions, permit] = useState<Medium[]>([])
  const [attest, attested] = useState(false),
    [signed, sign] = useState(false),
    [ready, confirm] = useState(false)
  const kit = row ? activeKit : newKit
  const { write, clearWrites } = useWrites()
  const recipients = useRecipientReceipts()
  const replies = useReplyDrafts(row?.id)
  const { task, busy, alert, setNotice } = useTask()
  const file = useRef<HTMLInputElement>(null)
  const editor = useRef<import('@uiw/react-codemirror').ReactCodeMirrorRef>(null)
  const draftPanel = (
    <DraftPanel
      key={draftKey + ':' + importCount}
      draft={row && !edit ? undefined : draft}
      row={row}
      edit={edit}
      busy={busy}
      task={task}
      notice={setNotice}
      restore={(saved, seq) => {
        const key = row ? row.id + '/' + seq : 'new'
        if (drafts[key]) {
          const target = seq ? '以第 ' + seq + ' 版為基礎的草稿' : '未送出的新稿'
          if (!window.confirm('取代本頁' + target + '的內文、圖片與投稿設定？')) return
        }
        saveDrafts((current) => ({ ...current, [key]: editableDraft(saved, row?.revision) }))
        toggle(seq)
        imported((count) => count + 1)
        attested(false)
        modeSet('撰寫')
        setNotice('已匯入本機草稿，請重新核對內容與投稿設定。')
      }}
    />
  )
  const update = (value: Partial<Draft>) =>
    saveDrafts((current) => {
      const existing = editableDraft(current[draftKey] ?? blank(), row?.revision)
      return { ...current, [draftKey]: editableDraft({ ...existing, ...value }, row?.revision) }
    })
  function discard() {
    saveDrafts((current) => {
      const next = { ...current }
      delete next[draftKey]
      return next
    })
    toggle(null)
  }
  const credit = 'credit' in quota ? quota.credit : null
  // Only this tab can match a random submission operation to a reimported
  // credit. Do not retain a bearer proof or send the fingerprint to TEM.
  const unconfirmed = useRef(new Map<string, string>())
  function consumeSubmission(clearCredit: boolean) {
    if (clearCredit) setQuota({ grant: '' })
    unconfirmed.current.clear()
    if (newKit) clearWrites(newKit.id)
    saveKit(null)
    confirm(false)
    attested(false)
  }
  const refresh = async (k: Kit, reconcile = false) => {
    const r = await send<Row>(k, readCommand({ id: k.id, version: 0 }))
    if (r.id !== k.id || !r.revision) throw Error('稿件進度回應不完整')
    recipients.reconcile(r)
    if (reconcile && newKit?.id === k.id && newKit.key === k.key) {
      const paid = r.submissionOp && unconfirmed.current.get(r.submissionOp)
      // A legacy or unknown receipt retires the kit but proves nothing
      // about the current credit. Preserve the draft and any replacement.
      consumeSubmission(!!credit && !!paid && paid === (await creditFingerprint(credit)))
    }
    acknowledge(null)
    load(r)
    toggle(null)
    open(false)
    store(k)
    choose('')
    permit([])
    sign(false)
    unlock('')
    setRecoveryPassword('')
    setPublicationPassword('')
  }
  const run: Run = (action, data) =>
    task(async () => {
      if (!kit || !row) return
      const schema = action === 'reply' ? replySchema : action === 'term' ? termSchema : null
      if (schema) {
        const checked = schema.safeParse(data)
        if (!checked.success) throw Error('請檢查欄位與身分資訊，內容尚未送出')
        data = checked.data
      }
      await write(
        kit.key,
        action,
        row,
        data ?? {},
        (request) =>
          action === 'recipient'
            ? recipients.confirm(row, request, () => send(kit, request))
            : send(kit, request),
        action === 'recipient' ? async () => ({ address: 'wallet:' + randomID() }) : undefined,
      )
      await readReceipt({ kit, message: '操作已完成' })
    })
  function insert(value: string) {
    const view = editor.current?.view
    if (view) {
      const at = view.state.selection.main
      view.dispatch({
        changes: { from: at.from, to: at.to, insert: value },
        selection: { anchor: at.from + value.length },
      })
      view.focus()
    } else update({ markdown: draft.markdown + value })
  }
  const backup = async (k: Kit) => {
    download('tem-' + k.id.slice(0, 8) + '.json', await encrypt(k, recoveryPassword))
    saveKit(k)
    setRecoveryPassword('')
    confirm(false)
  }
  const rotation = useRef<{ base: string; k: Kit } | null>(null)
  async function readReceipt(accepted: Receipt) {
    try {
      await refresh(accepted.kit)
    } catch {
      // The write is complete. Keep its read target and retire the stale
      // controls without treating an acknowledged reply as unsent.
      acknowledge(accepted)
      setRecoveryPassword('')
      setPublicationPassword('')
      setNotice('暫時無法讀取進度，請稍後重試。')
      return
    }
    if (accepted.rotation) rotation.current = null
    setNotice(accepted.message)
  }
  const submit = () =>
    task(async () => {
      if (draft.ai !== '未使用' && !draft.explanation.trim()) throw Error('請補上 AI 使用說明')
      if (draft.prior && !draft.source.trim()) throw Error('既刊稿請補上非識別性說明')
      if (draft.assets.some((a) => !a.credit.trim())) throw Error('請逐張填寫圖片來源及表彰')
      const checked = draftSchema.safeParse(draft)
      if (!checked.success) throw Error('請補齊稿件、AI 說明與素材來源，並移除信箱、地址等識別資料')
      const output = render(checked.data)
      if (output.missing) throw Error('圖片引用需為本稿附件，並有替代文字')
      if (output.unused) throw Error('請移除未引用的附件')
      if (!attest) throw Error('請先確認稿件已移除身分資訊')
      if (!kit) throw Error('請先下載復原包')
      if (!row && (!ready || !credit)) throw Error('請確認復原包並先領取投稿額度')
      if (stale) throw Error('請核對最新稿版後再送回修訂')
      const fingerprint = !row && credit ? await creditFingerprint(credit) : null
      await write(
        kit.key,
        row ? 'revise' : 'submit',
        row ?? { id: kit.id, version: 0 },
        row ? { draft, seq: edit } : { invite: credit, draft },
        async (request) => {
          try {
            return await send(kit, request)
          } catch (error) {
            if (fingerprint && error instanceof UnconfirmedWrite)
              unconfirmed.current.set(request.op, fingerprint)
            throw error
          }
        },
      )
      // Acknowledgement ends the write. Status reads have their own retry
      // path and cannot spend a second credit or resubmit a revision.
      const accepted = { kit, message: row ? '新版已送回' : '已收件，請保留復原包' }
      acknowledge(accepted)
      discard()
      if (!row) consumeSubmission(true)
      await readReceipt(accepted)
    })
  const tools = (
    <>
      <button className="quiet" disabled={busy} onClick={() => open(!restore)}>
        <FileKey2 /> 取回稿件
      </button>
      {(row || receipt) && (
        <button
          disabled={busy}
          onClick={() => {
            acknowledge(null)
            load(null)
            store(null)
            toggle(null)
            open(false)
            unlock('')
            setRecoveryPassword('')
            setPublicationPassword('')
            attested(false)
            modeSet('撰寫')
          }}
        >
          {drafts.new || newKit || !('grant' in quota) || quota.grant ? '回到未送出的新稿' : '另寫新稿'}
        </button>
      )}
    </>
  )
  const restorePanel = restore && (
    <section className="card restore">
      <h2>使用離線復原包</h2>
      <p>解密只在本機進行。請勿上傳錢包或常用金鑰。</p>
      <input aria-label="復原檔" type="file" ref={file} accept=".json" />
      <Field label="復原密碼">
        <input value={restorePassword} type="password" onChange={(e) => unlock(e.target.value)} />
      </Field>
      <button
        disabled={busy}
        className="primary"
        onClick={() =>
          task(async () => {
            const f = file.current?.files?.[0]
            if (!f || f.size > 4096) throw Error('請選擇復原包')
            const restored = await decrypt(await f.text(), restorePassword)
            await refresh(restored, true)
          })
        }
      >
        取回稿件與回覆
      </button>{' '}
      <button onClick={() => open(false)}>取消</button>
    </section>
  )
  if (receipt)
    return (
      <Shell tools={tools}>
        {alert}
        {restorePanel}
        <section className="card">
          <h2>{receipt.rotation === 'pending' ? '金鑰輪替結果待確認' : receipt.message}</h2>
          {receipt.rotation ? (
            <p>重新讀取會使用新金鑰。請保留新復原包與密碼，核對成功前請勿再次輪替。</p>
          ) : (
            <p>操作已確認，無須再次送出。可在本頁重讀進度，或稍後用復原包取回稿件。</p>
          )}
          <button className="primary" disabled={busy} onClick={() => task(() => readReceipt(receipt))}>
            <RefreshCw /> 重新讀取進度
          </button>
          {receipt.rotation === 'pending' && kit && (
            <button disabled={busy} onClick={() => task(() => refresh(kit))}>
              用原金鑰核對進度
            </button>
          )}
        </section>
      </Shell>
    )
  if (row && kit && !edit)
    return (
      <Shell tools={tools}>
        {alert}
        {restorePanel}
        <div className="heading">
          <div>
            <p className="eyebrow">稿件信箱　 /　{row.id.slice(0, 8)}</p>
            <h1>
              審稿進度 <Status r={row} />
            </h1>
          </div>
          <button onClick={() => task(() => refresh(kit))}>
            <RefreshCw /> 更新進度
          </button>
        </div>
        <Reading
          key={row.id + row.revision.seq}
          r={row}
          replies={replies}
          terms={terms}
          busy={busy}
          run={run}
          extra={
            <section className="card">
              <h2>
                <ShieldCheck /> 作者操作
              </h2>
              {draftPanel}
              {row.status === 'ChangesRequested' && (
                <button
                  className="primary wide"
                  disabled={busy}
                  onClick={() => {
                    const { seq, number, previous, created, root, ...d } = row.revision
                    if (!drafts[draftKey]) update(d)
                    toggle(seq)
                    attested(false)
                  }}
                >
                  {drafts[draftKey] ? '繼續修訂' : '撰寫新版'} <ArrowRight />
                </button>
              )}
              {otherBases.map((key) => {
                const seq = Number(key.split('/')[1])
                return (
                  <button
                    key={key}
                    disabled={busy}
                    onClick={() => {
                      toggle(seq)
                      attested(false)
                    }}
                  >
                    檢視以第 {seq} 版為基礎的草稿
                  </button>
                )
              })}
              {row.status === 'Accepted' && !row.consent && (
                <fieldset className="draft-fields" disabled={busy}>
                  <p>
                    請核對左側定稿、署名與素材。出刊後將依{' '}
                    <a href={licenseURL} target="_blank" rel="noreferrer">
                      CC BY-SA 4.0
                    </a>{' '}
                    公開，合法備份可持續存在。
                  </p>
                  <Field label="同意本版授權">
                    <select value={rights} onChange={(e) => choose(e.target.value)}>
                      <option value="">確認權利依據</option>
                      <option>本人擁有權利</option>
                      <option>已取得所有權利人授權</option>
                    </select>
                  </Field>
                  <p>另行允許 TEM 製作本版官方內容</p>
                  <div className="inline">
                    {media.map((m) => (
                      <label key={m}>
                        <input
                          type="checkbox"
                          checked={permissions.includes(m)}
                          onChange={(e) =>
                            permit(
                              e.target.checked ? [...permissions, m] : permissions.filter((x) => x !== m),
                            )
                          }
                        />{' '}
                        {m}
                      </label>
                    ))}
                  </div>
                  <label className="tick">
                    <input
                      type="checkbox"
                      checked={signed}
                      onChange={(e) => {
                        sign(e.target.checked)
                        if (!e.target.checked) setPublicationPassword('')
                      }}
                    />{' '}
                    使用獨立發表金鑰簽章並另存密鑰
                  </label>
                  {signed && (
                    <Field label="發表金鑰備份密碼">
                      <input
                        type="password"
                        value={publicationPassword}
                        onChange={(e) => setPublicationPassword(e.target.value)}
                      />
                    </Field>
                  )}
                  <button
                    className="primary wide"
                    disabled={!rights}
                    onClick={() =>
                      task(async () => {
                        const data: Record<string, unknown> = {
                          rights,
                          policy,
                          permissions,
                          root: row.revision.root,
                        }
                        await write(
                          kit.key + (signed ? '/signed' : ''),
                          'consent',
                          row,
                          data,
                          (request) => send(kit, request),
                          signed
                            ? async () => {
                                const k = await createKit(row.article)
                                const proof = await signature(
                                  k,
                                  releaseMessage(row.article, row.revision, 'author'),
                                )
                                download('publication-key.json', await encrypt(k, publicationPassword))
                                return { signature: proof }
                              }
                            : undefined,
                        )
                        await readReceipt({ kit, message: '定稿與授權已確認' })
                      })
                    }
                  >
                    確認定稿與授權
                  </button>
                </fieldset>
              )}
              {row.consent && <p>已確認第 {row.revision.seq} 版 · CC BY-SA 4.0</p>}
              {row.status === 'Published' &&
                eligibility(row.revision) === '可模擬評級' &&
                row.royaltyTitle && (
                  <RecipientHistory
                    key={row.id}
                    row={row}
                    saved={recipients.saved[row.id]}
                    remember={recipients.remember}
                    busy={busy}
                    change={() => run('recipient', { previous: row.fixtureRecipient ?? null })}
                  />
                )}
              {row.status === 'Published' &&
                row.consent?.permissions.map((kind) => (
                  <button key={kind} onClick={() => run('revokeMedia', { kind })}>
                    停止官方{kind}
                  </button>
                ))}
              {row.reason && <p>{row.reason}</p>}
              <details>
                <summary>金鑰與撤回</summary>
                <Field label="新復原密碼">
                  <input
                    disabled={busy}
                    type="password"
                    value={recoveryPassword}
                    onChange={(e) => setRecoveryPassword(e.target.value)}
                  />
                </Field>
                <button
                  onClick={() =>
                    task(async () => {
                      const base = kit.key + '/' + row.version
                      const k = rotation.current?.base === base ? rotation.current.k : await createKit(row.id)
                      const box = await encrypt(k, recoveryPassword)
                      download('tem-next-' + k.id.slice(0, 8) + '.json', box)
                      if (!window.confirm('已妥善保存新復原包？確認輪替後舊包將會失效。')) return
                      rotation.current = { base, k }
                      const proof = await signature(
                        k,
                        'tem-rotate-v1/' + row.id + '/' + row.version + '/' + kit.key,
                      )
                      const accepted: Receipt = { kit: k, message: '逐稿金鑰已輪替', rotation: 'confirmed' }
                      try {
                        await write(kit.key, 'rotate', row, proof, (request) => send(kit, request))
                        // Acknowledgement invalidates the previous kit immediately.
                        store(k)
                      } catch (e) {
                        if (!(e instanceof UnconfirmedWrite)) throw e
                        // Keep both kits until a signed read establishes which one is active.
                        accepted.rotation = 'pending'
                      }
                      setRecoveryPassword('')
                      acknowledge(accepted)
                      await readReceipt(accepted)
                    })
                  }
                >
                  輪替逐稿金鑰
                </button>
                {[
                  'Submitted',
                  'InReview',
                  'Delayed',
                  'Revised',
                  'ChangesRequested',
                  'Accepted',
                  'Scheduled',
                ].includes(row.status) && (
                  <button
                    className="danger"
                    onClick={() => window.confirm('確定撤回本輪投稿？') && run('withdraw')}
                  >
                    撤回本輪
                  </button>
                )}
              </details>
            </section>
          }
        />
      </Shell>
    )
  return (
    <Shell tools={tools}>
      {alert}
      {restorePanel}
      <div className="heading">
        <div>
          <p className="eyebrow">TEM　 /　 AUTHOR DESK</p>
          <h1>{edit ? '修訂稿件' : '撰寫新稿'}</h1>
        </div>
        <div className="inline">
          <button
            disabled={busy}
            onClick={() => {
              if (!draft.markdown || window.confirm('以範例替換本機草稿？'))
                update({ ...sample, prior: draft.prior, source: draft.source })
            }}
          >
            <BookOpen /> 載入範例
          </button>
          <button
            title="只含 Markdown。若要保留圖片與投稿設定，請使用離線草稿。"
            onClick={() => download('article.md', draft.markdown)}
          >
            <Download /> 匯出原文
          </button>
        </div>
      </div>
      <fieldset className="columns draft-fields" disabled={busy}>
        <section className="paper">
          <div className="toolbar">
            <div className="tabs">
              {['撰寫', '並排', '預覽'].map((m, i) => (
                <button className={mode === m ? 'on' : ''} key={m} onClick={() => modeSet(m)}>
                  {[<PenLine key="e" />, <Columns2 key="c" />, <Eye key="p" />][i]}
                  {m}
                </button>
              ))}
            </div>
            <label className="file">
              <ArrowUpFromLine /> 匯入 .md
              <input
                hidden
                type="file"
                accept=".md,.txt"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f)
                    task(async () => {
                      if (f.size > 500000) throw Error('檔案過大')
                      update({ markdown: await f.text() })
                    })
                }}
              />
            </label>
          </div>
          <div className="pad">
            <input
              className="headline"
              aria-label="文章標題"
              placeholder="輸入文章標題"
              value={draft.title}
              onChange={(e) => update({ title: e.target.value })}
            />
            <div className="byline">
              <span>作者</span>
              <input
                aria-label="顯示署名"
                value={draft.byline}
                onChange={(e) => update({ byline: e.target.value })}
              />
              <span>／</span>
              <select
                aria-label="語言"
                value={draft.language}
                onChange={(e) => update({ language: e.target.value as Draft['language'] })}
              >
                {Object.entries({ 'zh-TW': '繁體中文', en: 'English', ja: '日本語', other: '其他' }).map(
                  ([v, l]) => (
                    <option key={v} value={v}>
                      {l}
                    </option>
                  ),
                )}
              </select>
            </div>
            {mode !== '預覽' && (
              <div className="format">
                {['標題', '粗體', '程式碼', '公式'].map((l, i) => (
                  <button
                    key={l}
                    title={l}
                    aria-label={l}
                    onClick={() =>
                      insert(['\n## 標題\n', '**重點**', '\n```rust\n\n```\n', '\n$$\nx^2\n$$\n'][i])
                    }
                  >
                    {[<Heading2 key="h" />, <Bold key="b" />, <Braces key="p" />, <SquareSigma key="m" />][i]}
                  </button>
                ))}
                <label className="file">
                  <ImagePlus /> 插圖
                  <input
                    hidden
                    type="file"
                    accept="image/jpeg,image/webp,image/png"
                    onChange={(e) => {
                      const f = e.target.files?.[0]
                      if (f)
                        task(async () => {
                          const a = await imageAsset(
                            f,
                            Array.from({ length: 6 }, (_, i) => i + 1).find(
                              (i) => !draft.assets.some((a) => a.name === 'image-' + i + '.png'),
                            ) ?? 0,
                          )
                          if (draft.assets.length >= 6) throw Error('最多六張插圖')
                          update({
                            assets: [...draft.assets, a],
                            markdown: draft.markdown + '\n![圖片說明](assets/' + a.name + ')\n',
                          })
                        })
                    }}
                  />
                </label>
              </div>
            )}
            <div className={mode === '並排' ? 'split' : ''}>
              {mode !== '預覽' && (
                <CodeMirror
                  key={draftKey + ':' + importCount}
                  ref={editor}
                  editable={!busy}
                  readOnly={busy}
                  value={draft.markdown}
                  extensions={ext}
                  basicSetup={{
                    lineNumbers: false,
                    foldGutter: false,
                    highlightActiveLine: false,
                    autocompletion: false,
                  }}
                  minHeight="360px"
                  placeholder="從你的實作經驗開始，使用 Markdown 撰寫…"
                  onChange={(markdown) => update({ markdown })}
                />
              )}
              {mode !== '撰寫' && <Preview draft={draft} />}
            </div>
            <div className="count">
              <span>Markdown　·　{Array.from(draft.markdown).length} 字元</span>
              <span>僅存於本頁，離開前請備份草稿</span>
            </div>
            {draftPanel}
            <Checks
              draft={draft}
              terms={terms}
              onRefresh={() =>
                task(async () => {
                  await refreshTerms()
                  setNotice('詞典已更新')
                })
              }
            />
            {draft.assets.map((a, i) => (
              <section key={a.name}>
                <Field label={a.name + ' 來源及表彰'}>
                  <input
                    value={a.credit}
                    onChange={(e) =>
                      update({
                        assets: draft.assets.map((x, j) => (j === i ? { ...x, credit: e.target.value } : x)),
                      })
                    }
                  />
                </Field>
                <select
                  value={a.rights}
                  onChange={(e) =>
                    update({
                      assets: draft.assets.map((x, j) =>
                        j === i ? { ...x, rights: e.target.value as typeof a.rights } : x,
                      ),
                    })
                  }
                >
                  {['自製 CC BY-SA 4.0', 'CC0', 'CC BY 4.0', 'CC BY-SA 4.0'].map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </select>
                <button onClick={() => update({ assets: draft.assets.filter((x) => x !== a) })}>
                  移除附件
                </button>
              </section>
            ))}
          </div>
        </section>
        <aside className="rail">
          {!row && <CreditPanel quota={quota} setQuota={setQuota} task={task} />}
          <section className="card">
            <h2>
              <PenLine /> 投稿設定
            </h2>
            <Field label="主題標籤">
              <input
                placeholder="例如 Ethereum, ZK"
                value={draft.tags.join(',')}
                onChange={(e) => update({ tags: e.target.value ? e.target.value.split(',') : [] })}
              />
            </Field>
            <Field label="AI 使用揭露">
              <select value={draft.ai} onChange={(e) => update({ ai: e.target.value as Draft['ai'] })}>
                {aiLevels.map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </Field>
            {draft.ai !== '未使用' && (
              <textarea
                aria-label="AI 使用說明"
                value={draft.explanation}
                placeholder="說明 AI 協助範圍"
                onChange={(e) => update({ explanation: e.target.value })}
              />
            )}
            <label className="tick">
              <input
                type="checkbox"
                disabled={!!row?.revision.prior}
                checked={draft.prior}
                onChange={(e) => update({ prior: e.target.checked, source: '' })}
              />{' '}
              曾在其他地方發表
            </label>
            {draft.prior ? (
              <Field label="非識別性說明" hint="原文可能揭露身分。既刊稿不列入獎勵。">
                <input value={draft.source} onChange={(e) => update({ source: e.target.value })} />
              </Field>
            ) : (
              <Field label="稿費意向" hint="目前僅供模擬，請勿輸入錢包。">
                <select
                  value={draft.reward}
                  onChange={(e) => update({ reward: e.target.value as Draft['reward'] })}
                >
                  {rewards.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </Field>
            )}
            <div className="note">
              <ShieldCheck />{' '}
              <span>
                文章採{' '}
                <a href={licenseURL} target="_blank" rel="noreferrer">
                  CC BY-SA 4.0
                </a>
                。定稿時再確認授權與官方改作。
              </span>
            </div>
          </section>
          <section className="card">
            <h2>
              <KeyRound /> {row ? '送回修訂' : '逐稿復原包'}
            </h2>
            {!row && (
              <>
                <small>每篇稿件使用獨立金鑰，遺失無法用信箱找回。</small>
                {!kit ? (
                  <>
                    <Field label="本機加密密碼">
                      <input
                        type="password"
                        autoComplete="new-password"
                        placeholder="至少 12 個字元"
                        value={recoveryPassword}
                        onChange={(e) => setRecoveryPassword(e.target.value)}
                      />
                    </Field>
                    <button className="wide" onClick={() => task(async () => backup(await createKit()))}>
                      <Download /> 建立並下載復原包
                    </button>
                  </>
                ) : (
                  <>
                    <label className="tick">
                      <input type="checkbox" checked={ready} onChange={(e) => confirm(e.target.checked)} />{' '}
                      已保存復原包及密碼
                    </label>
                  </>
                )}
              </>
            )}
            <label className="tick">
              <input type="checkbox" checked={attest} onChange={(e) => attested(e.target.checked)} />{' '}
              已檢查內文、插圖及署名，只含合成資料
            </label>
            {row && stale && (
              <>
                <p>
                  這份草稿以第 {edit} 版為基礎。目前為第 {row.revision.seq} 版，暫停送出。
                </p>
                <details>
                  <summary>核對目前稿件</summary>
                  <h3>{row.revision.title}</h3>
                  <Preview draft={row.revision} />
                </details>
                {row.status === 'ChangesRequested' && (
                  <button
                    onClick={() => {
                      const key = row.id + '/' + row.revision.seq
                      if (!window.confirm('已核對新版？這會以目前草稿取代該版在本頁的草稿，不會自動送出。'))
                        return
                      saveDrafts((current) => {
                        const next = { ...current, [key]: editableDraft(draft, row.revision) }
                        delete next[draftKey]
                        return next
                      })
                      toggle(row.revision.seq)
                      attested(false)
                    }}
                  >
                    改以目前稿版為基礎
                  </button>
                )}
              </>
            )}
            <button
              className="primary wide"
              disabled={busy || !kit || (!row && !credit) || stale}
              onClick={submit}
            >
              {row ? '送回修訂' : '送出投稿'}
              <ArrowRight />
            </button>
            {row && (
              <>
                <button onClick={() => toggle(null)}>回到審稿進度</button>
                <button
                  className="danger"
                  onClick={() => {
                    if (window.confirm('確定捨棄本頁這份未送出的草稿？')) discard()
                  }}
                >
                  捨棄本機草稿
                </button>
              </>
            )}
          </section>
        </aside>
      </fieldset>
    </Shell>
  )
}
createRoot(document.getElementById('root')!).render(<Author />)
