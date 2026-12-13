import type { Medium } from './shared.ts'

export type Clip = { id: string; text: string }
export const clipLimit = (kind: Medium) => (kind === '宣傳' ? 2 : kind === '摘要' ? 4 : 6)
