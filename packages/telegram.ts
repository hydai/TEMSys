import { z } from 'zod'
import { ensure, hour, type Store } from './store.ts'
import { randomID, type Row, type Staff } from './shared.ts'
import { botCommand, invited, access } from './editorial.ts'
import { paymentSummary } from './payouts.ts'

export function bindTelegram(db: Store, name: string, uid: string) {
  db.tx(() => {
    const user = db.user(name)
    ensure(user && user.role !== 'admin', '限有效的編輯或審稿人')
    db.run('DELETE FROM telegram WHERE name=?', name)
    if (uid !== 'off') {
      ensure(
        /^[1-9][0-9]{0,15}$/.test(uid) && Number.isSafeInteger(Number(uid)),
        '請提供 Telegram 數字 ID',
        422,
      )
      ensure(!db.one('SELECT 1 FROM telegram WHERE uid=?', uid), '這個 Telegram 帳號已綁定', 409)
      db.run('INSERT INTO telegram VALUES(?,?)', uid, name)
    }
    db.record('system', name, 'telegram', uid === 'off' ? 'off' : 'bound')
  })
}

type Button = { text: string; callback_data: string }
export type Send = (
  method: 'sendMessage' | 'answerCallbackQuery',
  body: Record<string, unknown>,
) => Promise<void>
function taskFor(db: Store, r: Row, user: Staff) {
  if (r.workflow !== 'email' || r.locked) return
  if (invited(r, user)) return 'invitation'
  if (!access(user, r)) return
  if (
    user.role === 'editor' &&
    ['Submitted', 'InReview', 'Revised', 'Delayed'].includes(r.status) &&
    r.reviewers.length < 2
  )
    return 'nominate'
  if (user.role !== 'reviewer') return
  if (r.status === 'InReview' && !r.votes.includes(user.name)) return 'review'
  if (r.status === 'Published' && paymentSummary(db, r.id, false)?.state === 'rating') return 'rating'
}
function prepare(db: Store, uid: string, paper: string, manual: boolean) {
  return db.tx(() => {
    const name = db.one<{ name: string }>('SELECT name FROM telegram WHERE uid=?', uid)?.name
    const user = name && db.user(name)
    const r = db.getPaper(paper)?.row
    if (!user || !r) return
    const kind = taskFor(db, r, user)
    if (!kind) return
    const key =
      kind + '/' + r.revision.seq + (kind === 'invitation' || kind === 'nominate' ? '/' + r.version : '')
    if (
      !manual &&
      db.one(
        'SELECT 1 FROM bot_reminders WHERE uid=? AND paper=? AND kind=? AND sent>?',
        uid,
        paper,
        key,
        db.clock() - 24 * hour,
      )
    )
      return
    const buttons: Button[][] = []
    const add = (text: string, action: string, data: Record<string, unknown> = {}) => {
      const op = randomID()
      const command = { id: r.id, action, op, version: r.version, data }
      db.run(
        'INSERT INTO bot_buttons VALUES(?,?,?,?,?)',
        op,
        uid,
        paper,
        JSON.stringify(command),
        db.clock() + 24 * hour,
      )
      buttons.push([{ text, callback_data: op }])
    }
    let text = '稿件 ' + r.id.slice(0, 8) + ' · 第 ' + r.revision.seq + ' 版'
    if (kind === 'invitation') {
      text += ' · 邀請您審稿'
      add('接受審稿', 'join')
      add('婉拒', 'decline')
    } else if (kind === 'review') {
      text += ' · 請在編輯室核對本版後再同意。'
      add('同意本版出刊', 'vote')
    } else if (kind === 'nominate') {
      text += ' · 尚未有兩名審稿人。'
      for (const s of db
        .staff()
        .filter(
          (s) =>
            s.active &&
            s.role === 'reviewer' &&
            !r.reviewers.includes(s.name) &&
            !r.nominees?.includes(s.name),
        )
        .slice(0, 20)) {
        add('提名 ' + s.name, 'nominate', { reviewers: [s.name] })
      }
    } else {
      const payment = paymentSummary(db, r.id, false)!
      text += payment.local
        ? ' · 本機模擬，等待兩票評級。'
        : ' · 稿費評級未達兩票，已評者可忽略。\n' +
          payment.title +
          '\nhttps://ethertw.github.io/RoyaltyAutoClaim/'
    }
    return {
      key,
      body: { chat_id: uid, text, ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}) },
    }
  })
}
export async function telegramTasks(db: Store, send: Send, manualUid?: string) {
  db.run('DELETE FROM bot_buttons WHERE expires<=?', db.clock())
  const ids = db.all<{ uid: string }>('SELECT uid FROM telegram')
  const papers = db.all<{ id: string }>('SELECT id FROM author_papers')
  let count = 0
  let failures = 0
  for (const { uid } of ids) {
    if (manualUid && uid !== manualUid) continue
    for (const { id } of papers) {
      const task = prepare(db, uid, id, !!manualUid)
      if (!task) continue
      try {
        await send('sendMessage', task.body)
        db.run('INSERT OR REPLACE INTO bot_reminders VALUES(?,?,?,?)', uid, id, task.key, db.clock())
        count++
      } catch {
        // A blocked chat must not starve every subsequent reviewer.
        failures++
      }
    }
  }
  ensure(!failures, '部分 Telegram 提醒未送達')
  if (manualUid && !count) await send('sendMessage', { chat_id: manualUid, text: '目前沒有待辦。' })
}
const chat = z.object({ chat: z.object({ id: z.int(), type: z.string() }) })
const sender = z.object({ id: z.int().positive() })
const update = z.object({
  message: chat.extend({ text: z.string(), from: sender }).optional(),
  callback_query: z.object({ id: z.string(), data: z.string(), from: sender, message: chat }).optional(),
})
export async function telegramUpdate(db: Store, input: unknown, send: Send) {
  const parsed = update.safeParse(input)
  if (!parsed.success) return
  const { message, callback_query: callback } = parsed.data
  const target = callback?.message ?? message
  const from = callback?.from ?? message?.from
  if (!target || !from || target.chat.type !== 'private' || target.chat.id !== from.id) return
  const uid = String(from.id)
  if (callback) {
    let text = '操作已失效，請用 /tasks 取得最新待辦。'
    try {
      botCommand(db, uid, callback.data)
      text = '已同步至 TEMSys。'
    } catch {
      /* Never send internal errors or private manuscript fields to Telegram. */
    }
    await send('answerCallbackQuery', { callback_query_id: callback.id, text })
  } else if (message?.text === '/tasks' || message?.text === '/start') {
    if (!db.one('SELECT 1 FROM telegram WHERE uid=?', uid)) {
      await send('sendMessage', { chat_id: uid, text: '請向維運申請綁定 Telegram ID ' + uid + '。' })
      return
    }
    await telegramTasks(db, send, uid)
  }
}
