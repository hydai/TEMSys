import { useRef, useState } from 'react'
import {
  advanceRecipient,
  checkReceipt,
  recipientCheckpoint,
  type RecipientReceipt,
} from '../packages/recipients.ts'
import type { Action, Row } from '../packages/shared.ts'
import { download } from './keys.ts'
import { UnconfirmedWrite } from './ui.tsx'

type Saved = { proof: RecipientReceipt; source: 'local' | 'file' | 'checkpoint' }

// Keep the author's copy separate from progress responses. Only extend a
// sequence begun here or restored from a matching, independently kept file.
export function useRecipientReceipts() {
  const [saved, setSaved] = useState<Record<string, Saved>>({})
  const pending = useRef(new Map<string, RecipientReceipt>())
  function remember(id: string, proof: RecipientReceipt, source: Saved['source'] = 'local') {
    pending.current.delete(id)
    setSaved((current) => ({ ...current, [id]: { proof, source } }))
  }
  function reconcile(row: Row) {
    const candidate = pending.current.get(row.id)
    if (candidate && checkReceipt(row, candidate)) remember(row.id, candidate)
  }
  async function confirm(row: Row, request: Action, deliver: () => Promise<unknown>) {
    const prior = saved[row.id]?.proof
    if (prior && !checkReceipt(row, prior)) throw Error('改址紀錄不符，請先核對進度')
    if (row.fixtureRecipient && !prior) return deliver()
    if (!row.royaltyTitle || (!row.fixtureRecipient && row.recipientHead)) throw Error('改址紀錄不完整')
    const candidate = advanceRecipient(row.article, row.royaltyTitle, String(request.data.address), prior)
    try {
      const result = await deliver()
      remember(row.id, candidate)
      return result
    } catch (error) {
      // A signed read can confirm a lost acknowledgement without another change.
      if (error instanceof UnconfirmedWrite) pending.current.set(row.id, candidate)
      throw error
    }
  }
  return { saved, remember, confirm, reconcile }
}

export function RecipientHistory({
  row,
  saved,
  remember,
  busy,
  change,
}: {
  row: Row
  saved?: Saved
  remember: (id: string, proof: RecipientReceipt, source: Saved['source']) => void
  busy: boolean
  change: () => void
}) {
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(false)
  const [code, setCode] = useState('')
  const verified = saved && checkReceipt(row, saved.proof)
  const mismatch = !!saved && !verified
  const legacy = !!row.fixtureRecipient && !row.recipientHead
  const fileOnly = verified && saved.source === 'file'
  const awaitingCode = !legacy && (!verified || fileOnly)
  function compare(proof: RecipientReceipt) {
    if (recipientCheckpoint(proof) !== code.trim()) {
      setError('改址核對碼不符。請確認核對檔與進度是否一起回到了舊版。')
      return
    }
    remember(row.id, proof, 'checkpoint')
    setCode('')
    setError('')
  }
  async function restore(file: File) {
    setChecking(true)
    setError('')
    try {
      if (file.size > 1024) throw Error()
      const proof = checkReceipt(row, JSON.parse(await file.text()))
      if (!proof || (saved && proof.count <= saved.proof.count)) throw Error()
      if (saved && proof.count === saved.proof.count + 1 && proof.previous !== saved.proof.digest)
        throw Error()
      if (code) compare(proof)
      else remember(row.id, proof, 'file')
    } catch {
      setError('核對失敗，請檢查檔案、稿件與最新進度。')
    } finally {
      setChecking(false)
    }
  }
  return (
    <fieldset className="draft-fields" disabled={busy || checking}>
      <p>僅測試逐稿隨機地址，不收真實錢包。</p>
      <p>公開登記會連結稿費標題與收款地址。改址會留下新舊地址，換回原址也無法消除這段紀錄。</p>
      <p className="digest">{row.fixtureRecipient}</p>
      {mismatch && <p role="alert">本機紀錄與進度不符，請更新進度或核對最新檔案。</p>}
      {legacy && <p>此稿缺少早期改址紀錄，無法核對完整歷史。</p>}
      {verified && (
        <>
          <p>核對檔與進度相符，共 {verified.count} 次地址確認。</p>
          {fileOnly && <p>未比對另存的核對碼，無法排除兩份紀錄一起回退。</p>}
          {saved.source === 'checkpoint' && <p>已與另存的改址核對碼比對，結果相符。</p>}
          {saved.source === 'local' && (
            <>
              <p>請把下方核對碼和核對檔分開保存。每次改址後都要更新兩者，勿公開分享。</p>
              <p>
                <code className="digest" aria-label="本次改址核對碼">
                  {recipientCheckpoint(verified)}
                </code>
              </p>
            </>
          )}
          <button
            disabled={!!code && !!fileOnly}
            onClick={() => download('tem-recipients.json', JSON.stringify(verified))}
          >
            下載改址核對檔
          </button>
        </>
      )}
      {awaitingCode && (
        <>
          {!verified && (
            <p>
              {row.recipientHead
                ? '核對檔只在本機讀取。若未載入就繼續改址，本頁無法延續先前的核對紀錄。'
                : '若曾確認地址，請先核對備份。核對檔只在本機讀取。'}
            </p>
          )}
          <label className="field">
            另存的改址核對碼（選填）
            <input
              type="text"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={code}
              onChange={(e) => {
                setCode(e.currentTarget.value)
                setError('')
              }}
            />
          </label>
          {verified ? (
            <button disabled={!code} onClick={() => compare(verified)}>
              比對核對碼
            </button>
          ) : (
            <label className="field">
              載入改址核對檔
              <input
                type="file"
                accept=".json"
                onChange={(e) => {
                  const file = e.currentTarget.files?.[0]
                  e.currentTarget.value = ''
                  if (file) void restore(file)
                }}
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
        </>
      )}
      <button disabled={mismatch || (awaitingCode && !!code)} onClick={change}>
        {row.fixtureRecipient ? '更換合成地址' : '確認合成地址'}
      </button>
    </fieldset>
  )
}
