/**
 * service-compris — the decision layer of the tosijs service platform.
 *
 * *Service compris*: service included. Also — compris — **understood**, which is
 * the more load-bearing reading. What you get here is the part of a backend that
 * decides things, with no I/O, no vendor, and no environment: given a principal,
 * a collection config, and a proposed write, what should happen?
 *
 * ## Scope — read this before depending on it
 *
 * This is **the decision kernel, not a server.** It does not talk to a database,
 * serve HTTP, or authenticate anyone. Those live in the deployable platform
 * (this repository's `functions/`), which runs production hosts — tosijs-virta's
 * and loewald.com's — on exactly this kernel. What is here is the pure part:
 *
 * - **the write pipeline** — existence guards, PUT/PATCH semantics, provenance
 *   (`_created`, `_modified`, `_by`) stamped through an injected clock and the
 *   caller's roles, envelope stripping, the no-op check, `requireAttribution`,
 *   `immutable` (given a correct `exists`), and uniqueness through an injected
 *   privileged read. Returns a typed outcome; the caller commits.
 * - **the access model** — grants across a collection's access map JOINED as a
 *   lattice (holding more roles never grants less; key order is irrelevant),
 *   field-map straining, capability-token caveats that narrow every grant, and a
 *   fail-closed rule for write restrictions the write path cannot enforce.
 * - **roles** — the role vocabulary and the `UserRoles` shape.
 * - **storage areas** (0.3.0) — the decisions behind `/blob`: whether a caller
 *   may read (public, signed, or refused), upload, delete or move a file; path
 *   and content-type rules; the file-metadata schema. The host measures the
 *   bytes and moves them; these decide.
 *
 * Some `CollectionConfig` fields are for the HOST, not the kernel: `seq` is
 * assigned by the host inside its commit transaction; `afterWrite` runs after
 * the host commits. The kernel carries them so one config describes a
 * collection.
 *
 * Everything is dependency-injected, so it runs in a test with no emulator, no
 * network and no clock.
 *
 * ## Stability (0.2.x to 0.8.x)
 *
 * Settled, and changed within 0.2.x only to fix bugs: the exports below, the
 * `WriteOutcome` shape and its rejection reasons, the lattice-join semantics of
 * `getMethodAccess`, and the role vocabulary. A NEW rejection reason is a minor
 * release — it breaks exhaustive `switch`es, so it will be announced.
 *
 * 0.5.0 added one: `forbidden`, returned only when the caller passes the new,
 * provisional `guards` input (`WriteGuard[]`: restricted write grants, which
 * the platform's host builds with its own `getWriteAccess`, not exported yet).
 * Code that passes no `guards` never receives it. 0.6.0 changed nothing here.
 * 0.7.0 adds an optional `path` to `WritePipelineInput` (the document's
 * address): an `_id` visibility rule reads the row's id from it, so pass it
 * with any guard that compares `_id`. 0.8.0 adds an optional `derived` to
 * `CollectionConfig`: the fields its transform fills are not required of the
 * caller, and the whole schema is checked again after the transform.
 *
 * New in 0.3.0 and still provisional through 0.4.x: the storage-area
 * decisions. Their wire behaviour (BETA.md "Store files") is settled; the
 * function shapes may still move. `service-compris/assets` (D28) is new in
 * 0.4.0 and provisional.
 *
 * Still provisional, and each will change this API when it lands:
 * `isWriteAllowed` (the monotonicity property depends on it) and schema-valued
 * field permissions (D5). Upgrading from 0.1.x: see the CHANGELOG's 0.2.0 entry.
 *
 * @packageDocumentation
 */

export {
  runWritePipeline,
  isUnchanged,
  stripEnvelope,
  ENVELOPE_FIELDS,
  STAMPED_FIELDS,
  type WriteMethod,
  type WriteOutcome,
  type WritePipelineDeps,
  type WritePipelineInput,
} from '../functions/src/collections/write-pipeline.js'

export {
  ALL,
  accessMap,
  collectionPath,
  getMethodAccess,
  setAccessLogger,
  type AccessConfig,
  type AccessFilterFunc,
  type AccessLogger,
  type CollectionConfig,
  type CollectionMap,
  type FieldAccessMap,
  type REST_METHOD,
  type WriteGuard,
} from '../functions/src/collections/access.js'

export {
  ROLES,
  anonymousUser,
  principalIdentity,
  type Role,
  type RoleName,
  type TokenContext,
  type UserContact,
  type UserRoles,
} from '../functions/src/collections/roles.js'

/**
 * D35's trusted caller: only it is told which rule refused, which role is
 * needed, or what failed inside. It replaces 0.8's `hasPrivilegedRole`,
 * `opaqueStatus` and `PRIVILEGED_ROLES`. It says no to everyone until the
 * platform can see how a request signed in (#5030).
 */
export { isTrusted } from '../functions/src/collections/trusted.js'

export {
  BLOB_META_SCHEMA,
  MAX_BLOB_PATH,
  SIGNED_TTL_SECONDS,
  blobDocId,
  blobLimitsProblems,
  blobPathFromDocId,
  contentTypeAllowed,
  decideDelete,
  decideMove,
  decidePut,
  decideRead,
  isBlobStore,
  isPublicArea,
  validateBlobPath,
  type BlobLimits,
  type BlobMeta,
  type BlobRefusal,
  type DeleteDecision,
  type PutDecision,
  type PutRequest,
  type ReadDecision,
} from '../functions/src/collections/blob.js'
