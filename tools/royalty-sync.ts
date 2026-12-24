import { setTimeout as wait } from 'node:timers/promises'
import { Store } from '../packages/store.ts'
import { gateway, syncRoyalties } from '../packages/royalty-sync.ts'
const watch = process.argv.includes('--watch')
const db = new Store(process.env.TEM_DATA ?? '.local/runtime')
try {
  do {
    try {
      const service = await gateway(process.argv.includes('--register'))
      const result = await syncRoyalties(db, service)
      console.log('稿費核對完成，待查筆數', result.failures.length)
      if (!watch && result.failures.length) process.exitCode = 1
    } catch {
      console.error('稿費同步未完成，請檢查網路、合約及操作權限。')
      if (!watch) process.exitCode = 1
    }
    if (watch) await wait(60000)
  } while (watch)
} finally {
  db.close()
}
