import { Hono, type ErrorHandler } from 'hono'
import { z } from 'zod'
import { writerAction } from '../packages/editorial.ts'
import { publicIssuer, issue } from '../packages/issuer.ts'
import { Problem, type Store } from '../packages/store.ts'

export const apiError: ErrorHandler = (e, c) => {
  if (e instanceof Problem) return c.json({ error: e.message }, e.status as 403)
  if (e instanceof z.ZodError || e instanceof SyntaxError)
    return c.json({ error: '請檢查必填資料、附件及可能暴露身分的資訊' }, 422)
  if (process.env.NODE_ENV === 'test') console.error(e.name)
  return c.json({ error: '操作未完成，請核對狀態再試' }, 500)
}

// The demo mounts both roles. The isolated experiment runs each route set
// with a different store and gives the editorial role only the public key.
export function authorApi(db: Store, role: 'issuer' | 'editorial' | 'both') {
  const app = new Hono()
  if (role !== 'editorial') {
    app.get('/api/issuer', (c) => c.json(publicIssuer(db)))
    app.post('/api/issue', async (c) => {
      db.limit('issue', 60, 60)
      return c.json({ signature: await issue(db, await c.req.json()) })
    })
  }
  if (role !== 'issuer') {
    app.post('/api/challenge', (c) => {
      db.limit('author', 180, 60)
      return c.json(db.challenge('author'))
    })
    app.post('/api/message', async (c) => {
      const envelope = await c.req.json<{ request: { action: string } }>()
      const result = writerAction(db, envelope)
      return c.json(result, envelope.request.action === 'submit' ? 201 : 200)
    })
    app.get('/api/glossary', (c) => c.json(db.terms()))
  }
  return app
}
