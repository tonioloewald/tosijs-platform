/**
 * Turn a validated manifest into a runnable `CollectionConfig` (A3, #5).
 *
 * This is the step that makes "install is a write, not a deployment" true: the
 * same `COLLECTIONS` shape `/doc` already consumes, produced from JSON at
 * runtime instead of from TypeScript at build time.
 *
 * Compilation is PURE — it takes data and returns config, touching no store and
 * no clock. That means an installed collection can be exercised against
 * `MemoryStore` before it is ever written anywhere, which is what makes install
 * testable rather than merely deployable.
 *
 * ## Only ever compiles what the validator accepted
 *
 * `validateManifest` is the gate. One part of it runs here too, and on
 * purpose: the SHAPE of every grant and visibility rule (`grantShapeProblems`,
 * `validateVisibility`). A manifest installed earlier is compiled from storage
 * without passing today's validator, so a grant it would now refuse must not
 * compile to something that admits: it compiles to a grant that refuses every
 * row (0.5.0 review B2). It is the same check, called from both places, so the
 * two cannot disagree.
 */

import {
  ALL,
  WRITE_GUARD,
  type AccessConfig,
  type CollectionConfig,
  type WriteGuard,
} from '../collections/access'
import { principalIdentity, type UserRoles } from '../collections/roles'
import { deriveOpProblems, grantShapeProblems, validateVisibility } from './manifest'
import { log } from '../log'
import { BLOB_META_SCHEMA } from '../collections/blob'
import type {
  InstalledCollection,
  Manifest,
  Visibility,
  AccessGrant,
  DeriveOp,
} from './manifest'

/**
 * Compile a `Visibility` into the boolean predicate the access engine wants.
 *
 * Returns a plain function over a row. The closed vocabulary exists because
 * `contains` is NOT enforced by tosijs-schema (measured), so the obvious
 * "visibility is a schema" design silently grants everything for exactly the
 * rule `page` and `module` use. See manifest.ts.
 */
export function compileVisibility(
  v: Visibility
): (row: Record<string, unknown>, who?: UserRoles | null) => boolean {
  // A rule the validator would refuse matches nothing (see the header).
  const problems = validateVisibility(v, 'visible')
  if (problems.length) {
    log.warn(`install: a visibility rule matches nothing until fixed: ${problems[0].message}`)
    return () => false
  }
  return compileNode(v)
}

/**
 * `_id` in a rule is the document's own id (#4790), taken from the `_path` the
 * endpoint sets on the row it checks, never from a stored field: a write
 * strips `_id` and `_path` from the body, and the endpoint overwrites `_path`
 * with the document's address. A row with no `_path` has no id, so the rule
 * matches nothing. With it, `{field: '_id', op: 'eq', principal: 'person'}`
 * pins one row per person, at `<collection>/<person>` (`@me`, collections/own-path.ts).
 */
export const ID_FIELD = '_id'

/**
 * The manifest words for the caller's person (D34, #5033). `uid` is the older
 * spelling of `person`: until 0.9.0 it compared a row to the sign-in's uid,
 * which gave one person two libraries. No row is compared to a uid now, so a
 * manifest written before says the same thing about the person, and needs no
 * new version.
 */
export const isPersonWord = (word: unknown): boolean => word === 'person' || word === 'uid'

/** Does any rule in `access` compare a field to the caller's person, the field passing `test`? */
function comparesPerson(access: unknown, test: (field: string) => boolean): boolean {
  if (Array.isArray(access)) return access.some((node) => comparesPerson(node, test))
  if (access === null || typeof access !== 'object') return false
  const o = access as Record<string, unknown>
  if (isPersonWord(o.principal) && typeof o.field === 'string' && test(o.field)) return true
  return Object.values(o).some((node) => comparesPerson(node, test))
}

/**
 * Does this collection stamp or compare the caller's person (D34, #5031)? It
 * declares `account`, has a derive `principal` op that fills the person, or a
 * rule anywhere in its access (read, list, a write guard's `visible`) that
 * compares a field to them.
 */
export function namesPerson(collection: { account?: unknown; derive?: unknown; access?: unknown }): boolean {
  if (typeof collection.account === 'string') return true
  const derives = Array.isArray(collection.derive) ? collection.derive : []
  if (derives.some((op) => (op as { op?: unknown })?.op === 'principal' && isPersonWord((op as { field?: unknown }).field))) return true
  return comparesPerson(collection.access, () => true)
}

/** Does a rule pin this collection's document ids to the caller's person (#4790)? */
export const pinsIdToPerson = (collection: { access?: unknown }): boolean =>
  comparesPerson(collection.access, (field) => field === ID_FIELD)

function fieldOf(row: Record<string, unknown> | undefined, field: string): unknown {
  if (field !== ID_FIELD) return row?.[field]
  const path = row?._path
  return typeof path === 'string' && path.includes('/') ? path.split('/').pop() : undefined
}

/**
 * A rule about `_id` on a row that reached it without its address: denied,
 * whatever the op (0.7.0 review #4888). Without this, `neq` and `absent`
 * passed for every such row, so a read path that forgot `_path` granted where
 * the rule meant to hide.
 */
const idUnknown = (row: Record<string, unknown> | undefined, field: string): boolean =>
  field === ID_FIELD && fieldOf(row, field) === undefined

/**
 * What a principal operand names about the caller, as a list of non-empty
 * strings: their person (`person`, or its older spelling `uid`; D34, #5033),
 * or `attr.<name>` (the attribute's values, #4868). Anything else names nothing.
 */
function ofCaller(operand: string): (who?: UserRoles | null) => string[] {
  if (isPersonWord(operand)) return (who) => (typeof who?.person === 'string' && who.person !== '' ? [who.person] : [])
  if (operand.startsWith('attr.')) {
    const name = operand.slice('attr.'.length)
    return (who) => {
      const values = who?.attributes && Object.prototype.hasOwnProperty.call(who.attributes, name) ? who.attributes[name] : undefined
      return Array.isArray(values) ? values.filter((x): x is string => typeof x === 'string' && x !== '') : []
    }
  }
  return () => []
}

function compileNode(v: Visibility): (row: Record<string, unknown>, who?: UserRoles | null) => boolean {
  if ('all' in v) {
    const parts = v.all.map(compileNode)
    return (row, who) => parts.every((p) => p(row, who))
  }
  if ('any' in v) {
    const parts = v.any.map(compileNode)
    return (row, who) => parts.some((p) => p(row, who))
  }
  if ('principal' in v) {
    // Compared to the CALLER (#4449): the person the request found from its
    // verified sign-in (D34, #5031), never whom a role document names, which on
    // a shared one is someone else (#28). No person, no match, whatever the op:
    // an anonymous caller must never satisfy a rule about "you".
    const { field, op } = v
    const callerValues = ofCaller(String(v.principal))
    return (row, who) => {
      // The caller's values for this operand: their person, or an attribute's
      // values. None, no match.
      const mine = callerValues(who)
      if (!mine.length) return false
      if (idUnknown(row, field)) return false
      const held = fieldOf(row, field)
      switch (op) {
        case 'eq':
          return typeof held === 'string' && mine.includes(held)
        case 'includes':
          return Array.isArray(held) && held.some((h) => typeof h === 'string' && mine.includes(h))
        default:
          // Unreachable via the validator, and a DENY if it ever were.
          return false
      }
    }
  }
  const { field, op, value } = v
  return (row) => {
    if (idUnknown(row, field)) return false
    const held = fieldOf(row, field)
    switch (op) {
      case 'includes':
        return Array.isArray(held) && held.includes(value)
      case 'eq':
        return held === value
      case 'neq':
        return held !== value
      case 'nonEmpty':
        // Matches `isPublished`: absent, empty and whitespace all count as
        // empty. D11 — the three "empty" shapes disagreeing was a live leak.
        return String(held ?? '').trim() !== ''
      case 'absent':
        return held === undefined || held === null
      case 'lte':
      case 'gte': {
        // Never coerce across types: `'10' <= 9` is a comparison nobody meant,
        // and for a capability CEILING a surprising true is a granted excess.
        // Mismatched types deny.
        if (typeof held !== typeof value) return false
        if (typeof held !== 'number' && typeof held !== 'string') return false
        return op === 'lte'
          ? held <= (value as typeof held)
          : held >= (value as typeof held)
      }
      default:
        // Unreachable via the validator, and a DENY if it ever were: an
        // unrecognised predicate must never read as a grant.
        return false
    }
  }
}

/**
 * Compile one grant into what `getMethodAccess` expects: `ALL`, or a filter
 * function returning the row (visible) or an Error (not).
 *
 * The projection is applied by straining the row through the declared
 * properties. Projection schemas are property-lists here rather than full
 * validation — `filter()` re-validates, so a projection marking a field
 * `required` would HIDE rows that lack it instead of projecting them, turning a
 * field restriction into a row restriction.
 */
export function compileGrant(
  grant: AccessGrant,
  method: 'read' | 'list' = 'read',
  where: string = method
): typeof ALL | ((row: any) => Promise<any>) {
  if (grant === 'ALL') return ALL
  const problems = grantShapeProblems(grant, method, where)
  if (problems.length) {
    log.warn(`install: ${where} refuses every row until fixed: ${problems[0].message}`)
    return async () => new Error('a grant the manifest validator refuses admits nothing')
  }

  const visible = grant.visible ? compileVisibility(grant.visible) : () => true
  const project = grant.project
  const properties =
    project && typeof project.properties === 'object'
      ? Object.keys(project.properties as Record<string, unknown>)
      : null

  // The caller arrives with every call (`AccessFilterFunc`'s second argument),
  // never at compile time: a collection is compiled once and cached.
  return async (row: Record<string, unknown>, who?: UserRoles | null) => {
    if (!visible(row, who)) return new Error('not visible')
    if (!properties) return row
    const out: Record<string, unknown> = {}
    // `_path` is endpoint-owned and always travels — the existing field-map
    // strainer does the same, and callers rely on it to address the document.
    if ('_path' in row) out._path = row._path
    for (const key of properties) {
      if (key in row) out[key] = row[key]
    }
    return out
  }
}

/**
 * A restricted write grant, as `getWriteAccess` reads it: a function that
 * refuses (for anything that only knows `getMethodAccess`), carrying the guard.
 */
export function compileWriteGuard(grant: { visible?: Visibility; accept: Record<string, unknown> }, where = 'write') {
  // No `visible`, a key nothing reads, or a malformed rule: a guard that sees
  // no row, so nothing is written or deleted (it used to see every row).
  const problems = grantShapeProblems(grant, 'write', where)
  if (problems.length) log.warn(`install: ${where} refuses every write until fixed: ${problems[0].message}`)
  const visible = problems.length || !grant.visible ? () => false : compileVisibility(grant.visible)
  const guard: WriteGuard = { visible: (row, who) => visible(row, who), accept: grant.accept }
  const refuse = async () => new Error('a restricted write is enforced by the write pipeline')
  return Object.assign(refuse, { [WRITE_GUARD]: guard })
}

/** URL slug, matching the client's `slugify` so both ends agree. */
const slugify = (text: string): string =>
  String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'untitled'

const SHORT_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

export interface DeriveContext {
  /** Injected clock — §4.1 forbids ambient time in a transform. */
  now: () => string
  /** Injected randomness, so `shortId` is deterministic under test. */
  random: () => number
  /**
   * NOT captured at compile time.
   *
   * A collection is compiled once and cached across every request, so a
   * principal baked in here would be whoever happened to trigger the compile.
   * It used to be `{}` — hardcoded — so `derive: { op: 'principal' }` silently
   * produced `''` for everyone, a declared feature wired to nothing. The
   * principal now arrives with the call.
   */
  principal?: { name?: string; roleId?: string; person?: string }
}

/**
 * Compile `derive` ops into the transform half of a collection config.
 *
 * This is what replaces a hand-written `validate` for declarative collections —
 * the reason `post` can stop being TypeScript. A CLOSED registry of
 * parameterised operations, not a language: the manifest SELECTS a transform, it
 * never carries code. An unknown op cannot appear (the validator refuses it) and
 * would be ignored here rather than guessed at.
 *
 * Ops only ever ADD fields the caller could have sent, or fill defaults; none
 * rewrites a value the caller supplied (the slug op used to — 0.2.0-beta.5). None of them
 * touches the envelope, so provenance stays unforgeable (§5): the validator
 * refuses a `to` starting with `_`, and an op it would refuse in any way makes
 * this refuse every write, since an installed manifest is compiled without
 * that validator (0.5.0 re-review).
 */
export function compileDerive(
  ops: DeriveOp[],
  ctx: DeriveContext
): (
  data: Record<string, unknown>,
  principal?: { name?: string; roleId?: string; person?: string }
) => Record<string, unknown> | Error {
  const problems = ops.flatMap((op, i) => deriveOpProblems(op, `derive[${i}]`))
  if (problems.length) {
    log.warn(`install: a derive op refuses every write until fixed: ${problems[0]}`)
    return () => new Error(`this collection's derive rules are malformed: ${problems[0]}`)
  }
  return (data, principal = ctx.principal ?? {}) => {
    const out = { ...data }
    for (const op of ops) {
      switch (op.op) {
        case 'slug': {
          const current = String(out[op.to] ?? '').trim()
          if (op.when === 'always' || !current) {
            out[op.to] = slugify(String(out[op.from] ?? ''))
          }
          // A SUPPLIED value is left exactly as written. This used to
          // "normalise" it, which ran on every edit — so a stored path like
          // `what-s-in-a-name-` or one over 80 characters was silently
          // rewritten the next time the post was saved, breaking every link to
          // it. 96 of 791 production posts would have moved (0.2.0-beta.5
          // review, B1). `when: 'absent'` means exactly that.
          break
        }
        case 'shortId': {
          if (out[op.to] === undefined || out[op.to] === '') {
            const n = op.length ?? 8
            let id = ''
            for (let i = 0; i < n; i++) {
              id +=
                SHORT_ID_ALPHABET[
                  Math.floor(ctx.random() * SHORT_ID_ALPHABET.length)
                ]
            }
            out[op.to] = id
          }
          break
        }
        case 'now':
          if (!out[op.to]) out[op.to] = ctx.now()
          break
        case 'principal':
          // Only when the caller did not supply one — a derived field is a
          // DEFAULT, not an override. A caller who names an author is taken at
          // their word here; `_by` is the record of who actually wrote it, and
          // that one cannot be influenced at all.
          // Whitespace counts as empty, as it does for `nonEmpty`.
          if (!String(out[op.to] ?? '').trim()) {
            const value = (principal as Record<string, string | undefined>)[
              isPersonWord(op.field) ? 'person' : op.field
            ]
            // Absent rather than empty string: `author: ''` is a value that
            // passes a `type: string` schema and means nothing, and it would
            // then block the default on a later write because the field is
            // already set.
            if (value) out[op.to] = value
            // The editor used to send `author: ''` when the signed-in name had
            // not loaded yet, and a post went out with no byline (2026-11-12).
            if (op.required && !value) {
              return new Error(
                `${op.to} is empty and the caller has no published ${op.field} to fill it with`
              )
            }
          }
          break
        case 'constant':
          out[op.to] = op.value
          break
        default:
          // Unreachable through the validator. Ignored rather than guessed.
          break
      }
    }
    return out
  }
}

/**
 * Compile `envelope.version.bumpOn` — endpoint-managed revision counting.
 *
 * `module` maintains a `revisions` count that increments when `source` changes
 * and is CARRIED FORWARD otherwise. That carry-forward is not incidental: PUT
 * replaces the document, so a branch that failed to reassign the field silently
 * erased a module's entire revision history (found 2026-09-06).
 *
 * Expressing it declaratively removes the bug class rather than the bug — the
 * caller cannot send the field at all, so there is no branch left to forget.
 */
export function compileVersionBump(
  field: string,
  bumpOn: string[]
): (
  data: Record<string, unknown>,
  existing: Record<string, unknown>
) => Record<string, unknown> {
  return (data, existing) => {
    const out = { ...data }
    const isUpdate = existing && Object.keys(existing).length > 0
    if (!isUpdate) {
      out[field] = 0
      return out
    }
    const changed = bumpOn.some((f) => existing[f] !== data[f])
    const previous = Number(existing[field] ?? 0)
    out[field] = changed ? previous + 1 : previous
    return out
  }
}

/**
 * Whose a row is, in a collection that declares `account` (D34, #5033): the
 * platform fills the field with the caller's person when the row is made, and
 * it never changes. A `derive` alone is only a default, so a caller could name
 * somebody else: they would see a row they never wrote, and lose it when they
 * delete their account.
 *
 * So a write that names anyone but the caller (or, on an update, anyone but
 * who the row is already for) is refused. One that names nobody is fine: a PUT
 * replaces the document, and this puts the field back. A stored row that names
 * nobody stays so: whoever edits it (an admin, say) doesn't come to own it.
 */
export function compileAccount(field: string) {
  return (data: Record<string, unknown>, existing: Record<string, unknown>, person: string | undefined): Record<string, unknown> | Error => {
    const text = (v: unknown): string => (typeof v === 'string' ? v : '')
    const whose = text(existing[field]) || (Object.keys(existing).length ? undefined : person)
    const sent = data[field]
    const said = sent !== undefined && sent !== null && sent !== ''
    if (said && sent !== whose) {
      return new Error(`${field} says whose this is: leave it out, and the host fills it in`)
    }
    return whose ? { ...data, [field]: whose } : data
  }
}

export interface CompileOptions {
  /** Injected so derived values are deterministic under test (§4.1). */
  now?: () => string
  random?: () => number
  /** The collection's name, so a warning says which grant stopped admitting. */
  name?: string
}

/** Compile one installed collection into a `CollectionConfig`. */
export function compileCollection(
  collection: InstalledCollection,
  options: CompileOptions = {}
): CollectionConfig {
  const access: Record<string, AccessConfig> = {}
  for (const rule of collection.access) {
    const entry: AccessConfig = access[rule.role] ?? {}
    const at = `${options.name ?? 'a collection'} ${rule.role}`
    if (rule.read !== undefined) entry.read = compileGrant(rule.read, 'read', `${at}.read`) as never
    if (rule.list !== undefined) entry.list = compileGrant(rule.list, 'list', `${at}.list`) as never
    if (rule.write !== undefined) {
      // A restricted write is a GUARD the write pipeline enforces (#4449):
      // `visible` on the stored row and on the new one, `accept` on the
      // content. It is carried on a function that refuses, so `getMethodAccess`
      // (and every caller that only knows it) still fails CLOSED (F1); only
      // `getWriteAccess` reads the guard. Compiling it to `ALL` would widen.
      entry.write = rule.write === 'ALL' ? ALL : (compileWriteGuard(rule.write, `${at}.write`) as never)
    }
    access[rule.role] = entry
  }

  const config: CollectionConfig = { access }

  // `derive` and `envelope.version` compose into the single `validate` slot the
  // write pipeline already calls. Order matters: derive first (it may create the
  // field a version bump compares), then the version bump, which the caller can
  // never influence because it runs last and overwrites.
  // `envelope.seq` is a flag the COMMIT path reads, not a transform: the
  // sequence is assigned inside the same transaction as the document write, so
  // nothing the pipeline could compute would be atomic with it.
  if (collection.envelope?.seq === true) config.seq = true
  if (collection.immutable === true) config.immutable = true
  if (collection.envelope?.requireAttribution === true) {
    config.requireAttribution = true
  }

  const derive = collection.derive?.length
    ? compileDerive(collection.derive, {
        now: options.now ?? (() => new Date().toJSON()),
        random: options.random ?? Math.random,
      })
    : null
  const bump = collection.envelope?.version?.bumpOn?.length
    ? compileVersionBump('revisions', collection.envelope.version.bumpOn)
    : null

  const account = typeof collection.account === 'string' ? compileAccount(collection.account) : null

  if (derive || bump || account) {
    config.validate = async (
      data: Record<string, unknown>,
      roles: unknown,
      existing: Record<string, unknown>
    ) => {
      // The principal comes from the REQUEST, through the argument the write
      // pipeline already passes. A collection is compiled once and cached, so
      // anything captured at compile time would be whoever triggered it.
      const r = roles as UserRoles | null
      let out = data
      // First, so what the caller sent is judged before anything fills it.
      if (account) {
        const owned = account(out, existing ?? {}, r?.person)
        if (owned instanceof Error) return owned
        out = owned
      }
      if (derive) {
        // The same name provenance records (#28; 0.2.1 review, B1).
        const { name } = principalIdentity(r)
        const derived = derive(out, { name, roleId: r?._id, person: r?.person })
        if (derived instanceof Error) return derived
        out = derived
      }
      if (bump) out = bump(out, existing ?? {})
      return out
    }
  }

  if (collection.schema) config.schema = collection.schema as never
  // What the derive fills is required of what lands, not of what the caller
  // sends (#4875: a schema requiring a derived owner refused every write that
  // left it to the derive).
  const filled = [...(collection.derive ?? []).map((op) => op.to), ...(account ? [collection.account as string] : [])]
  if (filled.length) config.derived = [...new Set(filled)]
  // A write here needs the caller's person, made first if they have none (#5031).
  if (namesPerson(collection)) config.needsPerson = true
  if (pinsIdToPerson(collection)) config.idIsPerson = true
  if (collection.blob) {
    config.blob = { ...collection.blob }
    // A storage area's metadata documents are written only by /blob, which
    // writes exactly BLOB_META_SCHEMA's shape.
    if (!collection.schema) config.schema = BLOB_META_SCHEMA as never
  }
  if (collection.unique) config.unique = collection.unique
  if (collection.tagFields) config.tagFields = collection.tagFields
  if (collection.cacheLatencySeconds !== undefined) {
    config.cacheLatencySeconds = collection.cacheLatencySeconds
  }
  return config
}

/**
 * Compile a whole manifest into collection configs, keyed by LOGICAL name.
 *
 * The caller merges these into the registry. Returned rather than installed so
 * that compiling is side-effect free and a manifest can be exercised — against
 * `MemoryStore`, in a test, with no host — before anything is written.
 */
export function compileManifest(
  manifest: Manifest
): Record<string, CollectionConfig> {
  const out: Record<string, CollectionConfig> = {}
  for (const [logical, collection] of Object.entries(manifest.collections)) {
    out[logical] = compileCollection(collection, { name: logical })
  }
  return out
}
