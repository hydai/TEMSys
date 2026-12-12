import { readFileSync } from 'node:fs'
import { verifyAuthorRelease } from '../packages/author-release.ts'

// Run from a separately trusted checkout. Never execute the supplied app.
const args = process.argv.slice(2)
if (args.length !== 4) {
  console.error('Usage: node tools/verify-author.ts <directory> <release.json> <publisher-key> <release-id>')
  process.exitCode = 2
} else {
  const [dir, record, publisher, releaseId] = args
  try {
    const { authorSha256, issuerId } = verifyAuthorRelease(dir, readFileSync(record, 'utf8'), {
      publisher,
      releaseId,
    })
    console.log(JSON.stringify({ releaseId, authorSha256, issuerId }))
  } catch {
    // Do not echo untrusted JSON, filesystem paths or client data.
    console.error('作者端發行驗證失敗，請核對發行紀錄、信任來源與檔案。')
    process.exitCode = 1
  }
}
