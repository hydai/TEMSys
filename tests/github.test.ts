import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Hono } from 'hono'
import { Store } from '../packages/store.ts'
import { GitHub, githubStatus, pkce, syncRoster, type GitHubConfig } from '../packages/github.ts'
import { staffAction, writerAction, overview } from '../packages/editorial.ts'
import { buildSite } from '../packages/publisher.ts'
import { recover, snapshot } from '../packages/recovery.ts'
import { passkey } from '../packages/passkey.ts'
import { redeem } from '../packages/quota.ts'
import { publicIssuer, issue } from '../packages/issuer.ts'
import { keypair, signed } from '../packages/proofs.ts'
import { randomID, blank, authorization, type Draft } from '../packages/shared.ts'
import { githubRoutes } from '../apps/github.ts'
import { apiError } from '../apps/author-api.ts'

type Person = { id: number; login: string }
const host = 'localhost:4174'
const minutes = 60_000

// A local stand-in for the GitHub endpoints TEMSys calls. It checks the App
// JWT signature, the installation token, the OAuth client and PKCE.
async function mockGitHub(t: test.TestContext, publicKey: string) {
  const teams: Record<string, Person[]> = { 'tem-admins': [], 'tem-editors': [], 'tem-reviewers': [] }
  const codes = new Map<string, { user: Person; challenge: string }>()
  const tokens = new Map<string, Person>()
  const state = { down: false, calls: 0, redirect: 'http://' + host + '/auth/github/callback' }
  const appJwt = (auth = '') => {
    const [h, p, s] = auth.replace(/^Bearer /, '').split('.')
    if (!s) return false
    const ok = createVerify('RSA-SHA256')
      .update(h + '.' + p)
      .verify(publicKey, Buffer.from(s, 'base64url'))
    return ok && JSON.parse(Buffer.from(p, 'base64url').toString()).iss === 'Iv1.test'
  }
  const server = createServer(async (req, res) => {
    state.calls++
    const url = new URL(req.url!, 'http://x')
    const auth = req.headers.authorization
    let body = ''
    for await (const chunk of req) body += chunk
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (url.pathname === '/orgs/tem/installation' && appJwt(auth)) return send(200, { id: 7 })
    if (url.pathname === '/app/installations/7/access_tokens' && req.method === 'POST' && appJwt(auth))
      return send(201, { token: 'inst-token', expires_at: new Date(Date.UTC(2027, 0, 1)).toISOString() })
    const team = url.pathname.match(/^\/orgs\/tem\/teams\/([a-z-]+)\/members$/)
    if (team && auth === 'Bearer inst-token') {
      if (state.down || !teams[team[1]]) return send(404, { message: 'Not Found' })
      const page = Number(url.searchParams.get('page'))
      return send(200, teams[team[1]].slice((page - 1) * 100, page * 100))
    }
    if (url.pathname === '/login/oauth/access_token' && req.method === 'POST') {
      const b = JSON.parse(body)
      const grant = codes.get(b.code)
      codes.delete(b.code)
      if (
        !grant ||
        b.client_id !== 'Iv1.test' ||
        b.client_secret !== 'client-secret' ||
        b.redirect_uri !== state.redirect ||
        pkce(b.code_verifier) !== grant.challenge
      )
        return send(200, { error: 'bad_verification_code' })
      const token = 'user-' + randomID()
      tokens.set(token, grant.user)
      return send(200, { access_token: token, token_type: 'bearer' })
    }
    if (url.pathname === '/user' && tokens.has(auth?.replace(/^Bearer /, '') ?? ''))
      return send(200, tokens.get(auth!.replace(/^Bearer /, '')))
    send(401, { message: 'Bad credentials' })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const { port } = server.address() as { port: number }
  return { base: 'http://127.0.0.1:' + port, teams, codes, state }
}

// `publicOrigin` stands for the editorial room behind a TLS proxy.
async function fixture(t: test.TestContext, publicOrigin?: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const github = await mockGitHub(t, publicKey)
  mkdirSync('.local', { recursive: true })
  const tmp = mkdtempSync(resolve('.local', 'github-'))
  let now = Date.UTC(2026, 11, 19)
  const db = new Store(join(tmp, 'data'), () => now)
  t.after(() => {
    db.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  const config: GitHubConfig = {
    org: 'tem',
    clientId: 'Iv1.test',
    clientSecret: 'client-secret',
    privateKey,
    teams: { admin: 'tem-admins', editor: 'tem-editors', reviewer: 'tem-reviewers' },
    syncMs: 5 * minutes,
    api: github.base,
    web: github.base,
  }
  // Break-glass administrator created before GitHub teams are enforced.
  db.manage('keeper', 'admin', 'local-test-only')
  db.localRoles = ['admin']
  db.githubStaleMs = 3 * config.syncMs
  const gh = new GitHub(config, () => now)
  const app = new Hono()
  app.onError(apiError)
  const site = publicOrigin ? new URL(publicOrigin).host : host
  if (publicOrigin) github.state.redirect = publicOrigin + '/auth/github/callback'
  githubRoutes(
    app,
    db,
    gh,
    publicOrigin ? () => publicOrigin : undefined,
    (c) => c.req.header('x-test-client') ?? 'local',
  )
  const cookies = (r: Response) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .filter((c) => !c.endsWith('='))
      .join('; ')
  // Walk the browser through GitHub and back. Returns the callback result
  // and, on success, the claimed session token.
  async function signIn(user: Person, tamper: { state?: string; cookie?: string } = {}) {
    const start = await app.request('/auth/github', { headers: { host: site } })
    assert.equal(start.status, 302)
    const target = new URL(start.headers.get('location')!)
    assert.equal(target.origin + target.pathname, github.base + '/login/oauth/authorize')
    const code = randomID()
    github.codes.set(code, { user, challenge: target.searchParams.get('code_challenge')! })
    const q = new URLSearchParams({ state: tamper.state ?? target.searchParams.get('state')!, code })
    const verifier = tamper.cookie ?? cookies(start)
    const back = await app.request('/auth/github/callback?' + q, {
      headers: { host: site, cookie: verifier },
    })
    const reason = new URL(back.headers.get('location')!, 'http://' + site).searchParams.get('github')
    if (reason !== 'ok') return { reason, replay: () => Promise.resolve(reason) }
    const claim = await app.request('/api/github/session', {
      method: 'POST',
      headers: { host: site, cookie: cookies(back), 'content-type': 'application/json' },
    })
    const replay = async () => {
      const again = await app.request('/auth/github/callback?' + q, {
        headers: { host: site, cookie: verifier },
      })
      return new URL(again.headers.get('location')!, 'http://' + site).searchParams.get('github')
    }
    return { reason, token: ((await claim.json()) as { token: string }).token, replay }
  }
  return {
    site,
    db,
    gh,
    app,
    github,
    signIn,
    tick(ms: number) {
      now += ms
    },
  }
}

const alice = { id: 101, login: 'Alice' }
const bob = { id: 102, login: '0xBob' }
const carol = { id: 103, login: 'carol' }
const dave = { id: 104, login: 'dave' }
const erin = { id: 105, login: 'erin' }

test('GitHub login gives one team one role and keeps the local name after a rename', async (t) => {
  const { db, gh, github, signIn } = await fixture(t)
  github.teams['tem-editors'].push(alice)
  github.teams['tem-reviewers'].push(bob)
  const a = await signIn(alice)
  const b = await signIn(bob)
  assert.equal(a.reason, 'ok')
  assert.deepEqual(db.session(a.token!), { name: 'alice', role: 'editor', active: true })
  // Logins starting with a digit do not fit the local rule.
  assert.deepEqual(db.session(b.token!), { name: 'gh-102', role: 'reviewer', active: true })
  github.teams['tem-editors'][0] = { id: 101, login: 'alice-renamed' }
  await syncRoster(db, gh)
  const dashboard = overview(db, db.session(db.login('keeper', 'local-test-only')))
  assert.equal(dashboard.passkey, true)
  assert.equal(overview(db, db.session(a.token!)).passkey, false)
  const people = dashboard.people
  assert.deepEqual(
    people.find((p) => p.name === 'alice'),
    {
      name: 'alice',
      role: 'editor',
      active: true,
      accountVersion: 1,
      usable: true,
      github: 'alice-renamed',
      githubState: 'member',
      held: false,
    },
  )
  assert.equal((await signIn({ id: 101, login: 'alice-renamed' })).reason, 'ok')
  assert.equal(db.staff().length, 3)
  assert.ok(db.one("SELECT 1 FROM audit WHERE actor='github' AND id='alice' AND action='account'"))
})

test('GitHub login refuses non-members, several teams, a foreign state and replays', async (t) => {
  const { db, app, github, signIn } = await fixture(t)
  github.teams['tem-editors'].push(alice, dave)
  github.teams['tem-reviewers'].push(dave)
  assert.equal((await signIn(carol)).reason, 'none')
  assert.equal((await signIn(dave)).reason, 'conflict')
  assert.equal((await signIn(alice, { state: randomID() })).reason, 'failed')
  assert.equal((await signIn(alice, { cookie: 'tem_gh_verifier=' + randomID() })).reason, 'failed')
  assert.equal((await signIn(alice, { cookie: '' })).reason, 'failed')
  const ok = await signIn(alice)
  assert.equal(ok.reason, 'ok')
  assert.equal(await ok.replay(), 'failed')
  const denied = await app.request('/auth/github/callback?error=access_denied', { headers: { host } })
  assert.equal(denied.headers.get('location'), '/?github=denied')
  const claim = await app.request('/api/github/session', {
    method: 'POST',
    headers: { host, 'content-type': 'application/json', cookie: 'tem_gh_session=' + randomID() },
  })
  assert.equal(claim.status, 401)
  assert.deepEqual(
    db.staff().map((s) => s.name),
    ['alice', 'keeper'],
  )
})

test('team changes revoke sessions and assignments at the next sync', async (t) => {
  const { db, gh, github, signIn } = await fixture(t)
  github.teams['tem-editors'].push(alice, erin)
  github.teams['tem-reviewers'].push(carol)
  const tokens = {
    alice: (await signIn(alice)).token!,
    carol: (await signIn(carol)).token!,
    erin: (await signIn(erin)).token!,
    keeper: db.login('keeper', 'local-test-only'),
  }
  // Local accounts from before GitHub teams were enabled. They cannot sign
  // in, so they must not take papers or count as reviewers either.
  db.localRoles = ['admin', 'editor', 'reviewer']
  db.manage('aaa-legacy', 'editor', 'local-test-only')
  db.manage('aaa-oldrev', 'reviewer', 'local-test-only')
  db.localRoles = ['admin']
  // One anonymous submission, assigned to the first usable editor.
  const author = keypair(),
    id = randomID()
  const credit = await redeem(db.invite(), publicIssuer(db), (request) => issue(db, request))
  const action = (action: string, data: Record<string, unknown> = {}) => ({
    id,
    action,
    data,
    version: db.getPaper(id)?.row.version ?? 0,
    op: randomID(),
  })
  const draft = {
    ...blank(),
    title: '測試稿',
    markdown: '# Test\n\nA statement.',
    ai: '未使用',
    reward: '放棄',
  }
  const req = action('submit', { draft: draft as Draft, invite: credit })
  const { nonce, expires } = db.challenge('author')
  writerAction(db, {
    request: req,
    nonce,
    ...signed(authorization(author.key, nonce, expires, req), author.privateKey),
  })
  const row = () => db.getPaper(id)!.row
  assert.equal(row().editor, 'alice')
  staffAction(db, tokens.alice, action('assign', { reviewers: ['carol'] }))
  staffAction(db, tokens.carol, action('vote'))
  assert.deepEqual(row().votes, ['carol'])

  // Removed from the reviewer team: account, session, assignment and vote end.
  github.teams['tem-reviewers'] = []
  await syncRoster(db, gh)
  assert.throws(() => db.session(tokens.carol), /請重新登入/)
  assert.deepEqual([row().reviewers, row().votes], [[], []])
  assert.equal(db.staff().find((s) => s.name === 'carol')?.githubState, 'removed')

  // Moved from editors to reviewers: the role changes, sessions end, and the
  // paper waits for an administrator even though she still has access as a
  // reviewer elsewhere.
  github.teams['tem-editors'] = [erin]
  github.teams['tem-reviewers'] = [alice]
  await syncRoster(db, gh)
  assert.throws(() => db.session(tokens.alice), /請重新登入/)
  assert.equal(db.user('alice')?.role, 'reviewer')
  assert.deepEqual(githubStatus(db).orphaned, [id])
  assert.throws(() => staffAction(db, tokens.keeper, action('transfer', { to: 'aaa-legacy' })))
  assert.deepEqual(githubStatus(db).orphaned, [id])
  const people = overview(db, db.session(tokens.keeper)).people
  assert.deepEqual(
    people.filter((p) => p.usable && p.role === 'editor').map((p) => p.name),
    ['erin'],
  )
  const reviewer = (await signIn(alice)).token!
  assert.equal(db.session(reviewer).role, 'reviewer')
  assert.throws(() => staffAction(db, reviewer, action('assign', { reviewers: ['alice'] })), /找不到稿件/)
  staffAction(db, tokens.keeper, action('transfer', { to: 'erin' }))
  assert.deepEqual(githubStatus(db).orphaned, [])
  assert.throws(
    () => staffAction(db, tokens.erin, action('assign', { reviewers: ['aaa-oldrev'] })),
    /獨立審稿人/,
  )
  staffAction(db, tokens.erin, action('assign', { reviewers: ['alice'] }))

  // Added back: the account works again but earlier assignments are not restored.
  github.teams['tem-reviewers'].push(carol)
  await syncRoster(db, gh)
  assert.equal(db.user('carol')?.role, 'reviewer')
  assert.deepEqual(row().reviewers, ['alice'])
  assert.equal((await signIn(carol)).reason, 'ok')
})

test('a failed sync changes nothing, then expires GitHub sessions but not local administrators', async (t) => {
  const { db, gh, github, signIn, tick } = await fixture(t)
  github.teams['tem-editors'].push(alice)
  const token = (await signIn(alice)).token!
  github.state.down = true
  await syncRoster(db, gh)
  assert.match(githubStatus(db).error!.message, /GitHub 404/)
  assert.equal(db.staff().find((s) => s.name === 'alice')?.active, true)
  assert.equal(db.session(token).name, 'alice')
  tick(16 * minutes)
  assert.throws(() => db.session(token), /暫時無法確認 GitHub 團隊/)
  assert.equal(db.session(db.login('keeper', 'local-test-only')).role, 'admin')
  assert.equal((await signIn(alice)).reason, 'failed')
  github.state.down = false
  await syncRoster(db, gh)
  assert.equal(githubStatus(db).error, null)
  assert.equal(db.session(token).name, 'alice')
})

test('local accounts are limited to administrators while GitHub teams are enabled', async (t) => {
  const { db, gh, github, signIn } = await fixture(t)
  // An editor account from before GitHub teams were enabled.
  db.localRoles = ['admin', 'editor', 'reviewer']
  db.manage('legacy', 'editor', 'local-test-only')
  const legacy = db.login('legacy', 'local-test-only')
  db.localRoles = ['admin']
  assert.throws(() => db.login('legacy', 'local-test-only'), /無效的工作人員憑證/)
  assert.throws(() => db.session(legacy), /請改用 GitHub 登入/)
  assert.throws(() => db.manage('newbie', 'reviewer', 'local-test-only'), /本機帳號僅限管理員/)
  const keeper = db.login('keeper', 'local-test-only')
  const admin = (data: Record<string, unknown>) =>
    staffAction(db, keeper, { id: randomID(), action: 'staff', data, version: 0, op: randomID() })
  assert.throws(
    () => admin({ name: 'newbie', role: 'editor', active: true, password: 'local-test-only' }),
    /本機帳號僅限管理員/,
  )
  admin({ name: 'steward', role: 'admin', active: true, password: 'local-test-only' })

  github.teams['tem-editors'].push(alice)
  const token = (await signIn(alice)).token!
  const version = () => db.staff().find((s) => s.name === 'alice')!.accountVersion
  assert.throws(() => db.manage('alice', 'admin', 'local-test-only'), /GitHub 帳號不使用本機密碼/)
  assert.throws(() => db.login('alice', 'local-test-only'), /無效的工作人員憑證/)
  await assert.rejects(
    passkey(db, token, 'http://' + host, { action: 'enroll', name: 'alice' }),
    /請確認帳號與通行密鑰/,
  )
  assert.throws(
    () => admin({ name: 'alice', role: 'admin', active: true, accountVersion: version() }),
    /角色由 GitHub 團隊決定/,
  )
  // A local suspension survives membership syncs and blocks new logins.
  admin({ name: 'alice', role: 'editor', active: false, accountVersion: version() })
  assert.throws(() => db.session(token), /請重新登入/)
  await syncRoster(db, gh)
  assert.equal(db.user('alice'), undefined)
  assert.equal((await signIn(alice)).reason, 'held')
  admin({ name: 'alice', role: 'editor', active: true, accountVersion: version() })
  assert.equal((await signIn(alice)).reason, 'ok')
  // Lifting a suspension cannot restore someone who left the teams.
  admin({ name: 'alice', role: 'editor', active: false, accountVersion: version() })
  github.teams['tem-editors'] = []
  await syncRoster(db, gh)
  assert.throws(
    () => admin({ name: 'alice', role: 'editor', active: true, accountVersion: version() }),
    /不在單一 GitHub 團隊/,
  )
})

test('behind a TLS proxy the callback uses the public origin and cookies are Secure', async (t) => {
  const { db, app, site, github, signIn } = await fixture(t, 'https://desk.example.org')
  github.teams['tem-editors'].push(alice)
  const start = await app.request('/auth/github', { headers: { host: site } })
  const target = new URL(start.headers.get('location')!)
  assert.equal(target.searchParams.get('redirect_uri'), 'https://desk.example.org/auth/github/callback')
  assert.match(start.headers.getSetCookie()[0], /; Secure/)
  const ok = await signIn(alice)
  assert.equal(ok.reason, 'ok')
  assert.equal(db.session(ok.token!).name, 'alice')
})

test('a GitHub membership or suspension change during a backup invalidates it', async (t) => {
  const { db, github, signIn } = await fixture(t)
  buildSite(db)
  github.teams['tem-editors'].push(alice)
  await signIn(alice)
  const operator = new Store(db.dir, db.clock)
  t.after(() => operator.close())
  const pass = 'test only recovery secret'
  const path = join(db.dir, '..', 'snapshot.tem')
  const all = db.all.bind(db)
  // Columns that only GitHub accounts use, changed from another process after
  // the SQLite copy and before the final checkpoint.
  for (const change of ["github_state='removed'", 'held=1']) {
    db.all = (sql, ...args) => {
      if (
        sql.includes('FROM staff ORDER BY name') &&
        readdirSync(db.dir).some((n) => n.startsWith('backup-') && existsSync(join(db.dir, n, 'history')))
      ) {
        db.all = all
        operator.run('UPDATE staff SET ' + change + " WHERE name='alice'")
      }
      return all(sql, ...args)
    }
    await assert.rejects(snapshot(db, path, pass), /資料異動/)
    assert.ok(!existsSync(path))
  }
  await snapshot(db, path, pass)
  const target = join(db.dir, '..', 'restored')
  recover(target, path, path + '.checkpoint', pass)
  const restored = new Store(target)
  t.after(() => restored.close())
  assert.deepEqual(
    restored.staff().find((s) => s.name === 'alice'),
    {
      name: 'alice',
      role: 'editor',
      active: true,
      accountVersion: 1,
      github: 'Alice',
      githubState: 'removed',
      held: true,
    },
  )
})

test('GitHub sign-in is rate limited per client, not for everyone', async (t) => {
  const { app, site } = await fixture(t)
  const start = async (client: string) =>
    (await app.request('/auth/github', { headers: { host: site, 'x-test-client': client } })).status
  for (let i = 0; i < 30; i++) assert.equal(await start('attacker'), 302)
  assert.equal(await start('attacker'), 429)
  assert.equal(await start('editor'), 302)
})
