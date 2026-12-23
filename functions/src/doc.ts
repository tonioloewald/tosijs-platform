/**
# /doc endpoint

## parameters
- `p` (path) is the document path, `collection/id` or `collection/field=value`;
  `collection/@me` is the document whose id is the caller's person's (own-path.ts)
- `data` is the document (or patch)

## methods
- `GET` obtains the current version of the document at `p`
- `POST` | `PUT` | `PATCH` creates or updates the document at `p` with `data`
- `DELETE` removes the document at `p`
*/

import type { Handler, HttpRequest } from './http'
import compression from 'compression'

import { log } from './log'
import {
  optionsResponse,
  getUserRoles,
  AuthenticatedRequest,
} from './utilities'
import { Response } from 'express'
import {
  collectionPath,
  documentPath,
  getMethodAccess,
  getWriteAccess,
  REST_METHOD,
  ALL,
} from './collections/access'
import { isTrusted } from './collections/trusted'
import { collectionsFor } from './install/installed'
import { ROLE_COLLECTION, UserRoles } from './collections/roles'
import {
  runWritePipeline,
  type WriteMethod,
} from './collections/write-pipeline'
import { dataStore, storeFor, onDataStoreChange } from './datastore'
export { storeFor }
import {
  denyOpaquely,
  fail,
  notFound,
  noStore,
  oneAnswerIfUnsigned,
  rejectionStatus,
  type RejectionReason,
} from './errors'
import { commitTransactionally, type CommitOutcome } from './commit'
import { withPerson } from './persons'
import { ownPath } from './own-path'
import { refusedAct } from './requirements'
import { isDocumentTooLarge, refusalMessage, tooLarge } from './collections/document-size'

// Schema validation moved into `runWritePipeline` at the 2026-09-16 cutover —
// including the `strict: true` flag that stops tosijs-schema stride-sampling
// long arrays. See the note on that call in write-pipeline.ts.

const compressResponse = compression()

// TTL cache for documents with cacheLatencySeconds configured
// Uses LRU eviction with a max size to prevent unbounded memory growth.
//
// It holds the STORED document, before any grant has filtered it, and every
// read applies the caller's own grant to it. It used to hold the filtered
// result, keyed by path alone, and hand it to the next caller with any grant:
// whoever read first decided what everyone saw for the TTL (an editor's draft
// to the public, one account's rows to another, #4449). Latent until then
// because every cached collection granted only ALL.
interface CacheEntry {
  data: Record<string, unknown>
  _path: string
  expiry: number
  lastAccess: number
}

const MAX_CACHE_ENTRIES = 100 // Max cached documents per function instance
const docCache = new Map<string, CacheEntry>()
// Keyed by path alone, so a replaced datastore must empty it.
onDataStoreChange(() => docCache.clear())

// Evict oldest entries when cache is full (LRU)
function evictOldestCacheEntries(): void {
  if (docCache.size <= MAX_CACHE_ENTRIES) return

  // Sort by lastAccess and remove oldest entries
  const entries = Array.from(docCache.entries())
  entries.sort((a, b) => a[1].lastAccess - b[1].lastAccess)

  // Remove oldest 20% to avoid frequent evictions
  const removeCount = Math.ceil(MAX_CACHE_ENTRIES * 0.2)
  for (let i = 0; i < removeCount && i < entries.length; i++) {
    docCache.delete(entries[i][0])
  }
}

export type DocResult =
  | { ok: true; data: any }
  | { ok: false; reason: string; status: number }

/**
 * getDoc's refusal or failure: 'not found' and a 404, like a missing
 * document, unless the caller is trusted (D35, `isTrusted`), who is told the
 * real status and why.
 */
const opaqueError = (
  userRoles: UserRoles,
  reason: string,
  status: number
): DocResult =>
  isTrusted(userRoles)
    ? { ok: false, reason, status }
    : { ok: false, reason: 'not found', status: 404 }

export const getDoc = async (
  req: AuthenticatedRequest,
  res: Response,
  path: string,
  /**
   * `noCache`: read through to Firestore, and do not populate the per-instance
   * cache. Render on store needs it: that cache is never invalidated by writes,
   * so a recompute right after a write could read (and store) pre-write data.
   */
  opts: { noCache?: boolean } = {}
): Promise<DocResult> => {
  const userRoles = await getUserRoles(req)

  try {
    const _collectionPath = collectionPath(path)
    const collections = await collectionsFor(_collectionPath)
    const config = collections[_collectionPath]
    const access = getMethodAccess(
      collections,
      _collectionPath,
      req.method as REST_METHOD,
      userRoles
    )

    if (!access) {
      return opaqueError(userRoles, 'access denied', 403)
    }

    // Check cache if cacheLatencySeconds is configured
    const cacheSeconds = opts.noCache ? undefined : config?.cacheLatencySeconds
    let stored: { data: Record<string, unknown>; _path: string } | undefined
    if (cacheSeconds) {
      const cached = docCache.get(path)
      if (cached && cached.expiry > Date.now()) {
        // Update last access time for LRU
        cached.lastAccess = Date.now()
        stored = cached
      }
    }

    if (!stored) {
      const store = storeFor(collections)
      const canonicalPath = await store.resolve(path)
      if (canonicalPath instanceof Error) {
        return opaqueError(userRoles, canonicalPath.message, 404)
      }

      const doc = await store.get(canonicalPath)
      if (!doc.exists) {
        return { ok: false, reason: 'not found', status: 404 }
      }
      stored = {
        data: (doc.data ?? {}) as Record<string, unknown>,
        _path: documentPath(path, canonicalPath.split('/').pop() as string),
      }

      // Store in cache if cacheLatencySeconds is configured: the STORED
      // document, which each read then filters for its own caller.
      if (cacheSeconds) {
        evictOldestCacheEntries()
        const now = Date.now()
        docCache.set(path, { ...stored, expiry: now + cacheSeconds * 1000, lastAccess: now })
      }
    }

    const { _path } = stored
    let data: Record<string, unknown> = stored.data
    if (access === ALL) {
      data = { ...data, _path }
    } else if (typeof access === 'function') {
      // A copy, so no filter can change what the cache hands the next caller.
      // A copy, with the document's address, which a rule naming `_id` reads (#4790).
      const filtered = await access({ ...data, _path }, userRoles)
      // A filter refuses with an Error or with nothing (as joinAccess reads it).
      if (filtered instanceof Error || filtered == null) {
        return opaqueError(userRoles, filtered instanceof Error ? filtered.message : 'refused', 403)
      }
      data = { ...filtered, _path }
    }

    return { ok: true, data }
  } catch (error) {
    log.error(`getDoc ${path} failed:`, error)
    return opaqueError(userRoles, 'internal error', 500)
  }
}

// Legacy wrapper for backwards compatibility - returns data or undefined
export const getDocData = async (
  req: AuthenticatedRequest,
  res: Response,
  path: string
): Promise<Record<string, unknown> | undefined> => {
  const result = await getDoc(req, res, path)
  return result.ok ? result.data : undefined
}

export const handleDoc: Handler = async (req, res) => {
  // A platform API response is about the caller who asked — never shared
  // by a CDN (#27). Set FIRST, so it also covers an uncaught throw and the
  // rate-limit / method refusals inside optionsResponse. A handler that is
  // genuinely public may override it.
  noStore(res)
  if (optionsResponse(req, res, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])) {
    return
  }
  const userRoles = await getUserRoles(req)
  // D35 (#5064): an unsigned caller's every failure below is the one 404,
  // whatever it was. A signed-in caller gets what it can act on.
  oneAnswerIfUnsigned(res, userRoles)
  try {
    await answerDoc(req, res, userRoles)
  } catch (e) {
    log.error(`/doc ${req.method} failed:`, e)
    if (!res.headersSent) fail(res, 500, 'internal', 'internal error')
  }
}

const answerDoc = async (
  req: HttpRequest,
  res: Response,
  asked: UserRoles
): Promise<void> => {
  let userRoles = asked
  const path = req.method.match(/GET|DELETE/) ? req.query.p : req.body.p

  if (!path) {
    fail(res, 400, 'bad-request', 'missing path')
    return
  }

  const pathParts = path.split('/')

  if (pathParts.length % 2 !== 0) {
    fail(res, 400, 'bad-request', 'bad path')
    return
  }

  const _collectionPath = collectionPath(path)
  const collections = await collectionsFor(_collectionPath)
  const config = collections[_collectionPath]

  if (!config) {
    notFound(res)
    return
  }

  // A write asks getWriteAccess, which also knows restricted write grants
  // (#4449); everything else asks getMethodAccess. For a write, `access` is
  // ALL or nothing, as before, and `guards` carries the restricted grants the
  // write pipeline enforces.
  const isWrite = req.method !== 'GET'
  const writeAccess = isWrite
    ? getWriteAccess(collections, _collectionPath, req.method as REST_METHOD, userRoles)
    : undefined
  const access = isWrite
    ? writeAccess === ALL
      ? ALL
      : undefined
    : getMethodAccess(collections, _collectionPath, req.method as REST_METHOD, userRoles)
  const guards = Array.isArray(writeAccess) ? writeAccess : undefined

  if (!access && !guards) {
    // Opaque denial: a 404, so a protected resource is indistinguishable from
    // a missing one (matches getDoc/opaqueError). Only a trusted caller sees
    // the real 403 (D35).
    denyOpaquely(res, userRoles)
    return
  }

  // Past the gate: their own roles reach this, so naming what it needs tells
  // them nothing about who holds one (D34, #5037).
  if (isWrite && _collectionPath === ROLE_COLLECTION && refusedAct(res, 'assign-roles', userRoles)) return

  // SUBSTRATE PORT (tosijs-platform#7): mutations go through `Store`, not
  // Firestore. `resolve` canonicalizes `collection/field=value` to
  // `collection/id` once, so the round-trip count is unchanged and every later
  // call takes an unambiguous path.
  //
  // GET reads through the same store (its second `getRef` used to repeat the
  // `field=value` query that `resolve` had just answered).
  const store = storeFor(collections)
  // `@me` becomes the caller's person id here, past the access gate: a write
  // may make the person (own-path.ts).
  const own = await ownPath(dataStore, path, config, userRoles, { write: isWrite && req.method !== 'DELETE' })
  if (!own) {
    notFound(res)
    return
  }
  userRoles = own.caller
  const canonicalPath = await store.resolve(own.path)
  if (canonicalPath instanceof Error) {
    notFound(res)
    return
  }
  const doc = await store.get(canonicalPath)

  switch (req.method) {
    case 'GET':
      if (doc.exists) {
        let data = doc.data as Record<string, unknown> | undefined
        // The document's own path, never the lookup (see documentPath).
        if (access === ALL) {
          data = { ...data, _path: canonicalPath }
        } else if (typeof access === 'function') {
          const filtered = await access({ ...data, _path: canonicalPath }, userRoles)
          // A refusal is a refusal. Spreading it answered 200 with just
          // `{_path}` (an Error has no enumerable fields), so a document the
          // caller may not see was confirmed to exist (#4449).
          if (filtered instanceof Error || filtered == null) {
            denyOpaquely(res, userRoles)
            return
          }
          data = { ...filtered, _path: canonicalPath }
        }
        compressResponse(req, res, () => {
          res.json(data)
        })
        // this is exhaustive!
      } else {
        notFound(res)
      }
      return

    case 'DELETE': {
      // With a restricted grant, only a row the caller could see may go.
      const mayDelete =
        doc.exists &&
        (access === ALL || (guards?.some((g) => g.visible({ ...(doc.data ?? {}), _path: canonicalPath }, userRoles)) ?? false))
      if (mayDelete && config.blob) {
        // Deleting the metadata alone would orphan the file's bytes (#1136).
        fail(res, 403, 'refused', 'files in a storage area are deleted through /blob')
      } else if (mayDelete && config.immutable) {
        // An immutable collection refuses deletes too (0.2.0-beta.3 review,
        // M3). Refusing only rewrites would leave delete-then-recreate, which
        // lands the same id with a FRESH `_seq` — exactly the re-sequencing
        // `immutable` exists to prevent — and a replica never hears about a
        // delete through `since=` anyway. Removal (a legal takedown, say) is
        // an owner acting on the datastore, not a request through `/doc`.
        // Reached only after the access gate, so naming the reason discloses
        // nothing the caller could not already learn.
        fail(
          res,
          409,
          'immutable',
          'this collection is immutable: a stored document cannot be deleted'
        )
      } else if (mayDelete) {
        try {
          const deleted = doc.data as Record<string, unknown>
          await store.delete(canonicalPath)
          // A delete mutates the collection exactly as a write does, so it must
          // invalidate the same caches. Omitting this was the original bug's twin:
          // edits were fixed while deleting a post still served it for up to 24h.
          if (config.afterWrite) {
            try {
              await config.afterWrite(deleted, userRoles, { path: canonicalPath, before: deleted })
            } catch (e) {
              log.warn(`afterWrite failed for ${path}:`, e)
            }
          }
          res.status(200).send('')
        } catch (e) {
          log.error(`Error deleting ${path}:`, e)
          fail(res, 500, 'internal', 'delete failed')
        }
      } else {
        // Opaque unless the caller is trusted (D35); the path is not echoed
        // back either way.
        denyOpaquely(res, userRoles, { status: 403, error: 'missing', message: 'no such document' })
      }
      break
    }
    case 'POST':
    case 'PUT':
    case 'PATCH': {
      // CUT OVER to the extracted pipeline (ROADMAP Phase 1 rung 1, 2026-09-16).
      // The inline sequence that used to live here — existence guards, merge and
      // stamp, envelope strip, schema, validate, unique — is now
      // `runWritePipeline`, which *decides* and returns a typed outcome. This
      // handler still *commits*, and that split is deliberate: everything below
      // the commit (afterWrite, the response) is a side effect of committing and
      // belongs to the caller, not to a pure pipeline.
      //
      // Two things that MUST stay wired, both of which a naive "replace the whole
      // block" cutover drops:
      //   1. `afterWrite` — it is post-commit cache invalidation and it is NOT in
      //      the pipeline (by design). Dropping it makes the blog serve stale
      //      content for up to 24h, the exact bug it was added to fix.
      //   2. `isUnique`'s document identity — see the binding note in
      //      write-pipeline.ts. Self-exclusion is bound HERE; a fresh 2-arg
      //      implementation that ignores `ref` would fail every update.

      // A storage area's documents describe files and are written ONLY by
      // /blob, which stores the bytes first (#1136). A direct write here could
      // make a metadata document with no file behind it.
      if (config.blob) {
        fail(res, 403, 'refused', 'files in a storage area are written through /blob')
        break
      }

      // An IMMUTABLE or SEQUENCED collection commits through the transactional
      // path /docs uses (#1184): existence, the pipeline, uniqueness and the
      // sequence counter are all read INSIDE one transaction. On the path below
      // they are read outside the commit, so two concurrent creates of one new
      // id both saw "missing" and both committed — the second re-sequencing the
      // first, which for a log is corruption.
      // A RESTRICTED write too (#4449): its guard judges the stored row, and
      // read outside the commit that row can change before the write lands
      // (two creates of one id, or a PATCH merging back a row someone just
      // took the caller out of).
      if (config.immutable || config.seq || guards) {
        let outcome: CommitOutcome
        try {
          outcome = await commitTransactionally(
            [
              {
                p: canonicalPath,
                method: req.method as WriteMethod,
                data: req.body.data as Record<string, unknown>,
              },
            ],
            { [_collectionPath]: config },
            userRoles
          )
        } catch (e) {
          log.error(`Error saving ${path}:`, e)
          fail(res, 500, 'internal', 'save failed')
          break
        }
        if (outcome.status === 'refused' && outcome.refusal.reason === 'forbidden') {
          denyOpaquely(res, userRoles)
          break
        }
        if (outcome.status === 'refused') {
          const { refusal } = outcome
          fail(
            res,
            rejectionStatus(refusal.reason as RejectionReason),
            refusal.reason as never,
            refusal.message,
            refusal.details ? { details: refusal.details } : {}
          )
          break
        }
        res
          .status(200)
          .send(
            outcome.out.length === 0
              ? `unchanged ${path}`
              : `${req.method === 'POST' ? 'created' : 'updated'} ${path}`
          )
        break
      }

      const existing = doc.data
      // Single clock reading for the whole request (§4.1: no ambient time).
      const now = new Date().toJSON()
      // A collection that stamps the caller's person makes it first (D34, #5031).
      const writer = config.needsPerson ? await withPerson(dataStore, userRoles) : userRoles

      const outcome = await runWritePipeline(
        {
          method: req.method as WriteMethod,
          body: req.body.data as Record<string, unknown>,
          existing,
          // Explicit, not inferred: Firestore allows an empty document, for
          // which `doc.exists` is true but `existing` has no keys.
          exists: doc.exists,
          path: canonicalPath,
          config,
          userRoles: writer,
          guards,
        },
        {
          now: () => now,
          isUnique: (field, value) =>
            store.isUnique(_collectionPath, field, value, canonicalPath),
        }
      )

      if (outcome.status === 'rejected' && outcome.reason === 'forbidden') {
        denyOpaquely(res, userRoles)
        return
      }
      if (outcome.status === 'rejected') {
        // One status map for /doc and /docs (errors.ts rejectionStatus). These
        // refusals come AFTER the access gate, so for a signed-in caller none
        // is the opaque 404: it already holds write access, and telling it a
        // document exists (or conflicts) is not a disclosure (review F5). An
        // unsigned caller gets the one 404 anyway (D35, oneAnswerIfUnsigned).
        // The pipeline's reason is the stable error code (#20); `schema`
        // carries its details.
        fail(
          res,
          rejectionStatus(outcome.reason),
          outcome.reason,
          outcome.message,
          outcome.details ? { details: outcome.details } : {}
        )
        return
      }

      if (outcome.status === 'noop') {
        // §3: an unchanged body neither writes nor re-stamps. The inline path
        // re-stamped `_modified` on every PUT, so identical re-saves churned
        // provenance and invalidated caches for nothing. No commit means no
        // `afterWrite` — there is nothing to invalidate.
        res.status(200).send(`unchanged ${path}`)
        return
      }

      const data = outcome.data
      // Too big for the store (#5052): what lands, stamps and all, as
      // Firestore counts it. Here rather than in the pipeline, whose rejection
      // reasons are a published contract a patch must not widen.
      const oversized = tooLarge(canonicalPath, data)
      if (oversized) {
        // No size for a PATCH: its total includes stored fields (0.8.1 review, N3).
        const body = (req.body.data ?? {}) as Record<string, unknown>
        fail(res, rejectionStatus('too-large'), 'too-large', refusalMessage(oversized, body, req.method !== 'PATCH'))
        break
      }
      try {
        // (Sequenced and immutable collections never reach here: they commit
        // transactionally above.)
        await store.set(canonicalPath, data)
        // Post-commit side effects (cache invalidation, etc). Deliberately
        // after the write — see CollectionConfig.afterWrite. Failures are
        // logged, never surfaced: the write already succeeded, and turning a
        // saved document into an error response would be a worse lie than a
        // stale cache.
        if (config.afterWrite) {
          try {
            await config.afterWrite(data, userRoles, {
              path: canonicalPath,
              before: doc.exists ? (existing as Record<string, unknown>) : undefined,
              after: data,
            })
          } catch (e) {
            log.warn(`afterWrite failed for ${path}:`, e)
          }
        }
        res
          .status(200)
          .send(`${req.method === 'POST' ? 'created' : 'updated'} ${path}`)
      } catch (e) {
        // The pipeline refuses an oversized document first; a store's own
        // refusal is the same answer, never a 500 (#5052).
        if (isDocumentTooLarge(e)) {
          // Firestore's own refusal, mapped: its words go to the log, not the caller.
          if (e.original !== undefined) log.warn(`Firestore refused ${path} as too large:`, e.original)
          fail(res, rejectionStatus('too-large'), 'too-large', refusalMessage(e, (req.body.data ?? {}) as Record<string, unknown>))
          break
        }
        log.error(`Error saving ${path}:`, e)
        fail(res, 500, 'internal', 'save failed')
      }
      break
    }
    default:
      fail(res, 400, 'bad-request', 'bad request type')
  }
}
