/**
# access controls for /doc endpoint

`/doc` provides fine-grained access controls and centralized validation via
a `CollectionConfig` structure assigned to the `COLLECTIONS` map.

All properties of a config are optional, and the absence of a config means
no records from the collection will be available.

```
import { COLLECTIONS } from './collections'
import { ROLES } from './roles'
import { ALL } from './access'

COLLECTIONS.post = {
  unique: ['title', 'path'],
  validate: async(post, userRoles) => {
    if (!post.content.trim()) {
      return new Error('this post has no content')
    }
    return post
  },
  access: {
    [ROLES.public]: {
      read: async (post) => {
        if (!post.tags.includes('published')) {
          return new Error('this post has not been published yet')
        }

        return post
      },
      list: async (post) => post.tags.includes('published') ? post : undefined
    },
    [ROLES.admin]: {
      read: ALL,
      write: ALL,
    }
  }
}
```

## `validate: async(data: any, userRoles: UserRoles) => Promise<any | Error>`

You can provide a validation function that processes a record before it is
stored in the database (including making changes to it) and also rejects invalid
records (by returning an error).

## `unique: string[]`

This is a list of fields that should have unique (`string` or `number`) values
in any record. This will be checked **after** validation (so a validation function
can create the unique values if so desired).

## `schema: SchemaBuilder`

Optional tosijs-schema definition for automatic validation. When provided,
documents will be validated against the schema before the custom `validate()`
function runs (if any).

```
import { PageSchema } from '../shared/page'

COLLECTIONS.page = {
  schema: PageSchema,
  // ... other config
}
```

Schema validation provides:
- Type checking for all fields
- Constraint enforcement (min, max, pattern, etc.)
- Detailed error messages with paths

## `cacheLatencySeconds: number`

Optional TTL (time-to-live) for caching document reads. When set, documents from
this collection will be cached in memory for the specified number of seconds.

```
COLLECTIONS.config = {
  cacheLatencySeconds: 300, // Cache for 5 minutes
  ...
}
```

Use this for documents that:
- Are read frequently (e.g., config, settings)
- Change infrequently
- Can tolerate some staleness

Note: Cache is per Cloud Function instance and cleared on cold starts.

## `access: { [key: string]: AccessConfig }`

This controls access to records in a collection. The `key` ROLES.public defines
access for anyone.

The `access` map should define roles in order of *increasing privilege* (i.e.
from most-restricted, such as `public` access through to `admin`, `superuser`,
and `owner` etc.)

```
export interface AccessConfig {
  read?: typeof ALL | FieldAccessMap | AccessFilterFunc
  write?: typeof ALL | FieldAccessMap | AccessFilterFunc
  list?: typeof ALL | FieldAccessMap | AccessFilterFunc
}
```

### AccessConfig

This determines `read`, `write`, and `list` access to records in the collection
for a given role.

- `ALL` provides full sccess
- `FieldAccessMap` restricts access to the specified fields.
- `AccessFilterFunc` can do whatever it pleases, including returning an `Error`
  (which masks docs from `list` requests and blocks access to specific docs)

## Sub-Collections

You can specify access configuration for nested collections by using the `/` syntax
for sub-collections.

E.g. this specifies rules for any `comment` subcollection of a specific `post`.

```
COLLECTIONS['post/comment'] = {
  ...
}
```

*/

import { ROLES, UserRoles } from './roles.js'
import { caveatsAllow } from '../auth/caveats.js'
import { log } from '../log.js'
import type { Base } from 'tosijs-schema'

/**
 * Where this module reports refusals: the logger port (`log.ts`) by default,
 * which the deployed functions point at Cloud Logging. Still injectable on its
 * own, so a test can capture refusals without replacing the global sink.
 */
export interface AccessLogger {
  error: (message: string) => void
}

let accessLogger: AccessLogger = log

export const setAccessLogger = (logger: AccessLogger): void => {
  accessLogger = logger
}

export const ALL = Symbol('ALL')

export type REST_METHOD = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'LIST'

export interface FieldAccessMap {
  [key: string]: typeof ALL | any
}

export type AccessFilterFunc = (
  data: any,
  userRoles: UserRoles
) => Promise<Error | any>

export interface AccessConfig {
  read?: typeof ALL | FieldAccessMap | AccessFilterFunc
  /**
   * WRITE ONLY SUPPORTS `ALL` TODAY.
   *
   * The union is wider than the enforcement: `doc.ts`'s write branch tests this
   * for truthiness only, so a field map or predicate here reads as a restriction
   * and behaves as unrestricted write (review F1). `getMethodAccess` therefore
   * DENIES any non-`ALL` write config and logs an error, rather than
   * approximating a restriction it cannot honour.
   *
   * To restrict what a role may write, use `write: ALL` plus a `validate`
   * transform that rejects or normalises the fields in question — that path is
   * enforced and tested.
   */
  write?: typeof ALL | FieldAccessMap | AccessFilterFunc
  list?: typeof ALL | FieldAccessMap | AccessFilterFunc
}

/**
 * What a committed write changed, for post-commit side effects that must know
 * the BEFORE state as well as the after (render on store, D23: unpublishing a
 * post must delete its stored page; renaming one must move it). `before` is
 * undefined for a create, `after` undefined for a delete.
 */
export interface WriteChange {
  path: string
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}

export interface CollectionConfig {
  /**
   * Assign a monotonic per-collection `_seq` on commit (#14). HOST-enforced:
   * the endpoint assigns it inside its commit transaction; the kernel's write
   * pipeline does not read this field, so setting it on a config the kernel
   * alone runs does nothing. (Manifest: `envelope.seq`.)
   *
   * Opt-in, because a total order SERIALISES writes to the collection — that
   * is what "total order" means, not a Firestore quirk — and a collection that
   * nobody replicates should not pay for one. Timestamps stay automatic and
   * free for every collection; a sequence is a choice.
   */
  seq?: boolean

  /**
   * Refuse any write the endpoint cannot attribute to a principal (#18).
   *
   * Opt-in. A collection that grants `public` write and does not set this
   * accepts anonymous documents, which is occasionally what somebody means —
   * it should just be a decision rather than a default.
   */
  requireAttribution?: boolean

  /**
   * A stored document may never change (#25).
   *
   * Re-writing an existing document with the same content is a no-op — the
   * retry of a torn commit, which must keep working. Re-writing it with
   * DIFFERENT content is refused, and in a batch the whole commit with it.
   * Never a replace, and so never a new `_seq`.
   *
   * This is what makes a sequenced collection a LOG rather than a table with a
   * cursor. Without it an upsert replaces the document and assigns a fresh
   * `_seq`, so a replica that already folded it sees the same id twice at two
   * positions in the total order — silently. `seq` alone promises an order;
   * only this promises that the order is not rewritten.
   *
   * Deletes are refused too: delete-then-recreate would land the same id at a
   * fresh `_seq`. Removal is the owner acting on the datastore.
   *
   * Opt-in, like `seq`: most collections are tables and are meant to be
   * edited. Once declared, an upgrade may not drop it (#22's rule).
   *
   * Enforcement is split: the KERNEL refuses a changed rewrite (given the
   * caller passes a correct `exists`); the HOST refuses deletes, which never
   * reach the write pipeline. (Manifest: top-level `immutable`.)
   */
  immutable?: boolean

  schema?: Base<any> // tosijs-schema for automatic validation
  /**
   * Fields the transform (`validate`, where a manifest's `derive` runs) may
   * fill. The schema's `required` does not bind them in the caller's content;
   * the whole schema is checked again on what the transform returns (#4875).
   */
  derived?: string[]
  unique?: string[]
  tagFields?: string[] // fields that support array-contains queries via tagField=<value> syntax
  validate?: (
    data: any,
    userRoles: UserRoles,
    existing: any
  ) => Promise<Error | any>
  /**
   * Side effects that must happen only once a write has actually landed —
   * cache invalidation, notifications, index maintenance.
   *
   * Separate from `validate` on purpose. `validate` is the write pipeline's
   * transform (UNIVERSAL-ENDPOINT.md §4.1: pure, deterministic, no I/O), and a
   * side effect there fires *before* the commit — so a concurrent reader can
   * observe pre-write state and repopulate a cache that then outlives the write.
   * That is exactly the bug this hook was added to fix (blog cache cleared in
   * `validate`, stale for up to 24h if a read landed in the window).
   *
   * Failures are logged and swallowed: the write has already succeeded, so an
   * afterWrite error must not turn a successful save into a client-visible error.
   */
  afterWrite?: (data: any, userRoles: UserRoles, change?: WriteChange) => Promise<void>
  access?: { [key: string]: AccessConfig | undefined }
  cacheLatencySeconds?: number // TTL cache for reads; cached data may be stale up to this many seconds
  /**
   * Present on a STORAGE AREA (#1136): a collection whose documents describe
   * files. Its access rules are the collection's; these are its limits. See
   * collections/blob.ts.
   */
  blob?: { maxBytes: number; contentTypes?: string[] }
}

export interface CollectionMap {
  [key: string]: CollectionConfig
}

/**
 * Roles allowed to see *why* a request was denied. Everyone else gets an opaque
 * "not found", because a 403 confirms the resource exists.
 *
 * Shared by `/doc` and `/docs` so the two cannot drift: `/doc` was made opaque
 * while `/docs` still answered 403, which meant listing a protected collection
 * disclosed the very existence that reading it was careful to hide.
 */
export const PRIVILEGED_ROLES: readonly string[] = [
  ROLES.admin,
  ROLES.developer,
  ROLES.owner,
]

export const hasPrivilegedRole = (userRoles: UserRoles): boolean =>
  userRoles.roles.some((role) => PRIVILEGED_ROLES.includes(role))

/** The status to actually send: the real one for privileged callers, else 404. */
export const opaqueStatus = (userRoles: UserRoles, status: number): number =>
  hasPrivilegedRole(userRoles) ? status : 404

export const accessMap = {
  GET: 'read',
  POST: 'write',
  PUT: 'write',
  PATCH: 'write',
  DELETE: 'write',
  LIST: 'list',
}

export const collectionPath = (path: string): string => {
  const pathParts = path.split('/')

  return pathParts.filter((_, index) => index % 2 === 0).join('/')
}

/**
 * The path a document answers to, whatever it was looked up by. A request for
 * `post/path=old-slug` used to report `_path: 'post/path=old-slug'`, and the
 * blog editor saves to `_path`: so after the author changed the slug, the next
 * save looked for the OLD slug and got 404 (2026-10-21). The lookup form is a
 * query; `_path` is an address, so it names the document by id.
 */
export function documentPath(requestPath: string, docId: string): string {
  const parts = requestPath.split('/')
  // Only the final specifier can be a lookup we resolve here; anything else
  // (an id already, or a lookup earlier in the path) is left as asked.
  if (parts.slice(0, -1).some((p) => p.includes('='))) return requestPath
  return [...parts.slice(0, -1), docId].join('/')
}

/**
 * Join the grants a caller holds into one effective grant.
 *
 * ## Why this replaced last-match-wins
 *
 * This used to walk `Object.keys(config.access)` and let the LAST matching role
 * *replace* the running value. Two consequences, both bad:
 *
 *   - **holding more roles could grant less.** If a narrower role sorted after a
 *     broader one, the narrow one won. Nothing in the type system or the config
 *     format said so; it was decided by object literal key order.
 *   - **key order was load-bearing**, so `role.ts` carried a warning comment
 *     explaining that adding a less-privileged entry *below* `owner` would
 *     silently reduce an owner's access. Configs were correct only by
 *     convention — every one of them happens to list the privileged role last.
 *
 * That convention cannot survive install manifests (tosijs-platform#5), where
 * the access map is generated from JSON and key order arrives from a file
 * nobody thinks of as ordered. So precedence becomes a **lattice join**:
 * order-independent by construction, per ROADMAP §"The access lattice" (D5).
 *
 * ## The lattice
 *
 * `ALL` is the top element: `join(ALL, anything) === ALL`.
 *
 * | grant kind            | join rule                                    |
 * |-----------------------|----------------------------------------------|
 * | `ALL`                 | absorbing — wins outright                    |
 * | `FieldAccessMap`      | **union** of permitted fields                |
 * | `AccessFilterFunc`    | **OR** — any predicate that permits, permits  |
 *
 * ## The mixed case
 *
 * A predicate and a field map together are not cleanly comparable, because
 * `AccessFilterFunc` currently conflates two axes that D5 separates: row
 * VISIBILITY (a boolean) and field PROJECTION (a schema). Until that split
 * lands, mixed grants resolve most-permissively and deterministically: try the
 * predicates first (OR); if one permits, its result stands, since a production
 * predicate returns the row unchanged and that is strictly wider than any field
 * map. If none permits, fall back to the union of the field maps, so a field map
 * still grants on its own.
 *
 * This case does not arise in any shipped config — every production predicate is
 * paired only with `ALL` — but it is reachable from a manifest, so it is defined
 * rather than left to chance.
 */
export const joinAccess = (
  grants: Array<typeof ALL | FieldAccessMap | AccessFilterFunc>
): typeof ALL | FieldAccessMap | AccessFilterFunc | undefined => {
  if (grants.length === 0) return undefined
  if (grants.length === 1) return grants[0]

  // `ALL` is absorbing. Checked first so the common case is cheap and no
  // strainer is ever built when one is not needed.
  if (grants.some((g) => g === ALL)) return ALL

  const funcs = grants.filter(
    (g) => typeof g === 'function'
  ) as AccessFilterFunc[]
  const maps = grants.filter(
    (g) => typeof g === 'object' && g !== null
  ) as FieldAccessMap[]

  const unionOfMaps = (): FieldAccessMap | undefined => {
    if (!maps.length) return undefined
    const union: FieldAccessMap = {}
    for (const map of maps) {
      for (const key of Object.keys(map)) {
        // A field permitted by ANY held role is permitted. `ALL` on a field is
        // the top of that field's own little lattice.
        if (union[key] !== ALL) union[key] = map[key]
      }
    }
    return union
  }

  if (!funcs.length) return unionOfMaps()

  const fallback = unionOfMaps()
  return async (data: any, userRoles?: any): Promise<any> => {
    let lastError: unknown
    for (const fn of funcs) {
      const result = await fn(data, userRoles)
      // A predicate signals denial with an Error (or nothing); anything else is
      // a grant. First grant wins — they are ORed, so one suffices.
      if (!(result instanceof Error) && result !== undefined) return result
      lastError = result
    }
    if (fallback) {
      const filtered: { [key: string]: any } = { _path: data?._path }
      for (const key of Object.keys(fallback)) {
        if (fallback[key] === ALL) filtered[key] = data[key]
      }
      return filtered
    }
    return lastError instanceof Error
      ? lastError
      : new Error('access denied')
  }
}

/**
 * A RESTRICTED write grant (#4449): the caller may write a document only when
 * `visible` holds, for them, on the stored row (if there is one) AND on the
 * row they would store, and the content they would store satisfies `accept`.
 *
 * Compiled from a manifest's `write: {visible, accept}` and carried on the
 * grant function under `WRITE_GUARD`. `getMethodAccess` still sees a plain
 * function there and refuses the write (F1), so every caller that has not
 * learned to enforce a guard stays closed; only the write pipeline, through
 * `getWriteAccess`, honours it.
 */
export const WRITE_GUARD = Symbol('writeGuard')

export interface WriteGuard {
  visible: (row: Record<string, unknown>, who: UserRoles) => boolean
  accept: Record<string, unknown>
}

/**
 * Who may write here: `ALL`, the restricted grants the caller holds (any ONE
 * of which must admit the write, per D5's OR across roles), or nothing.
 *
 * A field map or hand-written predicate on `write` grants nothing here, as in
 * `getMethodAccess`: the write path cannot enforce it.
 */
export const getWriteAccess = (
  collections: CollectionMap,
  collectionPath: string,
  method: REST_METHOD,
  userRoles: UserRoles
): typeof ALL | WriteGuard[] | undefined => {
  const config = collections[collectionPath]
  if (!config || !config.access) return undefined
  if (accessMap[method] !== 'write') return undefined
  // Token caveats first, exactly as getMethodAccess (B2, #6).
  if (userRoles.token && !caveatsAllow(userRoles.token, method, collectionPath)) {
    return undefined
  }
  const grants: Array<typeof ALL | FieldAccessMap | AccessFilterFunc> = []
  const publicGrant = config.access[ROLES.public]?.write
  if (publicGrant !== undefined) grants.push(publicGrant)
  for (const role of Object.keys(config.access)) {
    if (role === ROLES.public) continue
    if (!userRoles.roles.includes(role as keyof typeof ROLES)) continue
    const grant = config.access[role]?.write
    if (grant !== undefined) grants.push(grant)
  }
  if (grants.some((g) => g === ALL)) return ALL
  const guards = grants
    .map((g) => (typeof g === 'function' ? (g as { [WRITE_GUARD]?: WriteGuard })[WRITE_GUARD] : undefined))
    .filter((g): g is WriteGuard => g !== undefined)
  return guards.length ? guards : undefined
}

export const getMethodAccess = (
  collections: CollectionMap,
  collectionPath: string,
  method: REST_METHOD,
  userRoles: UserRoles,
  filterFields: string[] | false = false
): typeof ALL | AccessFilterFunc | undefined => {
  const config = collections[collectionPath]

  if (!config || !config.access) {
    return undefined
  }

  const accessType = accessMap[method] as 'read' | 'write' | 'list' | undefined

  if (accessType === undefined) {
    return undefined
  }

  // Token caveats, FIRST — before any grant is collected (B2, #6).
  //
  // Here rather than in each endpoint because this is the one function every
  // authorization already goes through. Checking it per endpoint would be a
  // list that has to stay complete forever, and forgetting one entry means a
  // token reaching somewhere it was explicitly scoped out of.
  //
  // Undefined, not an error: a caveat miss is indistinguishable from "no such
  // collection", which is what the caller of a scoped credential should see.
  if (userRoles.token && !caveatsAllow(userRoles.token, method, collectionPath)) {
    return undefined
  }

  // Collect every grant that applies to this caller: `public` always, plus each
  // role they hold. A SET of grants, not a sequence — which is the whole point,
  // see joinAccess.
  const grants: Array<typeof ALL | FieldAccessMap | AccessFilterFunc> = []
  const publicGrant = config.access[ROLES.public]?.[accessType]
  if (publicGrant !== undefined) grants.push(publicGrant)
  for (const role of Object.keys(config.access)) {
    if (role === ROLES.public) continue
    if (!userRoles.roles.includes(role as keyof typeof ROLES)) continue
    const grant = config.access[role]?.[accessType]
    if (grant !== undefined) grants.push(grant)
  }

  let access = joinAccess(grants)

  // FAIL CLOSED on a write restriction we do not actually enforce (review F1).
  //
  // `AccessConfig.write` is typed and documented as `ALL | FieldAccessMap |
  // AccessFilterFunc`, and this function faithfully builds a strainer for the
  // non-ALL forms — but `doc.ts`'s write branch only tests the result for
  // truthiness and never applies it. So `write: { title: ALL }` read as a
  // restriction and behaved as unrestricted write to every field. Latent today
  // only because every shipped config uses `write: ALL`.
  //
  // Denying is the right resolution rather than implementing the strainer: a
  // write-side field filter would have to SILENTLY DROP fields the author
  // submitted, which is the data-loss shape this codebase keeps finding. A
  // restriction we cannot honour must refuse the write, loudly, not approximate it.
  if (accessType === 'write' && access !== undefined && access !== ALL) {
    accessLogger.error(
      `access config for "${collectionPath}" restricts write access, and this ` +
        'caller asked getMethodAccess, which cannot enforce it. Denying the ' +
        'write. A manifest restricted write grant is enforced only through ' +
        'getWriteAccess and the write pipeline (#4449); a field map or ' +
        'hand-written predicate is enforced nowhere: use `write: ALL` plus a ' +
        '`validate` transform.'
    )
    return undefined
  }

  if (filterFields) {
    if (access === ALL) {
      access = filterFields.reduce((map, key) => {
        map[key] = ALL
        return map
      }, {} as FieldAccessMap)
    } else if (typeof access === 'object') {
      // Intersect the role's field map with the requested fields. Build a new
      // object so we never mutate the shared COLLECTIONS config.
      const current = access as FieldAccessMap
      access = Object.keys(current).reduce((map, key) => {
        if (filterFields.includes(key)) {
          map[key] = current[key]
        }
        return map
      }, {} as FieldAccessMap)
    }
  }

  if (typeof access === 'object') {
    const _access = access as FieldAccessMap
    return async (data: any): Promise<any> => {
      const { _path } = data
      const filtered: { [key: string]: any } = { _path }
      for (const key of Object.keys(_access)) {
        if (_access[key] === ALL) {
          filtered[key] = data[key]
        }
      }
      return filtered
    }
  } else {
    return access
  }
}
