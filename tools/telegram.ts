import { setTimeout as wait } from 'node:timers/promises'
import { Store, ensure } from '../packages/store.ts'
import { telegramTasks, telegramUpdate, type Send } from '../packages/telegram.ts'

const token = process.env.TEM_TELEGRAM_TOKEN
ensure(token && /^\d+:[A-Za-z0-9_-]+$/.test(token), '請設定 TEM_TELEGRAM_TOKEN')
const db = new Store(process.env.TEM_DATA ?? '.local/runtime')
ensure(!db.get('isolated-role') && db.get('restored') !== 'hold')
async function call(method: string, body: unknown) {
  const res = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(40000),
  })
  const data = (await res.json()) as { ok: boolean; result: unknown }
  ensure(res.ok && data.ok, 'Telegram 操作失敗')
  return data.result
}
const send: Send = async (method, body) => {
  await call(method, body)
}
let next = 0
for (;;) {
  try {
    const updates = await call('getUpdates', {
      offset: Number(db.get('telegram-offset') ?? 0),
      timeout: 20,
      allowed_updates: ['callback_query', 'message'],
    })
    ensure(Array.isArray(updates))
    for (const item of updates) {
      ensure(Number.isSafeInteger(item.update_id))
      try {
        await telegramUpdate(db, item, send)
      } catch {
        console.warn('回覆失敗，請重新取得待辦。')
      }
      db.set('telegram-offset', String(item.update_id + 1))
    }
    if (Date.now() >= next) {
      next = Date.now() + 60000
      await telegramTasks(db, send)
    }
  } catch {
    console.warn('Telegram 同步暫停，稍後重試。')
    await wait(10000)
  }
}
