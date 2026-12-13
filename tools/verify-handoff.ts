// Use only Node built-ins. Never load code or paths supplied by the handoff.
import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const files = ['library.bundle', 'offline.zip', 'source.zip']
const [dir, expected] = process.argv.slice(2)

async function matches() {
  if (!/^[a-f0-9]{64}$/.test(expected) || !lstatSync(dir).isDirectory()) return false
  const names = [...files, 'report.json'].sort()
  if (JSON.stringify(readdirSync(dir).sort()) !== JSON.stringify(names)) return false
  for (const name of names) if (!lstatSync(join(dir, name)).isFile()) return false
  const path = join(dir, 'report.json')
  if (lstatSync(path).size > 65536) return false
  const bytes = readFileSync(path)
  if (createHash('sha256').update(bytes).digest('hex') !== expected) return false
  const report = JSON.parse(bytes.toString())
  if (report.format !== 'tem-handoff-v1' || report.scope !== 'local-synthetic') return false
  for (const name of files) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(join(dir, name))) hash.update(chunk)
    if (hash.digest('hex') !== report.sha256[name]) return false
  }
  return true
}

if (process.argv.length !== 4) {
  console.error('Usage: node tools/verify-handoff.ts <handoff-directory> <report-sha256>')
  process.exitCode = 2
} else if (await matches().catch(() => false)) {
  console.log('合成驗收報告與三份公開封裝核對相符。')
} else {
  console.error('無法核對交接目錄，請確認另存的報告摘要、檔案清單及內容。')
  process.exitCode = 1
}
