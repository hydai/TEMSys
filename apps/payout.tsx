import { useState } from 'react'
import { randomID, type Payment } from '../packages/shared.ts'
import { type Run, Field } from './ui.tsx'
export function Payout({ payment: p, busy, run }: { payment: Payment; busy: boolean; run?: Run }) {
  const [address, set] = useState(() => (p.local ? 'wallet:' + randomID() : ''))
  const [confirmed, confirm] = useState(false)
  const [donating, donate] = useState(false)
  const state = {
    address: '待確認收款地址',
    pending: '等待登記',
    rating: '匿名評級中',
    claimable: '已可領款',
    claimed: '已領款',
    donated: '已捐給 TEM',
    check: '請聯絡編輯核對',
  }[p.state]
  return (
    <section className="checks">
      <h3>
        {p.local ? '本機模擬 · ' : ''}
        {p.donation ? '捐給 TEM' : '稿費'}
      </h3>
      <p>
        {state} · {p.votes} 票
      </p>
      <small>{p.title}</small>
      {p.local && <p>僅合成資料，未送出交易。</p>}
      {p.recipient && <p className="digest">{p.recipient}</p>}
      {p.state === 'address' && run && (
        <>
          <label className="tick">
            <input
              type="checkbox"
              checked={donating}
              onChange={(e) => {
                donate(e.target.checked)
                confirm(false)
              }}
            />
            將本篇稿費捐給 TEM（ETHTaipei 金庫）
          </label>
          {!donating && (
            <Field label={p.local ? '合成收款地址' : '收款地址'}>
              <input
                value={address}
                readOnly={p.local}
                onChange={(e) => {
                  set(e.target.value)
                  confirm(false)
                }}
              />
            </Field>
          )}
          <label className="tick">
            <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
            {donating
              ? '確認捐贈，登記後無法改為自行領取。'
              : '確認地址無誤，了解正式登記會公開地址與稿費標題。'}
          </label>
          <button
            disabled={busy || !confirmed || (!donating && !address)}
            onClick={() =>
              run('payout', donating ? { donation: true, confirmed } : { recipient: address, confirmed })
            }
          >
            {donating ? '確認並捐給 TEM' : '確認並登記地址'}
          </button>
        </>
      )}
      {p.local && run && p.state === 'claimable' && !p.donation && (
        <button disabled={busy} onClick={() => run('claimLocal')}>
          模擬領取稿費
        </button>
      )}
      {!p.local && (
        <a href="https://ethertw.github.io/RoyaltyAutoClaim/" target="_blank" rel="noreferrer">
          前往 RoyaltyAutoClaim ↗
        </a>
      )}
    </section>
  )
}
