import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { getConnInfo } from '@hono/node-server/conninfo'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { resolve } from 'node:path'
import { readerFiles } from './static.ts'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { staffPassword } from '../packages/shared.ts'
import { Store, ensure } from '../packages/store.ts'
import { staffAction, overview } from '../packages/editorial.ts'
import { authorApi, apiError } from './author-api.ts'
import { passkey } from '../packages/passkey.ts'
import { GitHub, githubConfig, syncRoster } from '../packages/github.ts'
import { githubRoutes } from './github.ts'
import { sha } from '../packages/proofs.ts'
import { work, buildSite } from '../packages/publisher.ts'

process.umask(0o077)
const dir = resolve(process.env.TEM_DATA ?? '.local/runtime')
function handleContention(error: unknown) {
  // SQLite extended result codes retain the primary code in the low byte.
  // Retry SQLITE_BUSY / SQLITE_LOCKED only. Configuration, integrity and
  // restore errors must still stop startup or surface to the operator.
  if (
    error instanceof Error &&
    'code' in error &&
    error.code === 'ERR_SQLITE_ERROR' &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    [5, 6].includes(error.errcode & 0xff)
  ) {
    console.warn('資料庫忙碌，稍後重試')
    return
  }
  throw error
}
async function openStore() {
  for (;;) {
    try {
      return new Store(dir)
    } catch (error) {
      handleContention(error)
      await wait(3000)
    }
  }
}
const db = await openStore()
const github = githubConfig()
const gh = github && new GitHub(github)
if (github) {
  db.localRoles = ['admin']
  db.githubStaleMs = 3 * github.syncMs
}
let syncing = false
async function syncTeams() {
  if (!gh || syncing) return
  syncing = true
  try {
    await syncRoster(db, gh)
  } catch (error) {
    handleContention(error)
  } finally {
    syncing = false
  }
}
function poll() {
  try {
    work(db)
  } catch (error) {
    handleContention(error)
  }
}
const base = Number(process.env.PORT ?? 4173)
// Public origin of the editorial room behind a TLS proxy, for example
// https://desk.example.org. The proxy must forward the original Host header.
// GitHub callbacks, passkeys, cookies and the POST origin check use it.
const staffOrigin = process.env.TEM_STAFF_ORIGIN ? new URL(process.env.TEM_STAFF_ORIGIN).origin : undefined
ensure(
  !staffOrigin || staffOrigin === process.env.TEM_STAFF_ORIGIN?.replace(/\/$/, ''),
  'TEM_STAFF_ORIGIN 只能包含協定、主機與連接埠',
)
ensure(!staffOrigin || /^https?:/.test(staffOrigin), 'TEM_STAFF_ORIGIN 須為 http 或 https')
ensure(db.get('restored') !== 'hold', '復原核對尚未完成')
ensure(!db.get('isolated-role'), '隔離復原資料不可用於合併服務')
if (process.env.TEM_JOB_MODE === 'worker') {
  poll()
  setInterval(poll, 3000)
  if (gh) {
    void syncTeams()
    setInterval(syncTeams, gh.config.syncMs)
  }
} else {
  // Keep the editorial API and retraction worker available while the reader
  // waits for an authoritative snapshot, including after a partial restore.
  let readerReady = false
  function prepareReader() {
    try {
      buildSite(db)
      readerReady = true
    } catch {
      setTimeout(prepareReader, 5000)
    }
  }
  prepareReader()
  for (const [offset, mode] of ['author', 'staff', 'reader'].entries()) {
    const app = new Hono()
    const port = base + offset
    const external = mode === 'staff' && staffOrigin ? new URL(staffOrigin).host : undefined
    const originOf = (host: string | undefined) =>
      external && host === external ? staffOrigin! : 'http://' + host
    app.use('*', async (c, next) => {
      const host = c.req.header('host') ?? ''
      ensure(['127.0.0.1:' + port, 'localhost:' + port, external].includes(host), '限本機連線')
      c.header('X-Content-Type-Options', 'nosniff')
      c.header('X-Frame-Options', 'DENY')
      c.header('Referrer-Policy', 'no-referrer')
      c.header('Cache-Control', 'no-store')
      c.header(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; connect-src 'self'",
      )
      if (c.req.method === 'POST') {
        ensure(
          c.req.header('content-type') === 'application/json' && c.req.header('origin') === originOf(host),
        )
      }
      await next()
    })
    app.use('/api/*', bodyLimit({ maxSize: 20_000_000 }))
    app.onError(apiError)
    app.get('/health', (c) => c.json({ ready: true, scope: 'local', mode }))
    if (mode === 'author') app.route('/', authorApi(db, 'both'))
    if (mode === 'staff') {
      githubRoutes(app, db, gh, originOf, (c) => {
        // Behind the proxy every connection comes from it. Use the address the
        // proxy appended last, which a client cannot forge.
        const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()
        if (external && c.req.header('host') === external && forwarded) return forwarded
        return getConnInfo(c).remote.address ?? 'unknown'
      })
      app.post('/api/login', async (c) => {
        const { name, password } = z
          .strictObject({ name: z.string().max(32), password: staffPassword })
          .parse(await c.req.json())
        return c.json({ token: db.login(name, password) })
      })
      app.post('/api/passkey', async (c) =>
        c.json(
          await passkey(
            db,
            c.req.header('x-tem-token') ?? '',
            originOf(c.req.header('host')),
            await c.req.json(),
          ),
        ),
      )
      app.post('/api/logout', (c) => {
        db.run('DELETE FROM sessions WHERE digest=?', sha(c.req.header('x-tem-token') ?? ''))
        return c.json({ ok: true })
      })
      app.post('/api/overview', (c) => c.json(overview(db, db.session(c.req.header('x-tem-token') ?? ''))))
      app.post('/api/message', async (c) => {
        const b = await c.req.json<{ action: string }>()
        return c.json(
          staffAction(db, c.req.header('x-tem-token') ?? '', b),
          ['schedule', 'retract'].includes(b.action) ? 202 : 200,
        )
      })
    }
    if (mode === 'reader')
      app.use('*', async (c, next) => {
        if (
          !readerReady ||
          db.get('quarantine') === 'hold' ||
          db.one("SELECT 1 FROM settings WHERE k LIKE 'pending-retraction/%'")
        )
          return c.text('正在核對出版紀錄，暫停提供閱讀與下載。', 503)
        await next()
      })
    app.use('*', mode === 'reader' ? readerFiles(dir) : serveStatic({ root: resolve('dist/' + mode) }))
    // Container listeners are only mapped to host loopback by compose.
    serve({ fetch: app.fetch, port, hostname: process.env.TEM_CONTAINER === '1' ? '0.0.0.0' : '127.0.0.1' })
    console.log(mode + ' http://127.0.0.1:' + port)
  }
  if (!process.env.TEM_JOB_MODE) {
    setInterval(poll, 2000)
    if (gh) {
      void syncTeams()
      setInterval(syncTeams, gh.config.syncMs)
    }
  }
}
