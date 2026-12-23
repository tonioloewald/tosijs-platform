/**
 * Signing in a new device from one already signed in, by QR code (D33).
 *
 * The requesting device (say a website) asks for a pairing and shows its QR
 * (a link carrying `key`) and an eight-character `code` for typing. A
 * signed-in device inspects it (what browser, when) and approves it. The
 * requesting device, polling with `redeem`, then gets a sign-in of its own on
 * the approver's PERSON (D34, #5063), once: at level `paired`, which reaches
 * what the person holds and no role, whoever approved it. So a phishing site
 * showing a genuine QR reaches a library, never the host.
 *
 * - **Three secrets, three holders.** `key` (in the QR, 256 bits) and `code`
 *   (typed, 40 bits) let a signed-in person approve. `redeem` (256 bits) never
 *   leaves the requesting page, so someone who photographs the QR or reads the
 *   code still can't take the session.
 * - **Short and single:** 180 seconds; approved once; redeemed once.
 * - **Guessing is bounded:** a wrong key or code counts against the approver's
 *   account, ten an hour. A code is one in 2^40, live for three minutes.
 * - **Only hashes are stored** (`system:pairing/<hash of key>`, and
 *   `system:pairing-code/<hash of code>` pointing at it), and the requester's
 *   device as a coarse "Safari on macOS", never its user agent or address.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import type { DataStore } from './datastore'
import { storeSweepable, sweepExpired } from './sweep'
import { SESSIONS_ENDED_COLLECTION } from './sessions-ended'

export const PAIRING_COLLECTION = 'system:pairing'
export const PAIRING_CODE_COLLECTION = 'system:pairing-code'
export const PAIRING_TRIES_COLLECTION = 'system:pairing-tries'
export const PAIRING_TTL_MS = 180_000
export const PAIRING_MAX_WRONG_PER_HOUR = 10

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const hash = (value: string) => createHash('sha256').update(value).digest('base64url')
const KEY = /^[A-Za-z0-9_-]{43}$/

/** Eight Crockford base32 characters from 40 random bits, as `XXXX-XXXX`. */
export function newCode(bytes: Buffer = randomBytes(5)): string {
  // Forty bits fit a double exactly.
  let n = 0
  for (const b of bytes.subarray(0, 5)) n = n * 256 + b
  let out = ''
  for (let i = 0; i < 8; i++) {
    out = CROCKFORD[n % 32] + out
    n = Math.floor(n / 32)
  }
  return `${out.slice(0, 4)}-${out.slice(4)}`
}

/** A typed code as stored: upper case, no separators, I and L as 1, O as 0; null if it isn't one. */
export function normaliseCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')
  return s.length === 8 && [...s].every((c) => CROCKFORD.includes(c)) ? s : null
}

/** A key as the requester holds it (43 base64url characters), or null. */
export const keyOf = (raw: unknown): string | null => (typeof raw === 'string' && KEY.test(raw) ? raw : null)

/** "Safari on macOS": what an approver is shown of the requester, from its user agent. */
export function deviceOf(userAgent: string): string {
  const ua = userAgent.slice(0, 512)
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : null
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /CrOS/.test(ua) ? 'ChromeOS'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows'
    : /Linux/.test(ua) ? 'Linux'
    : null
  if (browser && os) return `${browser} on ${os}`
  if (browser) return browser
  return os ? `a browser on ${os}` : 'an unknown browser'
}

interface Pairing {
  codeHash: string
  redeemHash: string
  device: string
  createdAt: string
  expiresAt: string
  status: 'pending' | 'approved' | 'redeemed'
  uid?: string
  approvedAt?: string
}

export interface PairingDeps {
  store: Pick<DataStore, 'transaction' | 'query' | 'delete'>
  now?: () => number
  random?: (bytes: number) => Buffer
}

const pairingPath = (key: string) => `${PAIRING_COLLECTION}/${hash(`pair:${key}`)}`
const codePath = (code: string) => `${PAIRING_CODE_COLLECTION}/${hash(`code:${code}`)}`
const triesPath = (uid: string) => `${PAIRING_TRIES_COLLECTION}/${hash(`tries:${uid}`)}`

const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** A new pairing for a requester on `device`. */
export async function createPairing(deps: PairingDeps, device: string): Promise<{ key: string; code: string; redeem: string; expiresAt: string }> {
  const now = (deps.now ?? Date.now)()
  const random = deps.random ?? randomBytes
  // Finished pairings go first: best effort, and never in the caller's way.
  for (const collection of [PAIRING_COLLECTION, PAIRING_CODE_COLLECTION]) await sweepExpired(storeSweepable(deps.store, collection), now)
  for (let attempt = 0; attempt < 5; attempt++) {
    const key = random(32).toString('base64url')
    const redeem = random(32).toString('base64url')
    const code = newCode(random(5))
    const stored = normaliseCode(code) as string
    const expiresAt = new Date(now + PAIRING_TTL_MS).toJSON()
    const made = await deps.store.transaction(async (tx) => {
      // Two live pairings never share a code (one in 2^40, but checked).
      const taken = await tx.get(codePath(stored))
      if (taken.exists && now < Date.parse(String(taken.data.expiresAt))) return false
      const pairing: Pairing = { codeHash: hash(`code:${stored}`), redeemHash: hash(`redeem:${redeem}`), device, createdAt: new Date(now).toJSON(), expiresAt, status: 'pending' }
      tx.set(pairingPath(key), pairing as unknown as Record<string, unknown>)
      tx.set(codePath(stored), { pairing: pairingPath(key), expiresAt })
      return true
    })
    if (made) return { key, code, redeem, expiresAt }
  }
  throw new Error('could not make a pairing code; try again')
}

export type By = { key: string } | { code: string }

/** The pairing a key or code names, and its path; null when there is none. */
async function find(tx: Parameters<Parameters<PairingDeps['store']['transaction']>[0]>[0], by: By): Promise<{ path: string; pairing: Pairing } | null> {
  let path: string
  if ('key' in by) path = pairingPath(by.key)
  else {
    const index = await tx.get(codePath(by.code))
    if (!index.exists) return null
    path = String(index.data.pairing)
  }
  const doc = await tx.get(path)
  if (!doc.exists) return null
  const pairing = doc.data as unknown as Pairing
  // A code points at its pairing, and the pairing names its code back.
  if ('code' in by && !sameHash(pairing.codeHash, hash(`code:${by.code}`))) return null
  return { path, pairing }
}

export type Decision = 'none' | 'gone' | 'limited'

/** Whether `uid` has had its wrong tries this hour; counts one more when `wrong`. */
async function tries(deps: PairingDeps, uid: string, wrong: boolean): Promise<boolean> {
  const now = (deps.now ?? Date.now)()
  return deps.store.transaction(async (tx) => {
    const doc = await tx.get(triesPath(uid))
    const fresh = doc.exists && now - Date.parse(String(doc.data.windowStart)) < 3_600_000
    const count = fresh ? Number(doc.data.wrong) || 0 : 0
    if (count >= PAIRING_MAX_WRONG_PER_HOUR) return true
    if (wrong) {
      tx.set(triesPath(uid), {
        windowStart: fresh ? doc.data.windowStart : new Date(now).toJSON(),
        wrong: count + 1,
        expiresAt: new Date(now + 3_600_000).toJSON(),
      })
    }
    return false
  })
}

/** What the approver is shown before approving, or why not. A wrong key or code counts against `uid`. */
export async function inspectPairing(deps: PairingDeps, by: By, uid: string): Promise<{ device: string; at: string; expiresInSeconds: number } | Decision> {
  if (await tries(deps, uid, false)) return 'limited'
  const now = (deps.now ?? Date.now)()
  const found = await deps.store.transaction((tx) => find(tx, by))
  if (!found) {
    await tries(deps, uid, true)
    return 'none'
  }
  const { pairing } = found
  if (pairing.status !== 'pending' || !(now < Date.parse(pairing.expiresAt))) return 'gone'
  return { device: pairing.device, at: pairing.createdAt, expiresInSeconds: Math.ceil((Date.parse(pairing.expiresAt) - now) / 1000) }
}

/** Approve for `uid`'s account, once. A wrong key or code counts against `uid`. */
export async function approvePairing(deps: PairingDeps, by: By, uid: string): Promise<'approved' | Decision> {
  if (await tries(deps, uid, false)) return 'limited'
  const now = (deps.now ?? Date.now)()
  const outcome = await deps.store.transaction(async (tx) => {
    const found = await find(tx, by)
    if (!found) return 'none' as const
    const { path, pairing } = found
    if (pairing.status !== 'pending' || !(now < Date.parse(pairing.expiresAt))) return 'gone' as const
    tx.set(path, { status: 'approved', uid, approvedAt: new Date(now).toJSON() }, { merge: true })
    return 'approved' as const
  })
  if (outcome === 'none') await tries(deps, uid, true)
  return outcome
}

/**
 * The requester's poll: still `pending`, the sign-in that `approved` it and
 * when (spent by this answer), or why not. Only `key` with its `redeem` reaches it.
 */
export async function redeemPairing(
  deps: PairingDeps,
  key: string,
  redeem: string
): Promise<{ status: 'pending'; expiresInSeconds: number } | { status: 'approved'; approver: string; approvedAt: number; device: string } | 'none' | 'gone'> {
  const now = (deps.now ?? Date.now)()
  const path = pairingPath(key)
  const outcome = await deps.store.transaction(async (tx) => {
    const doc = await tx.get(path)
    if (!doc.exists) return 'none' as const
    const pairing = doc.data as unknown as Pairing
    if (!sameHash(pairing.redeemHash, hash(`redeem:${redeem}`))) return 'none' as const
    if (pairing.status === 'redeemed' || !(now < Date.parse(pairing.expiresAt))) return 'gone' as const
    if (pairing.status === 'pending') return { status: 'pending' as const, expiresInSeconds: Math.ceil((Date.parse(pairing.expiresAt) - now) / 1000) }
    // One check for every way an account's sessions end (end-all, a takeover,
    // deletion): a pairing approved before the last end is spent, not served
    // (0.8.0 re-review FB2). Read in the transaction, never from a cache.
    const ended = await tx.get(`${SESSIONS_ENDED_COLLECTION}/${pairing.uid}`)
    const endedAt = ended.exists && typeof ended.data.at === 'number' ? ended.data.at : null
    tx.set(path, { status: 'redeemed' }, { merge: true })
    // At or before: an approval in the same millisecond as the end is ended too.
    const approvedAt = Date.parse(pairing.approvedAt ?? '')
    if (endedAt !== null && !(approvedAt > endedAt)) return 'gone' as const
    return { status: 'approved' as const, approver: pairing.uid as string, approvedAt, device: pairing.device }
  })
  return outcome
}

/** An account's approved pairings and its count of wrong codes, deleted with it (#4982). */
export async function forgetAccountPairings(store: Pick<DataStore, 'query' | 'delete'>, uid: string): Promise<number> {
  // `~`: no order. The default (`_created`) leaves out documents without that
  // field, which these never have: the query would find nothing.
  const rows = await store.query(PAIRING_COLLECTION, { equals: { field: 'uid', value: uid }, orderBy: '~', limit: 100 })
  for (const row of rows) {
    await store.delete(row.path)
    const codeHash = (row.data as { codeHash?: unknown }).codeHash
    if (typeof codeHash === 'string') await store.delete(`${PAIRING_CODE_COLLECTION}/${codeHash}`)
  }
  await store.delete(triesPath(uid))
  return rows.length
}

/** Remove a spent pairing and its code (best effort: the sweep finishes what this doesn't). */
export async function forgetPairing(deps: PairingDeps, key: string): Promise<void> {
  const path = pairingPath(key)
  const pairing = await deps.store.transaction(async (tx) => {
    const doc = await tx.get(path)
    return doc.exists ? (doc.data as unknown as Pairing) : null
  })
  await deps.store.delete(path).catch(() => undefined)
  // The code's index document is named by the hash the pairing keeps.
  if (pairing) await deps.store.delete(`${PAIRING_CODE_COLLECTION}/${pairing.codeHash}`).catch(() => undefined)
}
