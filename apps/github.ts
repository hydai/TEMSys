import type { Context, Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import { Store, secret } from '../packages/store.ts'
import { sha } from '../packages/proofs.ts'
import { GitHub, admit, claim, handoff, type Refusal } from '../packages/github.ts'

const verifierCookie = 'tem_gh_verifier'
const sessionCookie = 'tem_gh_session'
// GitHub may ask the user to sign in or confirm two-factor first.
const authorizeMs = 600_000

// Staff sign in with GitHub. The browser goes to GitHub and back, then the
// page claims its session with a same-origin POST so the token stays out of
// URLs and history. Cookies are scoped to the paths that read them.
// `origin` maps the request host to the origin the browser sees, which is
// the public HTTPS origin behind a TLS proxy.
export function githubRoutes(
  app: Hono,
  db: Store,
  gh: GitHub | undefined,
  origin: (host: string | undefined) => string = (host) => 'http://' + host,
  // Rate limits apply per client, so one client cannot block everyone.
  client: (c: Context) => string = () => 'local',
) {
  app.get('/api/github', (c) => c.json({ enabled: !!gh }))
  if (!gh) return
  // Cookies over HTTPS must never be sent back over plain HTTP.
  const secure = (host: string | undefined) => origin(host).startsWith('https:')
  const back = (reason: 'ok' | Refusal | 'denied') => '/?github=' + reason
  app.get('/auth/github', (c) => {
    db.limit('github:' + sha(client(c)), 30, 60)
    const verifier = secret()
    const { nonce } = db.challenge('github-state/' + sha(verifier), undefined, authorizeMs)
    setCookie(c, verifierCookie, verifier, {
      path: '/auth/github',
      httpOnly: true,
      secure: secure(c.req.header('host')),
      sameSite: 'Lax',
      maxAge: authorizeMs / 1000,
    })
    return c.redirect(gh.authorizeURL(origin(c.req.header('host')), nonce, verifier), 302)
  })
  app.get('/auth/github/callback', async (c) => {
    db.limit('github:' + sha(client(c)), 30, 60)
    const verifier = getCookie(c, verifierCookie) ?? ''
    deleteCookie(c, verifierCookie, { path: '/auth/github' })
    const { state, code, error } = c.req.query()
    if (error) return c.redirect(back('denied'), 302)
    let result: ReturnType<typeof admit>
    try {
      // The state is bound to this browser through the verifier cookie, and
      // the same verifier is the PKCE secret for the code exchange.
      db.consume(state ?? '', 'github-state/' + sha(verifier))
      const user = await gh.identify(origin(c.req.header('host')), code ?? '', verifier)
      result = admit(db, await gh.roster(), user)
    } catch (e) {
      if (e instanceof Error && 'errcode' in e) throw e
      return c.redirect(back('failed'), 302)
    }
    if ('refused' in result) return c.redirect(back(result.refused), 302)
    setCookie(c, sessionCookie, handoff(db, result.name), {
      path: '/api/github',
      httpOnly: true,
      secure: secure(c.req.header('host')),
      sameSite: 'Lax',
      maxAge: 90,
    })
    return c.redirect(back('ok'), 302)
  })
  app.post('/api/github/session', (c) => {
    const value = getCookie(c, sessionCookie) ?? ''
    deleteCookie(c, sessionCookie, { path: '/api/github' })
    return c.json({ token: claim(db, value) })
  })
}
