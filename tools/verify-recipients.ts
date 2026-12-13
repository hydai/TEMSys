import { readFileSync, statSync } from 'node:fs'
import { verifyRecipientHistory } from '../packages/recipients.ts'

function read(path: string, limit: number) {
  const file = statSync(path)
  if (!file.isFile() || file.size > limit) throw Error()
  return readFileSync(path, 'utf8')
}
const args = process.argv.slice(2)
const pinned = args.length === 4 && args[2] === '--checkpoint'
if (args.length !== 2 && !pinned) {
  console.error(
    'Usage: node tools/verify-recipients.ts <receipt.json> <history.json> [--checkpoint <code.txt>]',
  )
  process.exitCode = 2
} else {
  try {
    // Never take the checkpoint from the two files being compared or echo it.
    const checkpoint = pinned ? read(args[3], 256).trim() : undefined
    const count = verifyRecipientHistory(
      JSON.parse(read(args[0], 1024)),
      JSON.parse(read(args[1], 1024 * 1024)),
      checkpoint,
    )
    console.log(JSON.stringify({ matched: true, count, ...(pinned && { checkpointMatched: true }) }))
  } catch {
    console.error('無法核對改址紀錄，請檢查核對檔、合成地址順序與另存的核對碼。')
    process.exitCode = 1
  }
}
