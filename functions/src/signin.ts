/**
 * `/signin`: sign in with a code sent to an email address (#4840).
 *
 * For an app inside a native shell (a WKWebView or an Android WebView), where
 * Google's popup or redirect cannot happen but `signInWithCustomToken` can:
 *
 *   POST /signin { action: "send", email }          → { sent: true, expiresInSeconds: 300 }
 *   POST /signin { action: "verify", email, code }  → { customToken }
 *
 * The client signs in with `signInWithCustomToken(auth, customToken)`. The
 * session that gives it is an ordinary one: its ID token carries the email,
 * verified, so role resolution treats it like any other signed-in principal.
 *
 * - **The code:** six digits, good once, for five minutes, with five tries. At
 *   most five codes an hour go to one address. Only a salted hash is stored,
 *   at `system:signin/<hash of the address>`, so the address itself isn't kept
 *   for someone who never signed in.
 * - **The link** (when the host sets SIGNIN_LINK_PAGE, the app's page that
 *   completes a sign-in): the email also carries
 *   `<SIGNIN_LINK_PAGE>#email=<address>&code=<code>`, which that page sends to
 *   `verify` like a typed code, under the same five tries. The same code, so a
 *   link and a typed code use each other up. In the FRAGMENT, which browsers
 *   send to no server and in no Referer: the code stays out of request logs,
 *   CDN caches and third-party scripts' referrers.
 * - **No oracle:** `send` answers the same whether or not the address has an
 *   account.
 * - **The account:** created verified when there is none. An unverified one
 *   with the address is taken over by its proven holder (identity port
 *   `signInByEmail`).
 * - **Off unless set up:** with no email sender (email.ts), or an identity
 *   provider that can't mint tokens, it answers 404 and says why.
 *
 * Linking an address (D34, #5035): the same two steps with `link: true`, signed
 * in. The code comes without a link, works for the account that asked and no
 * other, and `verify` answers `{ linked: true }`: the address is now another way
 * into the caller's person. The rest of managing one's sign-ins (`sign-ins`,
 * `unlink`, `authorise`, `withdraw`) is own-sign-ins.ts.
 *
 * Pairing (D33): a signed-in device signs in another by QR code (pairing.ts).
 *
 *   POST /signin { action: "pair" }                    → { key, code, redeem, link, expiresInSeconds: 180 }
 *   POST /signin { action: "inspect", key | code }     → { requester: { device, at }, expiresInSeconds }   (signed in)
 *   POST /signin { action: "approve", key | code }     → { approved: true }                                 (signed in)
 *   POST /signin { action: "redeem", key, redeem }     → 202 { pending: true } | 200 { customToken } | 410
 *                                                        (a NEW sign-in of the approver's person, level `paired`)
 *   POST /signin { action: "end-all" }                 → { ended: true }                                    (signed in)
 *
 * - `link` is `<SIGNIN_PAIR_PAGE>#k=<key>`, for the QR; pairing is off without
 *   SIGNIN_PAIR_PAGE. `redeem` stays in the requesting page.
 * - **Approving and ending sessions take a person's sign-in** (a Firebase ID
 *   token), never an agent's capability token: approving would turn a scoped
 *   token into a whole session on the account. Approving takes more than a
 *   paired sign-in, too: one can't add another way in (D34). Holding a role is
 *   no bar, since what it lets in carries none (#5063).
 * - `end-all` ends every session of every one of the person's sign-ins at once,
 *   the caller's included (each request checks revocation).
 *
 * Deleting an account (#4982, App Review 5.1.1(v)):
 *
 *   POST /signin { action: "delete-account", confirm: true, app? }  → { deleted: true }   (signed in)
 *
 * It removes what one app (one installed manifest) keeps for the caller's
 * person, and touches no other app's records, no role and no session (D34,
 * #5034). `app` names it, and may be left out on a host with one. A person who
 * holds nothing else here goes too, with every way they sign in: their
 * sessions end first, so no other device writes meanwhile. A person only,
 * never an agent's token. The answer is { deleted: true } whatever stayed: an
 * answer never says an account holds a role (D35, #5061); the log does. If it
 * fails partway, asking again finishes it.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto'
import type { Handler } from './http'
import { dataStore, type DataStore } from './datastore'
import { emailSender, type EmailSender } from './email'
import { identity, type IdentityProvider } from './identity'
import { getUserRoles, optionsResponse, overRateLimit } from './utilities'
import { signInOf, type UserRoles } from './collections/roles'
import { rolesOfSignIn } from './collections/principal'
import { atLeast } from './auth/sign-in-level'
import { appsWithHoldings, deleteFromApp, deleteHoldings, holdsIn } from './account-delete'
import { addPairedSignIn, forgetSignIn, isSpareSignIn, personOf, signInsOf } from './persons'
import { MINTED_AT, SESSIONS_ENDED_COLLECTION, recordSessionsEnded } from './sessions-ended'
import {
  PAIRING_TTL_MS,
  approvePairing,
  createPairing,
  deviceOf,
  forgetAccountPairings,
  forgetPairing,
  inspectPairing,
  keyOf,
  normaliseCode,
  redeemPairing,
  type By,
} from './pairing'
import { fail, noStore, oneAnswerIfUnsigned } from './errors'
import { OWN_SIGN_IN_ACTIONS, ownSignIns } from './own-sign-ins'
import { log } from './log'

export const SIGNIN_COLLECTION = 'system:signin'
export const CODE_TTL_MS = 5 * 60_000
export const MAX_ATTEMPTS = 5
export const MAX_SENDS_PER_HOUR = 5

const hash = (value: string) => createHash('sha256').update(value).digest('base64url')

/**
 * The page a sign-in link opens (SIGNIN_LINK_PAGE): an https URL with no query
 * or fragment of its own, or null when it isn't one (then the email carries
 * the code alone).
 */
export function signinLinkPage(raw: string | undefined): string | null {
  const s = (raw ?? '').trim()
  if (!s) return null
  try {
    const u = new URL(s)
    if (u.protocol !== 'https:' || u.search || u.hash || u.username || u.password || !u.hostname.includes('.')) return null
    return u.href
  } catch {
    return null
  }
}

/**
 * A page setting's state, said plainly (0.8.0 review F4): unset, or set but
 * not a page this host will use, which used to read as unset.
 */
export function pageSettingProblem(name: string, raw: string | undefined): string | null {
  if (!raw?.trim()) return `no ${name}`
  return signinLinkPage(raw) ? null : `${name} is set but invalid (it needs an https URL with a dotted host, and no query or fragment)`
}

/** The link the email carries for `code`, on `page`. */
export const signinLink = (page: string, email: string, code: string): string =>
  `${page}#email=${encodeURIComponent(email)}&code=${code}`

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
  /** What the code is for: signing in (absent), or linking the address to this account. */
  linkTo?: string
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
 * null when the address has had its five codes this hour. `linkTo`: the account
 * asking to link the address, the only one the code then works for.
 */
export async function issueCode(email: string, deps: CodeDeps, linkTo?: string): Promise<string | null> {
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
      ...(linkTo ? { linkTo } : {}),
    }
    tx.set(path, record as unknown as Record<string, unknown>)
    return code
  })
}

export type CodeCheck = 'ok' | 'wrong' | 'expired' | 'exhausted'

/**
 * Check a code against the latest one sent to `email`. A right one is used up.
 * One sent to link an address doesn't sign anybody in, nor link it to another
 * account, and one sent to sign in links nothing: whoever reads a code out is
 * agreeing to what the email said it does.
 */
export async function checkCode(email: string, code: string, deps: CodeDeps, linkTo?: string): Promise<CodeCheck> {
  const now = (deps.now ?? Date.now)()
  const path = recordPath(email)
  return deps.store.transaction(async (tx) => {
    const doc = await tx.get(path)
    const record = doc.exists ? (doc.data as unknown as SigninRecord) : null
    if (!record?.codeHash || !(now < Date.parse(record.expiresAt)) || record.linkTo !== linkTo) return 'expired'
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
  /** The app's page that completes a sign-in from a link (SIGNIN_LINK_PAGE), if any. */
  linkPage?: string | null
  /** The page a pairing QR opens (SIGNIN_PAIR_PAGE); pairing is off without it (D33). */
  pairPage?: string | null
  /** Why there is no pair page, when there isn't (pageSettingProblem). */
  pairPageProblem?: string | null
  /** Who is calling: approving a pairing and ending sessions take a signed-in person. */
  roles?: (req: Parameters<Handler>[0]) => Promise<UserRoles>
  /** The caller's verified token claims (MINTED_AT, auth_time), or null; approving a pairing reads them. */
  claimsOf?: (req: Parameters<Handler>[0]) => Promise<Record<string, unknown> | null>
  /** Pairing and account deletion read and delete too; end-all records when sessions ended. */
  store: Pick<DataStore, 'transaction' | 'query' | 'delete' | 'get' | 'set'>
}

const EMAIL_ACTIONS = ['send', 'verify']
const PAIRING_ACTIONS = ['pair', 'inspect', 'approve', 'redeem']
/** Pairings one client may start a minute: each is a write, and nobody needs more. */
const PAIRS_PER_MINUTE = { windowMs: 60_000, maxRequests: 10 }

/**
 * The one refusal for a sign-in that may not approve a pairing, end sessions
 * or delete an account: an agent's token, or (approving) a paired sign-in. One
 * answer, the same whether or not the account is privileged (D35, #5061).
 * Which it was goes to the log.
 */
export const NOT_THIS_SIGNIN = "this sign-in can't do that: sign in with your own account, on the device that needs it"

/**
 * /signin's one answer to an unsigned caller, whatever failed (D35, #5065): a
 * wrong, expired, used or malformed code, an unknown address, a pairing that
 * isn't there, sign-in being off, or a failure of the platform's own. Which
 * it was goes to the log. A 429 keeps its status and Retry-After.
 *
 * The platform's usual 404, and it must stay a 404 (or a 410): the podcast
 * app's 1.0 binary polls `redeem` and stops only on those, saying the code
 * expired. Any other status it takes for a passing failure and polls again
 * every 4 s, for as long as the dialog is open (Native, 2026-12-10; #5045).
 */
export const SIGNIN_ONE_ANSWER = { status: 404, body: { error: 'not-found' as const, message: 'not found' } }

export function signinHandler(deps: SigninDeps): Handler {
  const pairing = signinPairing(deps)
  const own = ownSignIns({ store: deps.store, identity: deps.identity, now: deps.now, refusal: NOT_THIS_SIGNIN })
  const roles = deps.roles ?? getUserRoles
  return async (req, res) => {
    noStore(res)
    if (optionsResponse(req, res, ['OPTIONS', 'POST'])) return
    const who = await roles(req)
    oneAnswerIfUnsigned(res, who, SIGNIN_ONE_ANSWER)
    try {
      await answerSignin(req, res, who)
    } catch (e) {
      log.error(`signin: failed (${e instanceof Error ? e.name : typeof e})`)
      if (!res.headersSent) fail(res, 500, 'internal', 'sign-in failed: try again')
    }
  }

  async function answerSignin(req: Parameters<Handler>[0], res: Parameters<Handler>[1], who: UserRoles): Promise<void> {
    const { action, email: rawEmail, code } = (req.body ?? {}) as Record<string, unknown>
    if (PAIRING_ACTIONS.includes(action as string) || action === 'end-all' || action === 'delete-account') {
      await pairing(req, res, action as string, who)
      return
    }
    if (OWN_SIGN_IN_ACTIONS.includes(action as string)) {
      await own.act(res, action as string, who, req.body as Record<string, unknown>, normaliseEmail)
      return
    }
    if (!EMAIL_ACTIONS.includes(action as string)) {
      const known = [...EMAIL_ACTIONS, ...PAIRING_ACTIONS, ...OWN_SIGN_IN_ACTIONS, 'end-all', 'delete-account']
      fail(res, 400, 'bad-request', `action: one of ${known.map((a) => `"${a}"`).join(', ')}`)
      return
    }
    const sender = deps.sender()
    const provider = deps.identity()
    if (!sender || !provider.signInByEmail) {
      // Why goes to the log, not to an unsigned caller (#5061).
      log.info(`signin: email sign-in is off (${!sender ? 'no EMAIL_SENDER' : 'the identity provider cannot mint tokens'})`)
      fail(res, 404, 'not-found', 'email sign-in is not available on this host')
      return
    }
    const email = normaliseEmail(rawEmail)
    if (!email) {
      fail(res, 400, 'bad-request', 'email: an email address')
      return
    }
    // `link: true`, said and never inferred from being signed in: a signed-in
    // browser verifying a code is signing in (the podcast app's 1.0, D34).
    const linking = (req.body as { link?: unknown }).link === true
    const linkTo = linking ? own.mayLink(who, res) : undefined
    if (linkTo === null) return

    if (action === 'send') {
      const issued = await issueCode(email, deps, linkTo)
      if (!issued) {
        res.set('Retry-After', '3600')
        // No numbers (D35): Retry-After says when.
        fail(res, 429, 'rate-limited', 'too many codes for this address: try again later')
        return
      }
      const app = deps.appName ? `${deps.appName}: ` : ''
      const minutes = CODE_TTL_MS / 60_000
      // The code alone when linking: a link opens a page, which would sign that
      // browser in with the code and spend it.
      const text = linking
        ? `Your code to add this address to your account is ${issued}.\n\n` +
          `Enter it in the app where you asked for it. It works once, for ${minutes} minutes. ` +
          "If you didn't ask for it, ignore this email and give the code to nobody: " +
          'whoever enters it can have this address sign in to their account.'
        : deps.linkPage
        ? `Your sign-in code is ${issued}.\n\n` +
          `Or open this link on the device you're signing in on:\n${signinLink(deps.linkPage, email, issued)}\n\n` +
          `The code and the link work once, for ${minutes} minutes. If you didn't ask for them, ignore this email: ` +
          'nobody can sign in without them.'
        : `Your sign-in code is ${issued}.\n\n` +
          `It works once, for ${minutes} minutes. If you didn't ask for it, ignore this email: ` +
          'nobody can sign in without the code.'
      try {
        await sender.send({ to: email, subject: `${app}${linking ? 'your code to add this address' : 'your sign-in code'}`, text })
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
      const checked = await checkCode(email, code.trim(), deps, linkTo)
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
        // Taken before the sign-in, so the token it mints is newer than the end
        // a takeover records, and anything the account's earlier holder left
        // (a minted token, an approved pairing) is older (0.8.0 re-review FB2).
        const before = (deps.now ?? Date.now)()
        const signedIn = await (provider.signInByEmail as NonNullable<typeof provider.signInByEmail>)(email)
        if (signedIn.tookOver) {
          await recordSessionsEnded(deps.store, signedIn.uid, before)
          await own.takenOver(signedIn.uid)
        }
        if (linking) {
          await own.link(res, who, signedIn.uid, before)
          return
        }
        res.status(200).json({ customToken: signedIn.customToken })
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
  }
}

/** The pairing actions and end-all (D33). */
function signinPairing(deps: SigninDeps) {
  const claimsOf =
    deps.claimsOf ??
    (async (req: Parameters<Handler>[0]) => {
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
      if (!bearer) return null
      try {
        return (await deps.identity().verifyIdToken(bearer)) as unknown as Record<string, unknown>
      } catch {
        return null
      }
    })
  /**
   * Did this caller's session begin before the account's sessions last ended?
   * Read FRESH, never through role resolution's 10 s cache: a token from before
   * end-all, on an instance that hadn't heard, must not approve a pairing that
   * then outlives the end (0.8.0 re-review R1). By its MINTED_AT if the platform
   * minted it, else by when it signed in (auth_time, whole seconds).
   */
  const sessionPredatesEnd = async (req: Parameters<Handler>[0], uid: string): Promise<boolean> => {
    const ended = await deps.store.get(`${SESSIONS_ENDED_COLLECTION}/${uid}`)
    const endedAt = ended.exists && typeof ended.data.at === 'number' ? ended.data.at : null
    if (endedAt === null) return false
    const claims = (await claimsOf(req)) ?? {}
    const minted = claims[MINTED_AT]
    if (typeof minted === 'number') return minted <= endedAt
    const authTime = claims.auth_time
    return typeof authTime === 'number' && (authTime + 1) * 1000 <= endedAt
  }
  /** The uid of someone signed in themselves, or null with the answer already sent. */
  const signedIn = (who: UserRoles, res: Parameters<Handler>[1]): string | null => {
    const uid = who.principal?.uid
    if (!uid) {
      fail(res, 401, 'unauthenticated', 'sign in on this device first')
      return null
    }
    if (who.token) {
      log.info(`signin: an agent's token was refused for account ${uid}`)
      fail(res, 403, 'forbidden', NOT_THIS_SIGNIN)
      return null
    }
    return uid
  }
  /**
   * End every session of every sign-in of this caller's person (D34), and
   * record it. The caller's own is last. Resolves to all of them.
   *
   * Revoked, THEN recorded, as of after the revocation: anything approved or
   * minted while it ran is older than the end (0.8.0 re-review R1; redeem and
   * approval check it). The list is read again after recording, until it holds
   * nothing new: a device being paired meanwhile is either refused, its
   * approver's end being recorded, or on the list by now (persons.ts
   * `addPairedSignIn`).
   */
  const endEverySession = async (endSessions: (uid: string) => Promise<void>, uid: string): Promise<string[]> => {
    const ended = new Set<string>()
    for (;;) {
      // The person too: pairing a device may have made them just now.
      const person = await personOf(deps.store, uid)
      const all = [...(person ? await signInsOf(deps.store, person) : []).filter((s) => s !== uid), uid]
      const more = all.filter((s) => !ended.has(s))
      if (!more.length) return all
      for (const signIn of more) await endSessions(signIn)
      for (const signIn of more) {
        await recordSessionsEnded(deps.store, signIn, (deps.now ?? Date.now)())
        ended.add(signIn)
      }
    }
  }
  const byOf = (body: Record<string, unknown>): By | null => {
    const key = keyOf(body.key)
    if (key) return { key }
    const code = normaliseCode(body.code)
    return code ? { code } : null
  }
  const refused = (res: Parameters<Handler>[1], outcome: 'none' | 'gone' | 'limited') => {
    if (outcome === 'limited') {
      res.set('Retry-After', '3600')
      fail(res, 429, 'rate-limited', 'too many wrong codes: try again later')
    } else if (outcome === 'none') fail(res, 404, 'not-found', 'no sign-in is waiting with that code')
    else fail(res, 410, 'refused', 'that sign-in expired or was used: start again on the other device')
  }

  /**
   * Delete the caller's account in one app (D34, #5034): what that app keeps
   * for their person. The person and their sign-ins go with it only when they
   * hold nothing else here, and only then do their sessions end.
   *
   * "Else" is another installed app's holdings, or a role document. A role
   * the caller can't see (this sign-in is too weak for it) must not show by
   * what happens next (D35), so to that caller it goes as for anyone with
   * nothing left: their own sign-in ends, and is removed, while the person,
   * the role and the ways in that carry it stay. The log has which it was.
   */
  const deleteAccount = async (
    res: Parameters<Handler>[1],
    { uid, who, app, provider }: { uid: string; who: UserRoles; app: unknown; provider: Required<Pick<IdentityProvider, 'deleteUser' | 'endSessions'>> }
  ): Promise<void> => {
    const store = deps.store
    const apps = await appsWithHoldings(store)
    const live = apps.filter((a) => a.live)
    // The podcast app's 1.0 names none, and there is one to mean.
    const named = app === undefined ? (live.length === 1 ? live[0] : undefined) : live.find((a) => a.app === app)
    if (!named && (app !== undefined || live.length > 1)) {
      fail(res, 400, 'bad-request', app === undefined ? 'app: which app to delete the account in' : 'app: no app by that name keeps accounts here')
      return
    }
    const person = who.person
    const { held } = await rolesOfSignIn(store, uid)
    const hasRole = held._id !== undefined
    // Withheld whole, their role document shows in no answer of this caller's (principal.ts).
    const roleShows = who._id !== undefined
    let elsewhere = false
    if (person) for (const other of live) elsewhere ||= other !== named && (await holdsIn(store, person, other))
    /** Does anything the caller may know of outlast this app? */
    const stays = elsewhere || (hasRole && roleShows)

    // Ended first, so no other device writes meanwhile. The records of the end
    // are kept after the account is gone: exchanging a custom token for a
    // deleted uid would make the account again (sessions-ended.ts).
    let ended: string[] = []
    if (!stays && !hasRole) ended = await endEverySession(provider.endSessions, uid)
    else if (!stays) {
      await provider.endSessions(uid)
      await recordSessionsEnded(store, uid, (deps.now ?? Date.now)())
      ended = [uid]
    }

    let rows = 0
    try {
      if (person) rows = !stays && !hasRole ? await deleteHoldings(store, person) : named ? await deleteFromApp(store, person, named) : 0
      for (const signIn of ended) await forgetAccountPairings(store, signIn)
    } catch (e) {
      log.error(`signin: deleting account ${uid} stopped partway (${e instanceof Error ? e.message : typeof e})`)
      fail(res, 500, 'internal', `part of the account was deleted; ${stays ? '' : 'sign in again and '}delete it again to finish`)
      return
    }

    if (stays) {
      log.info(`signin: account ${uid}'s records in ${named?.app ?? 'no app'} deleted (${rows} rows); the person holds ${hasRole ? 'a role' : 'something'} here still`)
    } else if (hasRole) {
      // Never the last way in that isn't a paired device: the role would be out of reach.
      const removable = await isSpareSignIn(store, uid)
      if (removable) {
        await provider.deleteUser(uid)
        await forgetSignIn(store, uid)
      }
      log.info(`signin: account ${uid}'s records deleted (${rows} rows); its person holds a role this sign-in can't use, so they stay${removable ? ', without it' : ''}`)
    } else if ((await rolesOfSignIn(store, uid)).held._id !== undefined) {
      // Given a role while this ran: the person stays for it.
      log.info(`signin: account ${uid}'s records deleted (${rows} rows); its person was given a role meanwhile, so they stay`)
    } else {
      // The caller's own last, so a run that stops partway can be asked again.
      // Each takes its record with it, and the last one the person (#5031).
      for (const signIn of ended) {
        await provider.deleteUser(signIn)
        await forgetSignIn(store, signIn)
      }
      log.info(`signin: account ${uid} deleted (${rows} rows, ${ended.length} sign-ins)`)
    }
    // One answer whatever stayed (#5061).
    res.status(200).json({ deleted: true })
  }

  return async (req: Parameters<Handler>[0], res: Parameters<Handler>[1], action: string, who: UserRoles): Promise<void> => {
    const provider = deps.identity()
    const body = (req.body ?? {}) as Record<string, unknown>

    if (action === 'delete-account') {
      if (!provider.deleteUser || !provider.endSessions) {
        fail(res, 404, 'not-found', 'deleting an account is not available on this host')
        return
      }
      if (body.confirm !== true) {
        fail(res, 400, 'bad-request', 'confirm: true. Deleting an account cannot be undone')
        return
      }
      const uid = signedIn(who, res)
      if (!uid) return
      await deleteAccount(res, { uid, who, app: body.app, provider: provider as Required<Pick<IdentityProvider, 'deleteUser' | 'endSessions'>> })
      return
    }

    if (action === 'end-all') {
      if (!provider.endSessions) {
        fail(res, 404, 'not-found', 'ending sessions is not available on this host')
        return
      }
      const uid = signedIn(who, res)
      if (!uid) return
      await endEverySession(provider.endSessions, uid)
      log.info('signin: every session of an account was ended')
      res.status(200).json({ ended: true })
      return
    }

    if (!deps.pairPage || !provider.pairDevice) {
      log.info(`signin: pairing is off (${!deps.pairPage ? (deps.pairPageProblem ?? 'no SIGNIN_PAIR_PAGE') : 'the identity provider cannot mint tokens'})`)
      fail(res, 404, 'not-found', 'signing in by pairing is not available on this host')
      return
    }

    if (action === 'pair') {
      if (overRateLimit(req, PAIRS_PER_MINUTE, 'pair')) {
        res.set('Retry-After', '60')
        fail(res, 429, 'rate-limited', 'too many sign-ins started from here: try again later')
        return
      }
      const made = await createPairing(deps, deviceOf(String(req.headers['user-agent'] ?? '')))
      res.status(200).json({ key: made.key, code: made.code, redeem: made.redeem, link: `${deps.pairPage}#k=${made.key}`, expiresInSeconds: PAIRING_TTL_MS / 1000 })
      return
    }

    if (action === 'inspect' || action === 'approve') {
      const by = byOf(body)
      if (!by) {
        fail(res, 400, 'bad-request', 'key (from the QR) or code (the eight characters shown)')
        return
      }
      const uid = signedIn(who, res)
      if (!uid) return
      // A pairing adds a way in, which a paired sign-in can't do (D34):
      // otherwise a phished one could let in more after it is found out. The
      // refusal an agent's token gets, whoever the person is.
      if (!atLeast(signInOf(who).level, 'basic')) {
        log.info(`signin: ${action} refused for account ${uid}: signed in at ${signInOf(who).level}`)
        fail(res, 403, 'forbidden', NOT_THIS_SIGNIN)
        return
      }
      if (await sessionPredatesEnd(req, uid)) {
        fail(res, 401, 'unauthenticated', "this session ended (signed out everywhere, or the account's address was proven again): sign in again")
        return
      }
      if (action === 'inspect') {
        const seen = await inspectPairing(deps, by, uid)
        if (typeof seen === 'string') return refused(res, seen)
        res.status(200).json({ requester: { device: seen.device, at: seen.at }, expiresInSeconds: seen.expiresInSeconds })
        return
      }
      const approved = await approvePairing(deps, by, uid)
      if (approved !== 'approved') return refused(res, approved)
      log.info(`signin: a pairing was approved by ${uid}`)
      res.status(200).json({ approved: true })
      return
    }

    // redeem
    const key = keyOf(body.key)
    if (!key || typeof body.redeem !== 'string' || body.redeem.length > 64) {
      fail(res, 400, 'bad-request', 'key and redeem, as pair answered them')
      return
    }
    const outcome = await redeemPairing(deps, key, body.redeem)
    if (outcome === 'none' || outcome === 'gone') return refused(res, outcome)
    if (outcome.status === 'pending') {
      res.status(202).json({ pending: true, expiresInSeconds: outcome.expiresInSeconds })
      return
    }
    let device: { uid: string; customToken: string } | null = null
    let person: string | null = null
    try {
      device = await provider.pairDevice(outcome.approver)
      person = await addPairedSignIn(deps.store, { ...outcome, uid: device.uid })
      // The approver's sessions ended meanwhile.
      if (!person) return refused(res, 'gone')
      log.info(`signin: a pairing approved by ${outcome.approver} was redeemed as sign-in ${device.uid}`)
      res.status(200).json({ customToken: device.customToken })
    } catch (e) {
      if ((e as { code?: string }).code === 'auth/user-disabled') fail(res, 403, 'forbidden', 'this account is disabled')
      else {
        log.error(`signin: no token for an approved pairing (${e instanceof Error ? e.name : typeof e})`)
        fail(res, 500, 'internal', 'the sign-in was approved but could not finish: start again')
      }
    } finally {
      // An identity made a moment ago that nobody came to own goes again.
      if (device && !person) await provider.deleteUser?.(device.uid).catch(() => undefined)
      await forgetPairing(deps, key)
    }
  }
}

export const handleSignin: Handler = signinHandler({
  store: dataStore,
  sender: emailSender,
  identity,
  appName: process.env.SIGNIN_APP_NAME?.trim() || undefined,
  linkPage: signinLinkPage(process.env.SIGNIN_LINK_PAGE),
  pairPage: signinLinkPage(process.env.SIGNIN_PAIR_PAGE),
  pairPageProblem: pageSettingProblem('SIGNIN_PAIR_PAGE', process.env.SIGNIN_PAIR_PAGE),
})

// Set but unusable is said once, as the instance starts: it used to be silent.
for (const name of ['SIGNIN_LINK_PAGE', 'SIGNIN_PAIR_PAGE']) {
  const problem = process.env[name]?.trim() ? pageSettingProblem(name, process.env[name]) : null
  if (problem) log.error(`signin: ${problem}`)
}
