import { readFileSync, statSync } from 'node:fs'
import { verifyRecipientHistory } from '../packages/recipients.ts'

function read(path: string, limit: number): unknown {
  const file = statSync(path)
  if (!file.isFile() || file.size > limit) throw Error()
  return JSON.parse(readFileSync(path, 'utf8'))
}
const args = process.argv.slice(2)
if (args.length !== 2) {
  console.error('Usage: node tools/verify-recipients.ts <receipt.json> <history.json>')
  process.exitCode = 2
} else {
  try {
    const count = verifyRecipientHistory(read(args[0], 1024), read(args[1], 1024 * 1024))
    console.log(JSON.stringify({ matched: true, count }))
  } catch {
    console.error('無法核對改址紀錄，請檢查最新核對檔與合成地址順序。')
    process.exitCode = 1
  }
}
