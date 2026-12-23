/**
 * An account's token: a UUID that names a person, in one app, to a store
 * (#4842; D34, #5033).
 *
 * StoreKit's `appAccountToken` must be a UUID, and person ids aren't. So a
 * person gets one per app, minted the first time that app asks
 * (`GET /user?app=<name>`), and the app sets it on every purchase. When Apple
 * later says what happened to that purchase, the token says whose it was.
 *
 * **One per app** (an app is one installed manifest), so it goes with that
 * app's holdings and says nothing about the person's others; a token presented
 * to another app's procedure names nobody there.
 *
 * Two records, written together: `system:account/<person>` holds the person's
 * tokens by app, and `system:account-token/<token>` says whose it is, for the
 * lookup a notification needs. Random, not derived from the person, so a token
 * says nothing about whose it is.
 */
import { randomUUID } from 'crypto'
import type { DataStore } from './datastore'

export const ACCOUNT_COLLECTION = 'system:account'
export const ACCOUNT_TOKEN_COLLECTION = 'system:account-token'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A person's tokens by app, as stored; anything malformed is left out. */
export function tokensIn(doc: { exists: boolean; data: Record<string, unknown> }): Record<string, string> {
  const tokens = doc.exists ? doc.data.tokens : undefined
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return {}
  return Object.fromEntries(Object.entries(tokens).filter((e): e is [string, string] => typeof e[1] === 'string' && UUID.test(e[1])))
}

/** `person`'s token in `app`, minted on first use. */
export async function accountTokenFor(person: string, app: string, store: Pick<DataStore, 'transaction'>, mint: () => string = randomUUID): Promise<string> {
  return store.transaction(async (tx) => {
    const tokens = tokensIn(await tx.get(`${ACCOUNT_COLLECTION}/${person}`))
    if (Object.prototype.hasOwnProperty.call(tokens, app)) return tokens[app]
    const token = mint().toLowerCase()
    tx.set(`${ACCOUNT_COLLECTION}/${person}`, { tokens: { ...tokens, [app]: token } })
    tx.set(`${ACCOUNT_TOKEN_COLLECTION}/${token}`, { person, app })
    return token
  })
}

/** Whose token this is, in `app`, or null. Case doesn't matter: a UUID is a number. */
export async function personForAccountToken(token: unknown, app: string, store: Pick<DataStore, 'get'>): Promise<string | null> {
  if (typeof token !== 'string') return null
  const normal = token.toLowerCase()
  if (!UUID.test(normal)) return null
  const doc = await store.get(`${ACCOUNT_TOKEN_COLLECTION}/${normal}`)
  const { person, app: its } = (doc.exists ? doc.data : {}) as { person?: unknown; app?: unknown }
  return typeof person === 'string' && its === app ? person : null
}
