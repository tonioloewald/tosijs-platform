/**
 * The firebase-admin app. Every Firebase adapter reaches the SDK through
 * `firebaseAdmin()`, which initialises the default app on first use.
 *
 * Lazy, not at import: importing an adapter (as kernel modules under test do,
 * through firestore-store.ts) must not touch the SDK. `index.ts` calls it at
 * startup, so deployed it runs once before any request, as the old
 * module-scope `admin.initializeApp()` in utilities.ts did.
 */
import * as namespace from 'firebase-admin'

// Node (compiled CommonJS) sees the SDK's members on the namespace; bun, when
// a test imports this file, sees them only on `default`. Either way, one SDK.
const admin: typeof namespace =
  typeof namespace.initializeApp === 'function'
    ? namespace
    : (namespace as unknown as { default: typeof namespace }).default

import { getFirestore } from 'firebase-admin/firestore'
import { DEFAULT_DATABASE, hostSettings } from '../../../shared/host'

let initialised = false

export function firebaseAdmin(): typeof admin {
  if (!initialised) {
    admin.initializeApp()
    initialised = true
  }
  return admin
}

/**
 * The host's Firestore database: the default one, or a shared host's named
 * database (#4845). Every adapter reaches Firestore through this, never through
 * `firebaseAdmin().firestore()`, which is always the default database and so,
 * on a shared project, the app's. A test pins that.
 */
export function hostFirestore(): FirebaseFirestore.Firestore {
  const { database } = hostSettings(process.env)
  return database === DEFAULT_DATABASE
    ? (firebaseAdmin().firestore() as FirebaseFirestore.Firestore)
    : (getFirestore(firebaseAdmin().app(), database) as FirebaseFirestore.Firestore)
}

/** The host's bucket: the project's default one, or a shared host's own (#4845). */
export function hostBucket() {
  const { bucket } = hostSettings(process.env)
  return bucket ? firebaseAdmin().storage().bucket(bucket) : firebaseAdmin().storage().bucket()
}
