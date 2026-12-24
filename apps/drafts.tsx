import { useRef } from 'react'
import { ArrowUpFromLine, Download } from 'lucide-react'
import type { Draft, Row } from '../packages/shared.ts'
import { decryptDraft, draftBase, encryptDraft } from './draft-file.ts'
import { download } from './keys.ts'
import { Field } from './ui.tsx'

export function DraftPanel({
  draft,
  account,
  row,
  edit,
  busy,
  task,
  restore,
  notice,
}: {
  account?: boolean
  draft?: Draft
  row: Row | null
  edit: number | null
  busy: boolean
  task: (fn: () => Promise<void>) => Promise<boolean>
  restore: (draft: Draft, seq: number | null) => void
  notice: (text: string) => void
}) {
  const password = useRef<HTMLInputElement>(null)
  const file = useRef<HTMLInputElement>(null)
  async function save() {
    if (!draft || !password.current) return
    const base = row ? draftBase(row, edit ?? row.revision.seq) : null
    const encrypted = await encryptDraft(draft, base, password.current.value)
    download('tem-draft.temdraft', encrypted)
    password.current.value = ''
    notice('已下載加密草稿，請另存密碼。')
  }
  async function load() {
    const selected = file.current?.files?.[0]
    if (!selected || !password.current) throw Error('請選擇加密草稿檔')
    const saved = await decryptDraft(selected, password.current.value, row)
    restore(saved.draft, saved.base?.seq ?? null)
  }
  return (
    <details className="checks">
      <summary>{draft ? '離線草稿' : '匯入修訂草稿'}</summary>
      <fieldset className="draft-fields" disabled={busy}>
        <small>
          只在本機加解密。草稿包含內文、圖片與投稿設定。
          {account ? '請另存密碼。匯入後會自動儲存至帳號。' : '請另存密碼、逐稿復原包和額度。'}
        </small>
        <Field label="草稿密碼">
          <input ref={password} type="password" autoComplete="new-password" placeholder="至少 12 個字元" />
        </Field>
        {draft && (
          <button onClick={() => task(save)}>
            <Download /> 下載加密草稿
          </button>
        )}
        <Field label="加密草稿檔">
          <input ref={file} type="file" accept=".temdraft" />
        </Field>
        <button onClick={() => task(load)}>
          <ArrowUpFromLine /> 匯入草稿
        </button>
      </fieldset>
    </details>
  )
}
