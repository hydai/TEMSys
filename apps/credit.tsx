import { useRef, useState } from 'react'
import { Download, Ticket } from 'lucide-react'
import { finishCredit, prepareCredit, restorePacket, type Packet } from '../packages/quota.ts'
import { decryptPacket, download, encryptPacket } from './keys.ts'
import { Field, post } from './ui.tsx'

export type Quota = { grant: string } | Packet

async function issuer(): Promise<JsonWebKey> {
  const response = await fetch('/api/issuer', { cache: 'no-store', credentials: 'omit' })
  if (!response.ok) throw Error('暫時無法取得簽發公鑰')
  return response.json()
}

// Keep this panel independent of the draft, the manuscript key and its backup.
export function CreditPanel({
  quota,
  setQuota,
  task,
}: {
  quota: Quota
  setQuota: (value: Quota) => void
  task: (fn: () => Promise<void>) => Promise<boolean>
}) {
  const [password, setPassword] = useState('')
  const file = useRef<HTMLInputElement>(null)
  const empty = 'grant' in quota && !quota.grant

  async function prepare() {
    if (!('grant' in quota)) return quota
    const packet = { pending: await prepareCredit(quota.grant, await issuer()) }
    setQuota(packet)
    return packet
  }

  async function claim() {
    const packet = 'pending' in quota ? await restorePacket(quota, await issuer()) : await prepare()
    if (!('pending' in packet)) return
    // Keep the exact attempt until the response has been unblinded and verified.
    const credit = await finishCredit(
      packet.pending,
      async (request) => (await post<{ signature: string }>('issue', request)).signature,
    )
    setQuota({ credit })
    setPassword('')
  }

  async function save() {
    if (password.length < 12) throw Error('額度檔密碼至少需要 12 個字元')
    const packet = await prepare()
    const name = 'pending' in packet ? 'tem-credit-pending.json' : 'tem-credit-ready.json'
    download(name, await encryptPacket(packet, password))
    setPassword('')
  }

  async function restore() {
    const selected = file.current?.files?.[0]
    if (!selected || selected.size > 4096) throw Error('請選擇加密的待簽檔或額度檔')
    const key = await issuer()
    try {
      const value = await decryptPacket(await selected.text(), password)
      setQuota(await restorePacket(value, key))
      setPassword('')
    } catch {
      throw Error('無法匯入，請核對額度檔、密碼與簽發公鑰')
    }
  }

  return (
    <section className="card">
      <h2>
        <Ticket /> 投稿額度
      </h2>
      {'grant' in quota ? (
        <>
          <small>可先領取，稍後再投稿。緊接著投稿可能讓兩次操作被配對。</small>
          <Field label="一次性投稿額度">
            <input
              type="password"
              autoComplete="off"
              placeholder="貼上邀請碼"
              value={quota.grant}
              onChange={(e) => setQuota({ grant: e.target.value.trim() })}
            />
          </Field>
          <button className="wide" disabled={empty} onClick={() => task(claim)}>
            預先領取額度
          </button>
        </>
      ) : 'pending' in quota ? (
        <>
          <strong>待確認簽發</strong>
          <p>請保留本頁或下載待簽檔。若回應遺失，可在首次簽發後的第二個 UTC 午夜前重試。</p>
          <button className="wide" onClick={() => task(claim)}>
            以原請求領取
          </button>
        </>
      ) : (
        <>
          <strong>額度已就緒</strong>
          <p>同一份額度僅能投稿一次。若要關閉分頁，請先下載額度檔。</p>
        </>
      )}
      <details key={empty ? 'import' : 'credit' in quota ? 'ready' : 'backup'}>
        <summary>{empty ? '從加密檔匯入' : 'credit' in quota ? '備份額度' : '備份待簽請求'}</summary>
        <small>
          {empty
            ? '只在本機解密。匯入不會查詢使用狀態或自動簽發。'
            : 'credit' in quota
              ? '取得檔案與密碼的人也能用掉額度。請與稿件復原包分開保管。'
              : '待簽檔含邀請碼和去盲資料。可在領取前先下載，完成後請改存額度檔並刪除待簽檔。'}
        </small>
        {empty && (
          <Field label="待簽檔或額度檔">
            <input type="file" ref={file} accept=".json" />
          </Field>
        )}
        <Field label="額度檔密碼">
          <input
            type="password"
            autoComplete="new-password"
            placeholder="至少 12 個字元"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <button onClick={() => task(empty ? restore : save)}>
          {empty ? (
            '匯入額度檔'
          ) : (
            <>
              <Download />
              {'credit' in quota ? '下載額度檔' : '下載待簽檔'}
            </>
          )}
        </button>
      </details>
      {!('grant' in quota) && (
        <button
          className="quiet danger"
          onClick={() => {
            if (!window.confirm('確定清除此頁的額度或待簽請求？若未備份，可能無法重領。')) return
            setQuota({ grant: '' })
            setPassword('')
          }}
        >
          清除此頁額度
        </button>
      )}
    </section>
  )
}
