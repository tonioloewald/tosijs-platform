/**
 * When an account last ended all its sessions (D33 end-all; 0.8.0 review M2).
 *
 * `end-all` revokes the account's refresh tokens, and every request checks
 * revocation, so a session that existed is over at once. What revocation can't
 * reach is a CUSTOM token the platform minted (by pairing, or an emailed code)
 * and nobody has exchanged yet: it stays exchangeable for an hour, and the
 * session it starts begins after the revocation, so it passes. So the platform
 * stamps every token it mints with `mintedAt`, which Firebase copies into the
 * ID tokens it issues for it, records here when the account's sessions ended,
 * and refuses a token minted before that.
 *
 * Sign-ins that don't come through the platform (Google, Firebase's own email
 * link) carry no `mintedAt`, and revocation alone ends them.
 */
import type { DataStore } from './datastore'

export const SESSIONS_ENDED_COLLECTION = 'system:sessions-ended'
/** The claim the platform's custom tokens carry, in ms. */
export const MINTED_AT = 'mintedAt'
/** A burst of requests from one session reads the record once in this long. */
const CACHE_MS = 10_000

const path = (uid: string) => `${SESSIONS_ENDED_COLLECTION}/${uid}`

/** Record that `uid`'s sessions ended at `atMs`. */
export async function recordSessionsEnded(store: Pick<DataStore, 'set'>, uid: string, atMs: number): Promise<void> {
  await store.set(path(uid), { at: atMs })
  cache.delete(uid)
}

const cache = new Map<string, { read: number; at: number | null }>()

/** When `uid`'s sessions last ended (ms), or null. */
export async function sessionsEndedAt(store: Pick<DataStore, 'get'>, uid: string, now: number = Date.now()): Promise<number | null> {
  const hit = cache.get(uid)
  if (hit && now - hit.read < CACHE_MS) return hit.at
  const doc = await store.get(path(uid))
  const at = doc.exists && typeof doc.data.at === 'number' ? doc.data.at : null
  if (cache.size > 10_000) cache.clear()
  cache.set(uid, { read: now, at })
  return at
}

/** Forget what this instance read (tests). */
export const forgetSessionsEnded = (): void => cache.clear()

/** Was this token minted before its account ended its sessions? Tokens without `mintedAt` are judged by revocation alone. */
export function mintedBeforeEnd(claims: Record<string, unknown>, endedAt: number | null): boolean {
  const minted = claims[MINTED_AT]
  return typeof minted === 'number' && endedAt !== null && minted < endedAt
}
