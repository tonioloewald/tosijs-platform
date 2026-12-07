/**
 * Import function triggers from their respective submodules:
 *
 * import {onCall} from "firebase-functions/v2/https";
 * import {onDocumentWritten} from "firebase-functions/v2/firestore";
 *
 * See a full list of supported triggers at https://firebase.google.com/docs/functions
 */

/*
import {onRequest} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";

// Start writing functions
// https://firebase.google.com/docs/functions/typescript

export const helloWorld = onRequest((request, response) => {
  logger.info("Hello logs!", {structuredData: true});
  response.send("Hello from Firebase!");
});
*/

// `/state` was REMOVED 2026-09-18. It was a second, unaudited write path into
// the same datastore the access model governs: owner-gated, but bypassing
// COLLECTIONS, schema, validate, uniqueness and afterWrite entirely — writing
// arbitrary caller-named collections with merge:true, stamping `_path` into
// stored documents (the one field /doc deliberately strips, so it could forge
// provenance §5 calls unforgeable), and batch-deleting whole collections.
//
// It had to go BEFORE /install ships: every invariant the install system
// asserts would otherwise be bypassable with one POST /state/push.
//
// It granted an owner nothing they could not already do via the console — per
// D3 `owner` IS the datastore holder — while adding an HTTP-reachable,
// token-bearing surface the console is not. Its useful halves live on:
// `pullState` ≈ scripts/backup-firestore.js, seeding ≈ scripts/seed-*.js, both
// of which write with admin credentials directly.

// Every collection config and endpoint handler (kernel.ts); this file only
// binds them to Firebase.
import { ENDPOINTS } from './kernel'
import { firebaseAdmin } from './adapters/firebase/app'
import { setLogSink } from './log'
import { firebaseLogger } from './adapters/firebase/logger'
import { setIdentityProvider } from './identity'
import { firebaseIdentity } from './adapters/firebase/identity'
import { dataStore, setDataStoreProvider } from './datastore'
import { firebaseDataStore } from './adapters/firebase/datastore'
import { setFilesProvider } from './files'
import { firebaseFiles } from './adapters/firebase/cloud-storage'
import { setEmailSender, emailSenderFrom } from './email'

// The kernel reaches the vendor only through ports. Deployed, the log sink is
// Cloud Logging's structured logger, identities are Firebase Auth's, the
// datastore is Firestore and files are Cloud Storage.
firebaseAdmin() // initialise the default app before any request
setLogSink(firebaseLogger)
setIdentityProvider(firebaseIdentity)
setDataStoreProvider(firebaseDataStore)
setFilesProvider(firebaseFiles)
// Email goes where the host's EMAIL_SENDER says, or nowhere (email.ts).
setEmailSender(emailSenderFrom(process.env, dataStore))

import { firebaseEndpoint } from './adapters/firebase/http'
import { hostSettings } from '../shared/host'
import type { Endpoint } from './kernel'

// A host that shares an app's project deploys only the platform's functions
// (PLATFORM_FUNCTIONS in scripts/sandbox-lib.js), and the site's are not even
// bound there (#4855). The firebase CLI reads every defineSecret() in the
// source it inspects, whatever `--only` leaves out, so binding `gen` would make
// a deploy demand its secrets from the app's Secret Manager. The CLI hands the
// host's functions/.env.<alias> to that inspection, so HOST_* is set here at
// deploy time as it is at runtime.
// A host with no site of ours binds only the platform's functions: a shared
// host, and a host whose Hosting is an app's (HOST_SITE=none, #4905).
const HOST = hostSettings(process.env)
const NO_SITE_OF_OURS = HOST.shared || HOST.site === 'none'
const siteEndpoint = (endpoint: Endpoint) => (NO_SITE_OF_OURS ? undefined : firebaseEndpoint(endpoint))

// Each endpoint is a plain handler (the HTTP port, http.ts), bound to Cloud
// Functions here. The export NAME is the deployed function's name, and must be
// the endpoint's key in ENDPOINTS; firebaseEndpoint binds the platform's,
// siteEndpoint the site's (endpoint-options.test.ts checks both).
export const doc = firebaseEndpoint(ENDPOINTS.doc)
export const docs = firebaseEndpoint(ENDPOINTS.docs)
export const hello = firebaseEndpoint(ENDPOINTS.hello)
export const user = firebaseEndpoint(ENDPOINTS.user)
export const claim = firebaseEndpoint(ENDPOINTS.claim)
export const install = firebaseEndpoint(ENDPOINTS.install)
export const token = firebaseEndpoint(ENDPOINTS.token)
export const authorize = firebaseEndpoint(ENDPOINTS.authorize)
export const blob = firebaseEndpoint(ENDPOINTS.blob)
export const outbound = firebaseEndpoint(ENDPOINTS.outbound)
export const signin = firebaseEndpoint(ENDPOINTS.signin)
export const run = firebaseEndpoint(ENDPOINTS.run)
export const preview = firebaseEndpoint(ENDPOINTS.preview)

export const prefetch = siteEndpoint(ENDPOINTS.prefetch)
export const prefetchData = siteEndpoint(ENDPOINTS.prefetchData)
export const sitemap = siteEndpoint(ENDPOINTS.sitemap)
export const esm = siteEndpoint(ENDPOINTS.esm)
export const cachedQuery = siteEndpoint(ENDPOINTS.cachedQuery)
export const stored = siteEndpoint(ENDPOINTS.stored)
export const gen = siteEndpoint(ENDPOINTS.gen)
