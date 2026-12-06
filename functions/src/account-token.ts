/**
 * An account's token: a UUID that names a signed-in account to a store
 * (#4842).
 *
 * StoreKit's `appAccountToken` must be a UUID, and Firebase uids aren't. So
 * each account gets one, minted the first time it is asked for, and the app
 * sets it on every purchase. When Apple later says what happened to that
 * purchase, the token says whose it was. `GET /user` returns it to the
 * signed-in owner.
 *
 * Two records, written together: `system:account/<uid>` holds the token, and
 * `system:account-token/<token>` holds the uid, for the lookup a notification
 * needs. Random, not derived from the uid, so a token says nothing about
 * whose it is.
 */
import { randomUUID } from 'crypto'
import type { DataStore } from './datastore'

export const ACCOUNT_COLLECTION = 'system:account'
export const ACCOUNT_TOKEN_COLLECTION = 'system:account-token'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const UID = /^[A-Za-z0-9_-]{1,128}$/

/** The account's token, minted on first use. */
export async function accountTokenFor(uid: string, store: Pick<DataStore, 'transaction'>, mint: () => string = randomUUID): Promise<string> {
  if (!UID.test(uid)) throw new Error('not a uid')
  return store.transaction(async (tx) => {
    const doc = await tx.get(`${ACCOUNT_COLLECTION}/${uid}`)
    const held = doc.exists ? (doc.data as { token?: unknown }).token : undefined
    if (typeof held === 'string' && UUID.test(held)) return held
    const token = mint().toLowerCase()
    tx.set(`${ACCOUNT_COLLECTION}/${uid}`, { token })
    tx.set(`${ACCOUNT_TOKEN_COLLECTION}/${token}`, { uid })
    return token
  })
}

/** Whose token this is, or null. Case doesn't matter: a UUID is a number. */
export async function uidForAccountToken(token: unknown, store: Pick<DataStore, 'get'>): Promise<string | null> {
  if (typeof token !== 'string') return null
  const normal = token.toLowerCase()
  if (!UUID.test(normal)) return null
  const doc = await store.get(`${ACCOUNT_TOKEN_COLLECTION}/${normal}`)
  const uid = doc.exists ? (doc.data as { uid?: unknown }).uid : undefined
  return typeof uid === 'string' ? uid : null
}
