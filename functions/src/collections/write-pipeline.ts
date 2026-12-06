/**
 * The write pipeline (UNIVERSAL-ENDPOINT.md §3), as a pure unit.
 *
 * `/doc` and `/docs` both run their writes through this (the cutover from the
 * old inline path landed 2026-09-16); it DECIDES and returns a typed outcome,
 * and the endpoint COMMITS. Every ambient dependency is injected.
 *
 * Why this shape:
 *
 * - **Injected clock** (§4.1: "`Date.now()` … not available; time comes from the
 *   injected clock"), so stamping is testable without an emulator.
 * - **Injected privileged read** (`isUnique`) — §4.2 puts uniqueness behind a rule
 *   with a privileged read and no write; here it stays an injected capability.
 * - **Typed outcome, no side effects.** The caller commits; the pipeline decides.
 *   The endpoint keeps its own HTTP mapping (`rejectionStatus` in errors.ts).
 * - **Ordering is a security property** (§3): the no-op check and `isWriteAllowed`
 *   both see post-transform data, so a transform cannot launder a write past a rule.
 *
 * Per ROADMAP Phase 0 (decided 2026-09-05, tjs-lang#52) the *transform* half stays
 * compiled TCB — this file — while ajs rules stay pure boolean predicates. So this
 * is trusted code: it is the thing a silent wrong value would persist.
 *
 * NOTE (2026-09-06): "rules stay predicates" is NOT the same as "rules are safe".
 * tjs-lang#52 corrupted predicates too, and upstream coerced a corrupted result
 * to a GRANT (tjs-lang#54). Both are fixed (0.13.12), as are the bare-binding
 * return and #59 (0.14.0), but a failed run still puts a truthy error object in
 * `result`. So when the rule half is built, its host checks `r.error` and
 * interprets results as `result === true`, never `!!result`. Pinned in
 * `tjs-lang.baseline.test.ts` §2 and §7.
 */
import { validate as schemaValidate } from 'tosijs-schema'
import type { CollectionConfig, WriteGuard } from './access.js'
import { principalIdentity, type UserRoles } from './roles.js'

/** Envelope fields the endpoint owns; a body may never set them (§5). */
export const ENVELOPE_FIELDS = ['_id', '_collection', '_path'] as const

export type WriteMethod = 'POST' | 'PUT' | 'PATCH'

export interface WritePipelineDeps {
  /** Injected clock — ISO string. §4.1 forbids ambient time. */
  now: () => string
  /**
   * Privileged read for uniqueness (§4.2). Returns true when `value` is free for
   * `field` (or already belongs to the document being written).
   *
   * **Document identity is bound by the INJECTOR, not passed here** — this is a
   * partial application. `doc.ts`'s `isUnique(path, field, value, ref)` needs the
   * ref to exclude the document being written from its own collision check, and
   * both `path` and `ref` are request-scoped context the caller already holds. A
   * reviewer read the 2-arg shape as *dropping* self-exclusion and predicted every
   * re-save would fail at cutover (F12); it does not, but nothing showed the
   * intended binding. At the cutover site, wire it exactly like this:
   *
   * ```ts
   * { isUnique: (field, value) => isUnique(path, field, value, ref) }
   * ```
   *
   * An implementation that ignores identity WOULD break every update, so do not
   * write a fresh one.
   */
  isUnique: (field: string, value: unknown) => Promise<boolean>
}

export interface WritePipelineInput {
  method: WriteMethod
  /** The caller's proposed body. */
  body: Record<string, unknown>
  /** Stored document, or `{}`/null when creating. */
  existing: Record<string, unknown> | null
  /**
   * Whether the document exists, when the caller knows authoritatively.
   *
   * Omit and existence is inferred from `existing` being non-empty — which is
   * what the shadow-mode harness did and is right for every test fixture. It is
   * NOT right against a real store: Firestore permits an **empty document**
   * (`set({})`), for which `doc.exists` is `true` while `Object.keys(data)` is
   * empty. Inferring there would let a POST overwrite an existing document
   * instead of being refused, so `doc.ts` passes `doc.exists` explicitly.
   */
  exists?: boolean
  /**
   * The document's own path. The write guards see it as `_path`, which a rule
   * naming `_id` reads (#4790); without it such a rule matches nothing.
   */
  path?: string
  config: CollectionConfig
  userRoles: UserRoles
  /**
   * The caller's RESTRICTED write grants (#4449), from `getWriteAccess`; absent
   * when they may write anything (`ALL`). One grant must admit the write: its
   * `visible` holds on the stored row and on the new one, and its `accept`
   * takes the content.
   */
  guards?: WriteGuard[]
}

/**
 * Typed outcome. `noop` is a distinct success: the spec requires that an
 * unchanged body neither writes nor re-stamps, which the current `doc.ts` does
 * NOT do (it re-stamps `_modified` on every PUT). Callers must treat `noop` as
 * success, not as "nothing happened, try again".
 */
export type WriteOutcome =
  | { status: 'write'; data: Record<string, unknown> }
  | { status: 'noop' }
  | {
      status: 'rejected'
      reason:
        | 'schema'
        | 'validate'
        | 'unique'
        | 'exists'
        | 'missing'
        | 'unattributed'
        | 'immutable'
        | 'forbidden'
      message: string
      details?: Array<{ path: string; message: string }>
    }

/**
 * Fields the ENDPOINT writes, which a caller neither sends nor declares.
 *
 * Distinct from `ENVELOPE_FIELDS`, which a caller might send and which are
 * stripped from storage. These are stamped by the pipeline itself, so they
 * exist only *after* any strip — and must be hidden from the caller's schema
 * rather than removed from the document.
 */
export const STAMPED_FIELDS = ['_created', '_modified', '_seq', '_by'] as const

/**
 * Who made this write, as the endpoint knows it — not as the writer said (#18).
 *
 * BETA.md promised "the token is the provenance … answerable from the record
 * rather than from a field the writer chose to populate honestly", and nothing
 * was stamped, so it was answerable only from exactly such a field. This is
 * that promise made true.
 *
 * **A token is NOT always present.** Three shapes reach a write:
 *
 *   - a capability token — uid, role document, token id and label;
 *   - a human's Firebase ID token — uid and role document, no token;
 *   - nobody, if an installed collection grants `public` write — no `_by` at
 *     all, which is the honest record of an unattributable write rather than
 *     an empty object pretending to be an identity.
 *
 * Kept small on purpose: it is paid on every document, forever. The id and the
 * label are what make a write attributable without a join; anything else can
 * be looked up from them.
 */
export function provenanceOf(
  userRoles: UserRoles
): Record<string, unknown> | undefined {
  // Who AUTHENTICATED when the host supplied it (#28); see principalIdentity.
  const { uid, name } = principalIdentity(userRoles)
  const token = userRoles.token
  if (!uid && !token) return undefined
  return {
    ...(uid ? { uid } : {}),
    ...(userRoles._id ? { role: userRoles._id } : {}),
    // A DISPLAY name, snapshotted deliberately. `uid`/`role` are the stable
    // references; this is what the principal was called at the time, so a
    // later rename does not rewrite history. That is the behaviour an audit
    // record wants, and the opposite of what a foreign key wants — hence
    // both are here.
    ...(name ? { name } : {}),
    // The agent's own identity. Every token a person mints attenuates THEIR
    // authority, so `uid` is identical across all of them — the label is the
    // only thing that tells one agent from another, and from its human.
    ...(token ? { token: token.id, label: token.label } : {}),
  }
}

/** A document as its author wrote it: no envelope, no endpoint stamps. */
export function withoutStamps(
  data: Record<string, unknown>
): Record<string, unknown> {
  const content = { ...data }
  for (const field of STAMPED_FIELDS) delete content[field]
  return content
}

/** Strip endpoint-owned envelope fields from a body (§5). */
export function stripEnvelope(
  data: Record<string, unknown>
): Record<string, unknown> {
  const out = { ...data }
  for (const f of ENVELOPE_FIELDS) delete out[f]
  return out
}

/**
 * Compare a proposed body against the stored one for the §3 no-op check.
 * Envelope + provenance fields are excluded: they are endpoint-owned, so a
 * difference in `_modified` is not a difference in *content*.
 */
export function isUnchanged(
  next: Record<string, unknown>,
  prev: Record<string, unknown> | null
): boolean {
  if (prev == null || Object.keys(prev).length === 0) return false
  const strip = (o: Record<string, unknown>) => {
    const c = withoutStamps(stripEnvelope(o))
    return c
  }
  return stableStringify(strip(next)) === stableStringify(strip(prev))
}

/** Key-order-independent structural compare, so field order never forces a write. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const o = value as Record<string, unknown>
  const keys = Object.keys(o).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`
}

/**
 * Run the write pipeline. Mirrors `doc.ts`'s ordering
 * (existence guard → merge+stamp → strip envelope → schema → validate → unique)
 * with the §3 no-op check added before the expensive privileged reads.
 */
const callerSchemas = new WeakMap<object, unknown>()
/**
 * The schema the caller's content is checked against when a transform fills
 * some fields: the same, with those dropped from `required` (top level, where
 * a manifest's derive writes). Cached per config, so tosijs-schema sees one
 * object per collection.
 */
function callerSchema(config: CollectionConfig): unknown {
  const schema = config.schema as unknown
  if (!schema || typeof schema !== 'object') return schema
  let relaxed = callerSchemas.get(schema)
  if (relaxed === undefined) {
    const s = schema as { required?: unknown }
    relaxed = Array.isArray(s.required)
      ? { ...s, required: s.required.filter((f) => !(config.derived ?? []).includes(f as string)) }
      : schema
    callerSchemas.set(schema, relaxed)
  }
  return relaxed
}

export async function runWritePipeline(
  input: WritePipelineInput,
  deps: WritePipelineDeps
): Promise<WriteOutcome> {
  const { method, body, config, userRoles, guards } = input
  const existing = input.existing ?? {}
  // What the guards see of a row: the row, at the document's address.
  const at = input.path ? { _path: input.path } : {}
  const exists = input.exists ?? Object.keys(existing).length > 0

  // A restricted write first asks whether the caller may see the STORED row,
  // before any answer could tell them it is there: "exists" to a POST, or a
  // no-op, would confirm someone else's document. Refused the same way as a
  // document the caller cannot reach at all.
  const admitted = guards ? (exists ? guards.filter((g) => g.visible({ ...existing, ...at }, userRoles)) : guards) : null
  if (admitted && admitted.length === 0) {
    return { status: 'rejected', reason: 'forbidden', message: 'not found' }
  }
  // And an update of an id nobody holds gets that same answer, not "missing":
  // the two told someone else's row from a free id (0.5.0 review B3).
  if (guards && !exists && method !== 'POST') {
    return { status: 'rejected', reason: 'forbidden', message: 'not found' }
  }

  // Existence guards — POST creates, PUT/PATCH update.
  if (exists && method === 'POST') {
    return {
      status: 'rejected',
      reason: 'exists',
      message: 'document already exists',
    }
  }
  if (!exists && method !== 'POST') {
    return {
      status: 'rejected',
      reason: 'missing',
      message: 'cannot update non-existent document',
    }
  }

  const modified = deps.now()
  const created = (existing._created as string) || modified

  // PATCH merges over stored content; POST/PUT replace.
  // Provenance is stamped like the timestamps: endpoint-written, never taken
  // from the body, and hidden from the caller's schema (#16, #18).
  const by = provenanceOf(userRoles)

  // A collection may REQUIRE that every document be attributable.
  //
  // Checked here rather than at the access gate because it is not a question
  // about permission — a collection can legitimately grant `public` write and
  // still refuse an unattributable one. Opt-in, because "anyone may write,
  // anonymously" is a real and sometimes correct configuration; the point is
  // that it should be chosen rather than arrived at.
  if (config.requireAttribution && !by) {
    return {
      status: 'rejected',
      reason: 'unattributed',
      message: 'this collection requires an attributable principal',
    }
  }

  let data: Record<string, unknown> =
    method === 'PATCH'
      ? { ...existing, ...body, _created: created, _modified: modified }
      : { ...body, _created: created, _modified: modified }
  if (by) data._by = by
  else delete data._by

  // Envelope fields are endpoint-owned: strip so they are never stored back as
  // caller content.
  data = stripEnvelope(data)

  if (config.schema) {
    // Validate the CALLER'S CONTENT, not the document we just stamped.
    //
    // This comment used to claim the strip above covered it. It did not:
    // `stripEnvelope` removes `_id`/`_collection`/`_path`, which a caller might
    // SEND, but `_created`/`_modified` are written by the two lines above it,
    // after any strip could reach them. So every closed schema
    // (`additionalProperties: false`) rejected every write with
    // "Unexpected _created" — reported by the first consumer to try one
    // (tosijs-platform#16), and it makes a closed schema unusable, which is
    // precisely the schema an append-only log wants.
    //
    // It also broke a promise that matters more than the feature: the same
    // JSON Schema validated locally accepted a document the host refused.
    const content = withoutStamps(data)
    const errors: Array<{ path: string; message: string }> = []
    // `strict: true` — see the identical note in `doc.ts`'s validateWithSchema.
    // Without it tosijs-schema stride-samples arrays past ~100 entries, so the
    // write gate would only spot-check long arrays. Kept in lockstep with
    // `doc.ts` deliberately: a divergence here is a shadow-mode false match.
    // Fields the transform fills are not required of the caller (#4875); the
    // full schema is checked on the transform's output below.
    const valid = schemaValidate(content, (config.derived?.length ? callerSchema(config) : config.schema) as typeof config.schema & object, {
      onError: (path: string, message: string) => {
        errors.push({ path, message })
      },
      strict: true,
    })
    if (!valid) {
      return {
        status: 'rejected',
        reason: 'schema',
        message: 'schema validation failed',
        details: errors,
      }
    }
  }

  // The caller's own fields, before the transform adds any (#4875, below).
  const callerKeys = Object.keys(withoutStamps(data))

  // The transform (§4.1 beforeWrite). Compiled TCB per ROADMAP Phase 0.
  if (config.validate) {
    const result = await config.validate(data, userRoles, existing)
    if (result instanceof Error) {
      return {
        status: 'rejected',
        reason: 'validate',
        message: result.message || 'validation failed',
      }
    }
    data = stripEnvelope(result as Record<string, unknown>)
  }

  // What lands must satisfy the whole schema, the derived fields included
  // (#4875): checked on the caller's fields plus what the derive filled, not
  // on what else the transform adds (a version bump the schema needn't list).
  if (config.schema && config.derived?.length) {
    const judged = new Set([...callerKeys, ...config.derived])
    const landing = Object.fromEntries(Object.entries(withoutStamps(data)).filter(([k]) => judged.has(k)))
    const errors: Array<{ path: string; message: string }> = []
    const valid = schemaValidate(landing, config.schema, {
      onError: (path: string, message: string) => {
        errors.push({ path, message })
      },
      strict: true,
    })
    if (!valid) {
      return { status: 'rejected', reason: 'schema', message: 'schema validation failed after the transform', details: errors }
    }
  }

  // The row the caller would store must be theirs too, under the SAME grant
  // that admitted the stored one, and its content must be what that grant
  // accepts. After the transform, so a derived field counts; before the no-op
  // test, so an unchanged body cannot slip past.
  if (admitted) {
    const visibleNow = admitted.filter((g) => g.visible({ ...data, ...at }, userRoles))
    if (visibleNow.length === 0) {
      return { status: 'rejected', reason: 'forbidden', message: 'not found' }
    }
    const content = withoutStamps(data)
    let firstErrors: Array<{ path: string; message: string }> | null = null
    const accepted = visibleNow.some((g) => {
      const errors: Array<{ path: string; message: string }> = []
      const ok = schemaValidate(content, g.accept as never, {
        onError: (path: string, message: string) => {
          errors.push({ path, message })
        },
        strict: true,
      })
      if (!ok && !firstErrors) firstErrors = errors
      return ok
    })
    if (!accepted) {
      return {
        status: 'rejected',
        reason: 'schema',
        message: 'this write is not one your grant accepts',
        details: firstErrors ?? [],
      }
    }
  }

  // §3 no-op check — AFTER the transform, so it compares what would actually
  // land. Placed before the uniqueness reads because an unchanged body cannot
  // introduce a collision, and this is the stage that avoids privileged I/O.
  if (isUnchanged(data, existing)) {
    return { status: 'noop' }
  }

  // An immutable collection's documents never change once stored (#25).
  // Checked AFTER the no-op test, so an identical retry still succeeds, and
  // against post-transform data like the no-op test itself, so the two can
  // never disagree about what "identical" means. `exists` rather than
  // `existing`: an empty stored document is still a stored document.
  //
  // A transform that is not a pure function of the body — `derive: now`, or
  // `shortId` on a field the caller omits — makes a retry differ from the
  // original, and this refuses it. That is the correct answer for a log: send
  // the derived value, or do not derive it.
  if (config.immutable && exists) {
    return {
      status: 'rejected',
      reason: 'immutable',
      message:
        'this collection is immutable: a stored document cannot be changed ' +
        '(an identical write is a no-op)',
    }
  }

  // Uniqueness (§4.2): privileged read, reject-only — it can refuse a duplicate
  // but never mint a value.
  for (const field of config.unique || []) {
    // A missing, boolean or object value cannot be checked for uniqueness —
    // and handed to a store query as-is, `undefined` THROWS inside a
    // transaction (the batch path answered 500). Refused here, once, so /doc
    // and /docs cannot disagree (0.2.0 review, M1).
    const value = data[field]
    const checkable = typeof value === 'string' || typeof value === 'number'
    if (!checkable || !(await deps.isUnique(field, value))) {
      return {
        status: 'rejected',
        reason: 'unique',
        message: `"${field}" is required to exist and be unique`,
      }
    }
  }

  return { status: 'write', data }
}
