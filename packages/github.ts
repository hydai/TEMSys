import { createHash, createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { Store, ensure, reservedNames, secret, staffName } from './store.ts'
import { changeAccount } from './editorial.ts'
import { roles, type Role } from './shared.ts'

// Staff roles from GitHub organization teams (D11). A GitHub App reads team
// membership with its installation token. The user's own OAuth token only
// proves who signed in and is discarded at once.
export type GitHubConfig = {
  org: string
  clientId: string
  clientSecret: string
  privateKey: string
  teams: Record<Role, string>
  syncMs: number
  api: string
  web: string
}
export type Roster = Map<number, { login: string; roles: Role[] }>
export type Refusal = 'none' | 'conflict' | 'held' | 'failed'

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/)
const defaultTeams = 'admin:tem-admins,editor:tem-editors,reviewer:tem-reviewers'

// GitHub teams are enabled by TEM_GITHUB_ORG. Every other value is then
// required, so a partial configuration stops startup instead of silently
// falling back to local accounts.
export function githubConfig(env: NodeJS.ProcessEnv = process.env): GitHubConfig | undefined {
  if (!env.TEM_GITHUB_ORG) return undefined
  const need = (k: string) => {
    const v = env[k]
    ensure(v, '缺少 GitHub 設定 ' + k, 500)
    return v
  }
  const teams = Object.fromEntries(
    (env.TEM_GITHUB_TEAMS ?? defaultTeams).split(',').map((pair) => {
      const [role, team] = pair.split(':').map((v) => v.trim())
      ensure(roles.includes(role as Role) && slug.safeParse(team).success, 'TEM_GITHUB_TEAMS 格式不符', 500)
      return [role, team]
    }),
  ) as Record<Role, string>
  ensure(
    roles.every((r) => teams[r]) && new Set(Object.values(teams)).size === roles.length,
    'TEM_GITHUB_TEAMS 須為每個角色指定不同團隊',
    500,
  )
  const seconds = Number(env.TEM_GITHUB_SYNC_SECONDS ?? 300)
  ensure(
    Number.isInteger(seconds) && seconds >= 30 && seconds <= 3600,
    'TEM_GITHUB_SYNC_SECONDS 須介於 30 至 3600',
    500,
  )
  const org = need('TEM_GITHUB_ORG')
  ensure(/^[A-Za-z0-9-]{1,39}$/.test(org), 'TEM_GITHUB_ORG 格式不符', 500)
  return {
    org,
    clientId: need('TEM_GITHUB_CLIENT_ID'),
    clientSecret: readFileSync(need('TEM_GITHUB_CLIENT_SECRET_FILE'), 'utf8').trim(),
    privateKey: readFileSync(need('TEM_GITHUB_PRIVATE_KEY_FILE'), 'utf8'),
    teams,
    syncMs: seconds * 1000,
    api: (env.TEM_GITHUB_API ?? 'https://api.github.com').replace(/\/$/, ''),
    web: (env.TEM_GITHUB_WEB ?? 'https://github.com').replace(/\/$/, ''),
  }
}

const b64 = (v: Buffer | string) => Buffer.from(v).toString('base64url')
export const pkce = (verifier: string) => b64(createHash('sha256').update(verifier).digest())
const member = z.object({ id: z.int().positive(), login: z.string().min(1).max(39) })

export class GitHub {
  config: GitHubConfig
  clock: () => number
  private installation?: { token: string; expires: number }
  constructor(config: GitHubConfig, clock = Date.now) {
    this.config = config
    this.clock = clock
  }
  private async call(url: string, token: string, init: RequestInit = {}) {
    const r = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'temsys',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...init.headers,
      },
    })
    // Never treat a missing team or a failed call as an empty team. That
    // would disable every GitHub account at once.
    if (!r.ok) throw Error('GitHub ' + r.status + ' ' + new URL(url).pathname)
    return (await r.json()) as unknown
  }
  private jwt() {
    const now = Math.floor(this.clock() / 1000)
    const body =
      b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) +
      '.' +
      b64(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.config.clientId }))
    return body + '.' + b64(createSign('RSA-SHA256').update(body).sign(this.config.privateKey))
  }
  private async appToken() {
    if (this.installation && this.installation.expires > this.clock() + 300_000)
      return this.installation.token
    const { api, org } = this.config
    const jwt = this.jwt()
    const { id } = z
      .object({ id: z.int() })
      .parse(await this.call(api + '/orgs/' + org + '/installation', jwt))
    const t = z
      .object({ token: z.string().min(1), expires_at: z.string() })
      .parse(await this.call(api + '/app/installations/' + id + '/access_tokens', jwt, { method: 'POST' }))
    this.installation = { token: t.token, expires: Date.parse(t.expires_at) }
    return t.token
  }
  // Current members of the three role teams, including child teams.
  async roster(): Promise<Roster> {
    const token = await this.appToken()
    const { api, org, teams } = this.config
    const result: Roster = new Map()
    for (const role of roles) {
      for (let page = 1; ; page++) {
        ensure(page <= 50, 'GitHub 團隊人數超過上限', 500)
        const list = z
          .array(member)
          .parse(
            await this.call(
              api + '/orgs/' + org + '/teams/' + teams[role] + '/members?per_page=100&page=' + page,
              token,
            ),
          )
        for (const m of list) {
          const entry = result.get(m.id) ?? { login: m.login, roles: [] }
          if (!entry.roles.includes(role)) entry.roles.push(role)
          result.set(m.id, entry)
        }
        if (list.length < 100) break
      }
    }
    return result
  }
  authorizeURL(origin: string, state: string, verifier: string) {
    const q = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: origin + '/auth/github/callback',
      state,
      code_challenge: pkce(verifier),
      code_challenge_method: 'S256',
      allow_signup: 'false',
    })
    return this.config.web + '/login/oauth/authorize?' + q
  }
  // Exchange the code, read who signed in, and drop the user token.
  async identify(origin: string, code: string, verifier: string) {
    const { web, api, clientId, clientSecret } = this.config
    const exchange = z.object({ access_token: z.string().min(1) }).safeParse(
      await this.call(web + '/login/oauth/access_token', '', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          code,
          redirect_uri: origin + '/auth/github/callback',
          code_verifier: verifier,
        }),
      }),
    )
    ensure(exchange.success, 'GitHub 授權失敗', 401)
    return member.parse(await this.call(api + '/user', exchange.data.access_token))
  }
}

type Account = {
  name: string
  role: Role
  active: number
  held: number
  github_id: number
  github_login: string
  github_state: string
}
// Bring every GitHub account in line with the roster. The caller holds the
// write transaction. Accounts not yet signed in are created at first login.
export function applyRoster(db: Store, roster: Roster) {
  for (const a of db.all<Account>('SELECT * FROM staff WHERE github_id IS NOT NULL')) {
    const entry = roster.get(a.github_id)
    const state = !entry ? 'removed' : entry.roles.length > 1 ? 'conflict' : 'member'
    const role = state === 'member' ? entry!.roles[0] : a.role
    const active = state === 'member' && !a.held
    db.run(
      'UPDATE staff SET github_state=?,github_login=? WHERE name=?',
      state,
      entry?.login ?? a.github_login,
      a.name,
    )
    if (role !== a.role || active !== !!a.active) changeAccount(db, 'github', a.name, role, active, true)
  }
  db.set('github-synced', String(db.clock()))
  db.set('github-error', '')
}
export async function syncRoster(db: Store, gh: GitHub) {
  try {
    const roster = await gh.roster()
    db.tx(() => applyRoster(db, roster))
  } catch (error) {
    if (error instanceof Error && 'errcode' in error) throw error
    db.set('github-error', JSON.stringify({ at: db.clock(), message: String((error as Error).message) }))
  }
}
// The local name stays fixed after the first login, even if the GitHub
// login is renamed. Logins that do not fit the local rule use the user ID.
function localName(db: Store, id: number, login: string) {
  const lower = login.toLowerCase()
  if (staffName.test(lower) && !reservedNames.includes(lower) && !/^gh-[0-9]+$/.test(lower))
    if (!db.one('SELECT 1 FROM staff WHERE name=?', lower)) return lower
  const name = 'gh-' + id
  ensure(!db.one('SELECT 1 FROM staff WHERE name=?', name), '帳號名稱衝突', 409)
  return name
}
// A signed-in GitHub user becomes an active account only while in exactly
// one role team. Login also applies the fresh roster to everyone.
export function admit(
  db: Store,
  roster: Roster,
  user: { id: number; login: string },
): { name: string } | { refused: Refusal } {
  return db.tx(() => {
    applyRoster(db, roster)
    const entry = roster.get(user.id)
    if (!entry) return { refused: 'none' }
    if (entry.roles.length > 1) return { refused: 'conflict' }
    const known = db.one<Account>('SELECT * FROM staff WHERE github_id=?', user.id)
    if (known) return known.held ? { refused: 'held' } : { name: known.name }
    const name = localName(db, user.id, user.login)
    db.run(
      `INSERT INTO staff(name,role,active,github_id,github_login,github_state,held) VALUES(?,?,1,?,?,'member',0)`,
      name,
      entry.roles[0],
      user.id,
      user.login,
    )
    db.record('github', name, 'account', entry.roles[0])
    return { name }
  })
}
// One-time hand-off from the OAuth callback to the editorial page, so the
// session token never appears in a URL.
export function handoff(db: Store, name: string) {
  const value = secret()
  db.challenge('github-session/' + name, value)
  return value
}
export function claim(db: Store, value: string) {
  db.run('DELETE FROM challenges WHERE expires<=?', db.clock())
  const c = db.one<{ purpose: string }>(
    "DELETE FROM challenges WHERE nonce=? AND purpose LIKE 'github-session/%' RETURNING purpose",
    value,
  )
  ensure(c, '登入已逾時，請重新以 GitHub 登入', 401)
  return db.token(c.purpose.slice('github-session/'.length))
}
export function githubStatus(db: Store) {
  const error = db.get('github-error')
  return {
    synced: Number(db.get('github-synced') ?? 0),
    error: error ? (JSON.parse(error) as { at: number; message: string }) : null,
    // Papers whose editor lost access. An administrator must transfer them.
    orphaned: db
      .papers()
      .filter(
        (r) =>
          !['Rejected', 'Withdrawn', 'Retracted'].includes(r.status) && db.user(r.editor)?.role !== 'editor',
      )
      .map((r) => r.id),
  }
}
