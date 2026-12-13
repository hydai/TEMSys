import { verifyPublication } from '../packages/archive.ts'

const args = process.argv.slice(2)
const [directory, publisher, article, revision, flag, reference, snapshot] = args
if ((args.length !== 4 && !(args.length === 7 && flag === '--against')) || !/^[1-9][0-9]*$/.test(revision)) {
  console.error(
    'Usage: node verify.mjs <archive-dir> <publisher-key> <article-id> <edition> [--against <reference-dir> <snapshot-sha256>]',
  )
  process.exitCode = 2
} else {
  try {
    const result = verifyPublication(
      directory,
      publisher,
      article,
      Number(revision),
      flag ? { dir: reference, snapshot } : undefined,
    )
    console.log(JSON.stringify(result))
  } catch {
    // Never print supplied paths, article text or validation internals.
    console.error('無法驗證發表紀錄，請核對公鑰、文章版本、公開檔案及參照目錄。')
    process.exitCode = 1
  }
}
