import type { z } from 'zod'
import type { Draft } from '../packages/shared.ts'

export type DraftIssue = {
  field: 'title' | 'byline' | 'markdown' | 'tags' | 'explanation' | 'source' | 'assets'
  index?: number
  message: string
}

// Use the submission schema's first failure. Do not echo a possibly private
// value into a message or apply submission requirements to an autosave.
export function submissionIssue(draft: Draft, error: z.ZodError): DraftIssue {
  const issue = error.issues[0]
  const [field, index] = issue.path
  function describe(label: string, value: string, missing: string) {
    if (!value.trim()) return missing
    if (issue.code === 'too_big') return label + '最多 ' + issue.maximum + ' 個字元'
    return '請移除' + label + '中的信箱、地址等識別資料或無效字元'
  }
  switch (field) {
    case 'title':
      return { field, message: describe('文章標題', draft.title, '請填寫文章標題') }
    case 'byline':
      return { field, message: describe('署名', draft.byline, '請填寫署名，或填入「匿名」') }
    case 'markdown':
      return { field, message: describe('內文', draft.markdown, '請填寫文章內文') }
    case 'tags':
      return {
        field,
        message:
          typeof index === 'number'
            ? describe('單一標籤', draft.tags[index], '請移除空白標籤或多餘的逗號')
            : '最多可填寫六個主題標籤',
      }
    case 'assets':
      if (typeof index === 'number' && issue.path[2] === 'credit') {
        const asset = draft.assets[index]
        return {
          field,
          index,
          message: describe('圖片來源', asset.credit, '請填寫 ' + asset.name + ' 的來源及表彰'),
        }
      }
      return { field, message: '請檢查插圖格式、數量及檔名是否重複' }
    case 'explanation':
      return { field, message: describe('AI 使用說明', draft.explanation, '請補上 AI 使用說明') }
    case 'source':
      return { field, message: describe('既刊說明', draft.source, '既刊稿請補上非識別性說明') }
  }
  throw Error('請核對稿件格式及投稿設定')
}
