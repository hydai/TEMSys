import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { Store, ensure, secret } from '../packages/store.ts'
import { buildSite, mirror, work, here } from '../packages/publisher.ts'
import { snapshot, recover, purge, resume } from '../packages/recovery.ts'
import { inspect } from '../packages/archive.ts'
import { roles } from '../packages/shared.ts'
process.umask(0o077)
const [op, a, b, c] = process.argv.slice(2)
const dir = resolve(process.env.TEM_DATA ?? '.local/runtime')
const pass = process.env.TEM_BACKUP_PASSWORD ?? ''
if (op === 'restore') {
  ensure(a && b && c && pass, 'restore <archive> <latest-checkpoint> <new-directory>')
  recover(resolve(c), resolve(a), resolve(b), pass)
  console.log('復原至新目錄，尚未啟動。核對最新撤稿、刪除與權限後執行 resume。')
} else {
  const db = new Store(dir)
  try {
    ensure(db.get('restored') !== 'hold' || op === 'verify' || op === 'resume', '請先核對復原內容')
    switch (op) {
      case 'demo': {
        if (!db.staff().length)
          db.tx(() => {
            for (const [name, role] of [
              ['editor', 'editor'],
              ['reviewer', 'reviewer'],
              ['keeper', 'admin'],
              ['steward', 'admin'],
            ] as const) {
              const password = secret().slice(0, 18)
              db.manage(name, role, password)
              console.log(name + '　' + password)
            }
            db.run(
              'INSERT INTO terms(value,approved) VALUES(?,1)',
              JSON.stringify({
                from: 'smart contract',
                to: '智慧合約',
                context: '台灣技術用語',
                language: 'zh-TW',
                aliases: ['smart contracts'],
                exceptions: [],
              }),
            )
          })
        if (!existsSync(here(db))) buildSite(db)
        console.log('本機測試額度（一次性） ' + db.invite())
        break
      }
      case 'account': {
        const role = roles.find((r) => r === b)
        ensure(
          a && role && process.env.TEM_INITIAL_PASSWORD && !db.staff().some((x) => x.name === a),
          'account <name> <role> 僅新增帳號',
        )
        db.manage(a, role, process.env.TEM_INITIAL_PASSWORD)
        break
      }
      case 'invite':
        console.log(db.invite())
        break
      case 'jobs':
        work(db)
        break
      case 'site':
        console.log(buildSite(db))
        break
      case 'mirror':
        console.log(mirror(db))
        break
      case 'verify':
        console.log(inspect(here(db), new Set([db.get('public')!])).batch)
        break
      case 'backup':
        ensure(a && pass, '指定備份路徑及 TEM_BACKUP_PASSWORD')
        console.log(await snapshot(db, resolve(a), pass))
        break
      case 'resume':
        resume(db)
        break
      case 'quarantine':
        db.set('quarantine', 'hold')
        break
      case 'unquarantine':
        ensure(!db.one("SELECT 1 FROM settings WHERE k LIKE 'pending-retraction/%'"), '撤稿尚未同步')
        inspect(here(db), new Set([db.get('public')!]))
        buildSite(db)
        db.set('quarantine', 'checked')
        break
      case 'purge':
        console.log(purge(db, Number(a), b === '--apply'))
        break
      default:
        throw Error(
          '使用 demo / invite / account / site / jobs / mirror / verify / backup / restore / resume / purge / quarantine / unquarantine',
        )
    }
  } finally {
    db.close()
  }
}
