/**
 * The platform without a host: every collection config, registered, and
 * every endpoint, as a plain handler (the HTTP port, http.ts). A host imports
 * this, installs its ports (log sink, identity, datastore, files) and binds
 * `ENDPOINTS` to its HTTP server: index.ts to Cloud Functions, the Bun server
 * (adapters/bun/server.ts) to a single process.
 *
 * Nothing here names a vendor (vendor-imports.test.ts, endpoint-wiring.test.ts).
 */

// Collections
import './collections/module'
import './collections/config'
import './collections/role'
import './collections/install-records'
import './collections/token-records'
import './blog'
import './page'
// Render on store (D23): re-render after writes to post/page/config. LAST, so it
// wraps the hooks the modules above registered.
import './render/hooks'

import type { Handler } from './http'
import { handleDoc } from './doc'
import { handleDocs } from './docs'
import { handleHello } from './hello'
import { handlePrefetch, handlePrefetchData } from './prefetch'
import { handleSitemap } from './sitemap'
import { handleUser } from './user'
import { handleEsm } from './esm'
import { handleCachedQuery } from './cached-query'
import { handleStored } from './stored'
import { handleClaim } from './claim'
import { handleInstall } from './install/endpoint'
import { handleToken } from './auth/endpoint'
import { handleAuthorize } from './auth/authorize-endpoint'
import { handleBlobEndpoint } from './blob-endpoint'
import { handleGen, GEN_SECRETS } from './gen'
import { handleRoom } from './room-endpoint'
import { handleOutbound } from './outbound'
import { handleSignin } from './signin'

export interface Endpoint {
  handler: Handler
  /** The secrets it reads (secrets.ts); Cloud Functions mounts only these. */
  secrets?: readonly string[]
  /** How long a request may run before Cloud Functions ends it with a 504 (default 60). */
  timeoutSeconds?: number
  /** An instance's memory, when the default (256MiB) cannot hold its worst case. */
  memory?: '512MiB' | '1GiB' | '2GiB'
  /** Requests one instance serves at once (Cloud Functions' default is 80). */
  concurrency?: number
}

/** Every endpoint by its name: the deployed function's name, and its path on the Bun server. */
/**
 * Endpoints only the Bun host serves; index.ts does not bind them to Firebase.
 * `room` is useless there until rooms have a Firebase socket (D26), and v1 of
 * rooms does not use Firebase.
 */
export const HOST_ONLY_ENDPOINTS = ['room']

/**
 * `/run`, loaded on its first request: it brings tjs-lang's VM and Apple's
 * library, which no other endpoint needs at cold start (0.7.0 review M4).
 */
const lazyRun: Handler = async (req, res) => (await import('./procedures/run-endpoint')).handleRun(req, res)
/** `preview`, loaded on its first request for the same reason: it runs procedures. */
const lazyPreview: Handler = async (req, res) => (await import('./preview/endpoint')).handlePreview(req, res)
// ...but on preview's own instances, loaded as the instance starts: an unfurler
// keeps the card it got when a link was shared, and the first request of a cold
// instance was near its 6 s limit (#4960). K_SERVICE is Cloud Run's service name.
if (process.env.K_SERVICE === 'preview') void import('./preview/endpoint').catch(() => undefined)

export const ENDPOINTS = {
  doc: { handler: handleDoc },
  docs: { handler: handleDocs },
  hello: { handler: handleHello },
  prefetch: { handler: handlePrefetch },
  prefetchData: { handler: handlePrefetchData },
  sitemap: { handler: handleSitemap },
  user: { handler: handleUser },
  esm: { handler: handleEsm },
  cachedQuery: { handler: handleCachedQuery },
  stored: { handler: handleStored },
  claim: { handler: handleClaim },
  install: { handler: handleInstall },
  token: { handler: handleToken },
  authorize: { handler: handleAuthorize },
  blob: { handler: handleBlobEndpoint },
  // Public resources an installed `outbound` capability reads (#4841): up to
  // six hops of 10 s each, then the body.
  // Each request may hold up to 20 MB of body (OUTBOUND_MAX_BYTES), so an
  // instance gets the memory for its worst case: 16 at once is 320 MB of
  // bodies in 1 GiB, where the defaults (80 in 256 MiB) could not (#4880).
  outbound: { handler: handleOutbound, timeoutSeconds: 90, memory: '1GiB', concurrency: 16 },
  // Sign-in with an emailed code, for apps in a native shell (#4840).
  signin: { handler: handleSignin },
  // Installed stored procedures (D30): the first piece of the universal
  // stored-ajs endpoint. Apple's OCSP check can take seconds.
  // A procedure holding an outbound capability reads a whole feed (up to
  // FEED_READ_MAX_BYTES, decoded), so an instance gets outbound's memory for
  // its worst case (D32).
  run: { handler: lazyRun, timeoutSeconds: 60, memory: '1GiB', concurrency: 16 },
  // Link previews (D32): the site's page with a preview a procedure describes.
  // The same worst case as run, answered within PREVIEW_TIMEOUT_MS.
  preview: { handler: lazyPreview, timeoutSeconds: 30, memory: '1GiB', concurrency: 16 },
  // Game rooms (D26); their sockets are the host's (adapters/bun/rooms-socket.ts).
  room: { handler: handleRoom },
  // A proofread rewrites the whole post; a long one takes Gemini over a minute.
  gen: { handler: handleGen, secrets: GEN_SECRETS, timeoutSeconds: 300 },
} satisfies Record<string, Endpoint>
