/**
 * `/__dev/login`: sign the browser in as anyone, on a LOCAL host only.
 *
 * Lists the host's role documents: one that names a person signs in as that
 * person's first sign-in, and an open invitation as somebody new with its
 * address (who then accepts it). Choosing one (or typing a uid and email)
 * stores a dev identity token (identity.ts) in the site's localStorage under
 * `dev-identity-token`, which the client (src/firebase.ts) sends in place of a
 * Firebase ID token in TEST_MODE. `?signout` clears it.
 *
 * A backdoor by design, so it exists only where dev identities do: serve.ts
 * mounts it only alongside them, and refuses them off loopback.
 */
import type { Express, Request, Response } from 'express'
import { dataStore } from '../../datastore'
import { devSignIn, devToken } from './identity'
import { PERSON_COLLECTION } from '../../persons'
import { SIGN_IN_LEVELS, type SignInLevel } from '../../auth/sign-in-level'

export const DEV_LOGIN_PATH = '/__dev/login'
export const DEV_TOKEN_KEY = 'dev-identity-token'

const escape = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const tokenFor = (uid: string, email?: string, name?: string, level: SignInLevel = 'provider') =>
  devToken({ sub: uid, ...devSignIn(level), ...(email ? { email, email_verified: true } : {}), ...(name ? { name } : {}) })

const levelOptions = SIGN_IN_LEVELS.map((l) => `<option${l === 'provider' ? ' selected' : ''}>${l}</option>`).join('')

/** `?level=`, one of D34's levels (#5030); `provider` when absent or unknown. */
const levelFrom = (value: unknown): SignInLevel =>
  (SIGN_IN_LEVELS as readonly string[]).includes(String(value)) ? (value as SignInLevel) : 'provider'

/** Store `token` (or clear it), then go to the site. */
const apply = (token: string | null) => `<script>
  ${token ? `localStorage.setItem(${JSON.stringify(DEV_TOKEN_KEY)}, ${JSON.stringify(token)})` : `localStorage.removeItem(${JSON.stringify(DEV_TOKEN_KEY)})`}
  location.href = '/'
</script>`

async function page(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store')
  res.set('X-Dev-Login', '1') // how the client tells this page from the site's catch-all
  res.set('Content-Type', 'text/html; charset=utf-8')
  if ('signout' in req.query) return void res.send(apply(null))
  const uid = typeof req.query.uid === 'string' ? req.query.uid.trim() : ''
  if (uid) {
    const email = typeof req.query.email === 'string' ? req.query.email.trim() : ''
    const name = typeof req.query.name === 'string' ? req.query.name.trim() : ''
    return void res.send(apply(tokenFor(uid, email, name, levelFrom(req.query.level))))
  }

  const roles = await dataStore.query('role', { orderBy: '~', limit: 200 })
  const signInOf = async (persons: unknown): Promise<string> => {
    const [first] = Array.isArray(persons) ? persons : []
    if (typeof first !== 'string') return ''
    const { signIns } = (await dataStore.get(`${PERSON_COLLECTION}/${first}`)).data as { signIns?: string[] }
    return signIns?.[0] ?? ''
  }
  const holders = await Promise.all(roles.map(({ data }) => signInOf(data.persons)))
  const rows = roles
    .map(({ data }, i) => {
      const email = ((data.contacts as Array<{ type?: string; value?: string }> | undefined) ?? []).find(
        (c) => c.type === 'email'
      )?.value
      const as = holders[i]
      const href = `${DEV_LOGIN_PATH}?${new URLSearchParams({
        uid: as || `email:${email ?? 'unknown'}`,
        ...(email ? { email } : {}),
        name: String(data.name ?? ''),
      })}`
      return `<tr><td><a data-as href="${escape(href)}">${escape(data.name ?? as)}</a></td>
        <td>${escape(((data.roles as string[] | undefined) ?? []).join(', '))}</td>
        <td>${escape(as || '(invited by email)')}</td><td>${escape(email ?? '')}</td></tr>`
    })
    .join('\n')
  res.send(`<!doctype html><meta charset="utf-8"><title>Dev sign-in</title>
<style>body{font:15px system-ui;margin:2rem;max-width:60rem}td,th{padding:.3rem .6rem;text-align:left}
input{font:inherit}</style>
<h1>Dev sign-in</h1>
<p>Local host only: anyone who reaches this page can sign in as anyone. Pick a role document to act as its user.</p>
<p><label>Sign in at <select id="level">${levelOptions}</select></label> (D34's levels; the links below use it)</p>
<script>document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-as]'); if (!a) return
  e.preventDefault(); const u = new URL(a.href); u.searchParams.set('level', document.getElementById('level').value); location.href = u
})</script>
<table><tr><th>Role</th><th>Roles</th><th>uid</th><th>email</th></tr>
${rows || '<tr><td colspan="4">No role documents on this host.</td></tr>'}
</table>
<h2>Someone else</h2>
<form method="get" action="${DEV_LOGIN_PATH}">
<label>uid <input name="uid" required></label>
<label>email <input name="email" type="email"></label>
<label>name <input name="name"></label>
<label>level <select name="level">${levelOptions}</select></label>
<button>Sign in</button></form>
<p><a href="${DEV_LOGIN_PATH}?signout">Sign out</a> · <a href="/">Site</a></p>`)
}

/** Mount the page on `app`. Only for a host with dev identities. */
export function mountDevLogin(app: Express): void {
  app.get(DEV_LOGIN_PATH, (req, res) => {
    page(req, res).catch((e) => res.status(500).send(escape(e)))
  })
}
