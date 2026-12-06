/**
 * `/signin`: sign in with a code sent to an email address (#4840).
 *
 * For an app inside a native shell (a WKWebView or an Android WebView), where
 * Google's popup or redirect cannot happen but `signInWithCustomToken` can:
 *
 *   POST /signin { action: "send", email }          → { sent: true, expiresInSeconds: 600 }
 *   POST /signin { action: "verify", email, code }  → { customToken }
 *
 * The client signs in with `signInWithCustomToken(auth, customToken)`. The
 * session that gives it is an ordinary one: its ID token carries the email,
 * verified, so role resolution treats it like any other signed-in principal.
 *
 * - **The code:** six digits, good once, for ten minutes, with five tries. At
 *   most five codes an hour go to one address. Only a salted hash is stored,
 *   at `system:signin/<hash of the address>`, so the address itself isn't kept
 *   for someone who never signed in.
 * - **No oracle:** `send` answers the same whether or not the address has an
 *   account.
 * - **The account:** created verified when there is none. An unverified one
 *   with the address is taken over by its proven holder (identity port
 *   `signInByEmail`).
 * - **Off unless set up:** with no email sender (email.ts), or an identity
 *   provider that can't mint tokens, it answers 404 and says why.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto'
import type { Handler } from './http'
import { dataStore, type DataStore } from './datastore'
import { emailSender, type EmailSender } from './email'
import { identity, type IdentityProvider } from './identity'
import { optionsResponse } from './utilities'
import { fail, noStore } from './errors'
import { log } from './log'

export const SIGNIN_COLLECTION = 'system:signin'
export const CODE_TTL_MS = 10 * 60_000
export const MAX_ATTEMPTS = 5
export const MAX_SENDS_PER_HOUR = 5

const hash = (value: string) => createHash('sha256').update(value).digest('base64url')

/** The address as it is compared: trimmed and lower-cased; null if it isn't one. */
export function normaliseEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const email = raw.trim().toLowerCase()
  return email.length <= 254 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email) ? email : null
}

const recordPath = (email: string) => `${SIGNIN_COLLECTION}/${hash(`signin:${email}`)}`

interface SigninRecord {
  codeHash: string | null
  salt: string
  expiresAt: string
  attempts: number
  sends: string[]
}

export interface CodeDeps {
  store: Pick<DataStore, 'transaction'>
  now?: () => number
  /** Six digits; tests choose them. */
  newCode?: () => string
}

const sixDigits = () => String(randomInt(0, 1_000_000)).padStart(6, '0')

/**
 * Make a code for `email` and record its hash. Returns the code to send, or
 * null when the address has had its five codes this hour.
 */
export async function issueCode(email: string, deps: CodeDeps): Promise<string | null> {
  const now = (deps.now ?? Date.now)()
  const code = (deps.newCode ?? sixDigits)()
  const salt = randomBytes(16).toString('base64url')
  const path = recordPath(email)
  return deps.store.transaction(async (tx) => {
    const doc = await tx.get(path)
    const earlier = doc.exists ? (doc.data as unknown as SigninRecord).sends ?? [] : []
    const recent = earlier.filter((at) => now - Date.parse(at) < 3_600_000)
    if (recent.length >= MAX_SENDS_PER_HOUR) return null
    const record: SigninRecord = {
      codeHash: hash(`${salt}:${code}`),
      salt,
      expiresAt: new Date(now + CODE_TTL_MS).toJSON(),
      attempts: 0,
      sends: [...recent, new Date(now).toJSON()],
    }
    tx.set(path, record as unknown as Record<string, unknown>)
    return code
  })
}

export type CodeCheck = 'ok' | 'wrong' | 'expired' | 'exhausted'

/** Check a code against the latest one sent to `email`. A right one is used up. */
export async function checkCode(email: string, code: string, deps: CodeDeps): Promise<CodeCheck> {
  const now = (deps.now ?? Date.now)()
  const path = recordPath(email)
  return deps.store.transaction(async (tx) => {
    const doc = await tx.get(path)
    const record = doc.exists ? (doc.data as unknown as SigninRecord) : null
    if (!record?.codeHash || !(now < Date.parse(record.expiresAt))) return 'expired'
    if (record.attempts >= MAX_ATTEMPTS) return 'exhausted'
    const offered = Buffer.from(hash(`${record.salt}:${code}`))
    const held = Buffer.from(record.codeHash)
    const right = offered.length === held.length && timingSafeEqual(offered, held)
    const attempts = record.attempts + 1
    tx.set(path, { attempts, ...(right ? { codeHash: null } : {}) }, { merge: true })
    if (right) return 'ok'
    return attempts >= MAX_ATTEMPTS ? 'exhausted' : 'wrong'
  })
}

export interface SigninDeps extends CodeDeps {
  sender: () => EmailSender | null
  identity: () => IdentityProvider
  /** What the email calls the app (SIGNIN_APP_NAME), if anything. */
  appName?: string
}

export function signinHandler(deps: SigninDeps): Handler {
  return async (req, res) => {
    noStore(res)
    if (optionsResponse(req, res, ['OPTIONS', 'POST'])) return
    const sender = deps.sender()
    const provider = deps.identity()
    if (!sender || !provider.signInByEmail) {
      fail(res, 404, 'not-found', `email sign-in is not set up on this host (${!sender ? 'no EMAIL_SENDER' : 'its identity provider cannot mint tokens'})`)
      return
    }
    const { action, email: rawEmail, code } = (req.body ?? {}) as Record<string, unknown>
    const email = normaliseEmail(rawEmail)
    if (!email) {
      fail(res, 400, 'bad-request', 'email: an email address')
      return
    }

    if (action === 'send') {
      const issued = await issueCode(email, deps)
      if (!issued) {
        res.set('Retry-After', '3600')
        fail(res, 429, 'rate-limited', `at most ${MAX_SENDS_PER_HOUR} codes an hour go to one address`)
        return
      }
      const app = deps.appName ? `${deps.appName}: ` : ''
      try {
        await sender.send({
          to: email,
          subject: `${app}your sign-in code`,
          text:
            `Your sign-in code is ${issued}.\n\n` +
            `It works once, for ${CODE_TTL_MS / 60_000} minutes. If you didn't ask for it, ignore this email: ` +
            'nobody can sign in without the code.',
        })
      } catch (e) {
        log.error(`signin: the ${sender.name} sender failed (${e instanceof Error ? e.name : typeof e})`)
        fail(res, 502, 'internal', 'the code could not be sent; try again later')
        return
      }
      res.status(200).json({ sent: true, expiresInSeconds: CODE_TTL_MS / 1000 })
      return
    }

    if (action === 'verify') {
      if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) {
        fail(res, 400, 'bad-request', 'code: the six digits from the email')
        return
      }
      const checked = await checkCode(email, code.trim(), deps)
      if (checked === 'wrong') {
        fail(res, 400, 'refused', 'that code is not right')
        return
      }
      if (checked !== 'ok') {
        fail(
          res,
          checked === 'exhausted' ? 429 : 400,
          checked === 'exhausted' ? 'rate-limited' : 'refused',
          checked === 'exhausted' ? 'too many wrong codes: ask for a new one' : 'that code has expired or was used: ask for a new one'
        )
        return
      }
      try {
        const { customToken } = await provider.signInByEmail(email)
        res.status(200).json({ customToken })
      } catch (e) {
        if ((e as { code?: string }).code === 'auth/user-disabled') {
          fail(res, 403, 'forbidden', 'this account is disabled')
          return
        }
        log.error(`signin: could not sign in a verified address (${e instanceof Error ? e.name : typeof e})`)
        fail(res, 500, 'internal', 'sign-in failed after the code was accepted; ask for a new code')
      }
      return
    }

    fail(res, 400, 'bad-request', 'action: "send" or "verify"')
  }
}

export const handleSignin: Handler = signinHandler({
  store: dataStore,
  sender: emailSender,
  identity,
  appName: process.env.SIGNIN_APP_NAME?.trim() || undefined,
})
