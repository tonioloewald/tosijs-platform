/**
 * The install manifest (tosijs-platform#5) — types and a PURE validator.
 *
 * A manifest is what a library hands a host to be installed: logical
 * collections, their schemas, who may do what to them, and what capabilities it
 * needs. It is plain JSON — no builders, no closures — because "install is a
 * write, not a deployment" only means anything if the thing being written is
 * data.
 *
 * ## Code is `procedures`, and nothing else
 *
 * Collections, rules and capabilities are declarative. The one executable part
 * is `procedures`: stored ajs, run on tjs-lang's VM with only the capabilities
 * it declares, installed only when its own tests pass (D30, D12;
 * procedures/declaration.ts). Until 0.7 there was no host for it, because
 * tjs-lang#52/#54 corrupted transforms and predicates silently (fixed in
 * 0.13.12 and 0.14.0; see tjs-lang.baseline.test.ts). `functions` in a
 * manifest is still a HARD FAILURE rather than an ignored field — silently
 * dropping the executable half of someone's manifest and reporting success is
 * the worst option.
 *
 * ## The validator's job is to refuse
 *
 * Everything here runs before anything is installed, and every check exists
 * because the alternative is a specific, known failure — not out of tidiness.
 * Two of them come from measured behaviour of tosijs-schema 1.9.0 (see
 * `assertSafeSchema`), which is exactly the kind of thing a manifest author
 * cannot be expected to know.
 */

import { blobLimitsProblems } from '../collections/blob'
import { isOutboundRead, outboundProblems } from './outbound-capability'
import { descriptionProblem, procedureProblems, type ProcedureDeclaration } from '../procedures/declaration'
import { appstoreProblems, entitlementProblems } from '../procedures/kinds'
import { previewProblems, type PreviewDeclaration } from '../preview/declaration'
import {
  refuseDeclaration,
  NAMESPACE_PATTERN,
  RESERVED_NAMESPACES,
} from '../collections/namespace'

/** JSON Schema as data. Deliberately loose — the checks below are the gate. */
export type JsonSchema = Record<string, unknown>

export type DeriveOp =
  /**
   * `when: 'absent'` (default) GENERATES `to` from `from` only when `to` is
   * empty, and leaves a supplied value exactly as written. `'always'`
   * regenerates it on every write. (Until 0.2.0-beta.5, `'absent'` also
   * rewrote a supplied value through slugify on every write — which silently
   * moved existing URLs.)
   */
  | { op: 'slug'; to: string; from: string; when?: 'absent' | 'always' }
  | { op: 'shortId'; to: string; length?: number }
  | { op: 'now'; to: string }
  /**
   * Fills an EMPTY `to` from the calling principal's identity (the same,
   * never-an-email name `_by` records). With `required`, a write that leaves
   * `to` empty is refused: a post's byline must name someone.
   */
  | { op: 'principal'; to: string; field: 'uid' | 'name' | 'roleId' | 'person'; required?: boolean }
  | { op: 'constant'; to: string; value: string | number | boolean }

export const DERIVE_OPS = ['slug', 'shortId', 'now', 'principal', 'constant']

/**
 * Each derive op's keys, and what each may hold: a closed set, like the ops
 * (0.4.0 review D5). A key nothing reads used to install silently, so
 * `"requried": true` gave a byline rule that refused nothing.
 */
const DERIVE_KEYS: Record<string, Record<string, { required?: true; ok: (v: unknown) => boolean; expect: string }>> = (() => {
  const field = { required: true as const, ok: (v: unknown) => typeof v === 'string' && v !== '', expect: 'a field name' }
  // A derive op writes caller content, never the envelope: `_by`, `_created`,
  // `_modified`, `_seq` and the rest are the endpoint's (0.5.0 re-review).
  const target = {
    required: true as const,
    ok: (v: unknown) => typeof v === 'string' && v !== '' && !v.startsWith('_'),
    expect: 'a field name not starting with _ (those are the endpoint\'s)',
  }
  return {
    slug: {
      to: target,
      from: field,
      when: { ok: (v) => v === 'absent' || v === 'always', expect: '"absent" or "always"' },
    },
    shortId: {
      to: target,
      length: { ok: (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 64, expect: 'a whole number from 1 to 64' },
    },
    now: { to: target },
    principal: {
      to: target,
      field: {
        required: true,
        ok: (v) => v === 'uid' || v === 'name' || v === 'roleId' || v === 'person',
        expect: '"uid", "name", "roleId" or "person"',
      },
      required: { ok: (v) => typeof v === 'boolean', expect: 'true or false' },
    },
    constant: {
      to: target,
      value: { required: true, ok: (v) => ['string', 'number', 'boolean'].includes(typeof v), expect: 'a string, number or boolean' },
    },
  }
})()

/** What is wrong with one derive op, as messages (none: it is well formed). */
export function deriveOpProblems(op: unknown, where: string): string[] {
  if (op === null || typeof op !== 'object' || Array.isArray(op)) return [`${where}: must be an object`]
  const o = op as Record<string, unknown>
  if (!DERIVE_OPS.includes(o.op as string)) {
    return [`${where}: unknown op ${JSON.stringify(o.op)} — expected one of ${DERIVE_OPS.join(', ')}`]
  }
  const keys = DERIVE_KEYS[o.op as string]
  const problems: string[] = []
  for (const key of Object.keys(o)) {
    if (key === 'op') continue
    if (!Object.prototype.hasOwnProperty.call(keys, key)) {
      problems.push(`${where}.${key}: "${o.op}" takes no "${key}" (it takes ${Object.keys(keys).join(', ')})`)
    } else if (!keys[key].ok(o[key])) {
      problems.push(`${where}.${key}: must be ${keys[key].expect}`)
    }
  }
  for (const [key, rule] of Object.entries(keys)) {
    if (rule.required && o[key] === undefined) problems.push(`${where}.${key}: "${o.op}" needs it (${rule.expect})`)
  }
  return problems
}

/**
 * Row visibility: a BOOLEAN, per D5.
 *
 * The schema arm would be enough if schemas could express everything, and they
 * cannot: `contains` is accepted but NOT ENFORCED by tosijs-schema 1.9.0
 * (measured — `{tags:['nope']}` passes `contains: {const:'public'}`), which is
 * precisely the rule `page` and `module` use today. Hence a small closed
 * predicate vocabulary rather than an expression language.
 */
export type Visibility =
  | {
      field: string
      op: 'includes' | 'eq' | 'neq' | 'nonEmpty' | 'absent' | 'lte' | 'gte'
      value?: string | number | boolean
    }
  | {
      field: string
      op: 'includes' | 'eq'
      /** Compare to the CALLER instead of a constant (#4449). */
      principal: PrincipalOperand
    }
  | { all: Visibility[] }
  | { any: Visibility[] }

/**
 * What a visibility rule may compare a row to, about the caller (#4449).
 *
 * `person` is the caller's person (D34, #5031): the id rows belong to, found
 * from the verified sign-in (a token's: its owner's). A caller with no person
 * (anonymous) matches nothing, whatever the op. A collection whose rules or
 * derive name it makes the caller's person on their first write there
 * (persons.ts).
 *
 * `uid` is the older spelling of `person` (#5033): until 0.9.0 it was the
 * sign-in's own uid. Nothing compares a row to a uid now.
 *
 * `attr.<name>` is one of the caller's principal attributes (#4868; owner,
 * 2026-12-05): named values on their role documents, such as `org`, set by
 * whoever may write role documents and inherited by their agent tokens. `eq`
 * holds when the row's field is one of the caller's values; `includes`, when
 * the row's list holds one of them. A caller without the attribute matches
 * nothing.
 *
 * A capability's `use.visible` passes the same validator, so it may carry a
 * principal too. Nothing enforces capabilities yet; whatever does must
 * evaluate it with `compileVisibility` AND the caller, or it never matches.
 */
export type PrincipalOperand = 'uid' | 'person' | `attr.${string}`
export const PRINCIPAL_OPERANDS: readonly string[] = ['uid', 'person']
/** `attr.<name>`, a name `ATTRIBUTE_NAME` (join-roles.ts) allows. */
export const ATTRIBUTE_OPERAND = /^attr\.[a-z][a-zA-Z0-9_]{0,31}$/
const isPrincipalOperand = (v: unknown): boolean =>
  typeof v === 'string' && (PRINCIPAL_OPERANDS.includes(v) || ATTRIBUTE_OPERAND.test(v))
/** The ops that take a principal operand: membership and equality. */
export const PRINCIPAL_OPS: readonly string[] = ['eq', 'includes']
/** The ops that test the field alone, with no value or principal. */
const NO_OPERAND_OPS: readonly string[] = ['nonEmpty', 'absent']
/** Every key a visibility leaf may carry. */
const LEAF_KEYS: readonly string[] = ['field', 'op', 'value', 'principal']

/**
 * `lte`/`gte` exist for CAPABILITY ceilings — `{field: 'bytes', op: 'lte',
 * value: 1000000}`. Without them the vocabulary cannot express the single most
 * common capability constraint, which would mean settling a shape already known
 * to be wrong. They work on rows too (date cutoffs), and never coerce across
 * types: a mismatched comparison denies rather than guessing.
 */
export const VISIBILITY_OPS = [
  'includes',
  'eq',
  'neq',
  'nonEmpty',
  'absent',
  'lte',
  'gte',
]

export type AccessGrant =
  | 'ALL'
  | { visible?: Visibility; project?: JsonSchema }

export interface AccessRule {
  role: string
  read?: AccessGrant
  list?: AccessGrant
  write?: 'ALL' | { visible?: Visibility; accept: JsonSchema }
}

export interface InstalledCollection {
  schema: JsonSchema
  /** Fields that must each be unique ON THEIR OWN (not as a combination). */
  unique?: string[]
  tagFields?: string[]
  derive?: DeriveOp[]
  /**
   * A stored document may never change: an identical re-write is a no-op, a
   * different one is refused (#25). Declare it on a log — with `envelope.seq`,
   * it is what stops an upsert from re-sequencing history. See
   * `CollectionConfig.immutable`.
   */
  immutable?: boolean
  /**
   * Makes this collection a STORAGE AREA (#1136): its documents describe
   * files, its access rules govern them, and these are its limits. `schema`
   * is then optional (defaults to the metadata schema). See collections/blob.ts.
   */
  blob?: { maxBytes: number; contentTypes?: string[] }
  cacheLatencySeconds?: number
  /**
   * The field that says whose a row is: a person id (#4982; D34, #5033). The
   * host fills it with the writer's person when the row is made and refuses
   * any other value, and the rows are deleted when that person deletes their
   * account (`delete-account`, an App Store requirement). Declared, never
   * guessed: a field that merely records who created a shared row must not
   * take the row with it.
   */
  account?: string
  /**
   * Endpoint-managed provenance the caller may never send.
   *
   * `version.bumpOn` names the fields whose change increments a `revisions`
   * counter — how `module` tracks source revisions. Declaring it removes a bug
   * CLASS rather than a bug: PUT replaces the document, and a hand-written
   * branch that forgot to carry the count forward silently erased a module's
   * entire revision history (2026-09-06). A caller cannot send the field, so
   * there is no branch left to forget.
   */
  envelope?: {
    version?: { bumpOn: string[] }
    /**
     * Assign a monotonic per-collection `_seq` on commit, so a replica can
     * resume from a cursor (#14).
     *
     * Opt-in because a total order SERIALISES writes to the collection —
     * roughly one per second, through a single counter document. That is what
     * a total order is, not an implementation detail to engineer away:
     * sharding the counter would restore throughput and destroy the ordering.
     * Timestamps stay automatic and free everywhere; a sequence is a choice,
     * and it should be made by someone who has seen the number.
     */
    seq?: boolean
    /**
     * Refuse a write that cannot be attributed to a principal.
     *
     * The complement to the `_by` stamp: provenance is recorded whenever there
     * is a principal, and this says the collection will not accept a document
     * without one. Worth declaring on anything that is a record of who did
     * what — an event log, an audit trail, a comment thread.
     */
    requireAttribution?: boolean
  }
  /**
   * An ARRAY, not a role-keyed object. Object key order decided precedence
   * under the old engine, and a manifest's key order comes from a file nobody
   * treats as ordered. Grants are joined as a lattice (see `joinAccess`), so
   * order is meaningless — the array makes that explicit rather than implied.
   */
  access: AccessRule[]
}

/**
 * Capability kinds this host RECOGNISES. A closed vocabulary, like DERIVE_OPS
 * and for the same reason: an unrecognised kind cannot be enforced, and a
 * capability that is granted but unenforceable is worse than one refused.
 */
export const CAPABILITY_KINDS = ['blob', 'email', 'sms', 'outbound', 'turn', 'appstore', 'entitlement']

/**
 * Kinds this host can currently ENFORCE: `outbound`, in its read form (#4841),
 * and the kinds stored procedures hold, `appstore` and `entitlement` (D30,
 * procedures/kinds.ts), which only a procedure that declares them exercises.
 *
 * Recognising a kind and enforcing it are different claims, and collapsing them
 * would let a human approve "this library may send email" for a power that no
 * code grants and no code limits. Declaring an unenforced capability is allowed
 * (it is inert), but the install response says so, because an approval prompt
 * that overstates what it is asking about is how people learn to stop reading
 * them. An `outbound` declaration is enforced only when it says what it reads
 * (`accept`, outbound-capability.ts); one without is inert like any other.
 */
export const ENFORCED_CAPABILITY_KINDS: string[] = ['outbound', 'appstore', 'entitlement']

/** Does the host enforce this declaration (and so grant what it says)? */
export const isEnforcedCapability = (c: CapabilityDeclaration): boolean =>
  ENFORCED_CAPABILITY_KINDS.includes(c.kind) && (c.kind !== 'outbound' || isOutboundRead(c))

/**
 * A capability a manifest declares — and says who may exercise it.
 *
 * ## `access` is INSIDE the capability, not beside it
 *
 * `addedCapabilities` diffs whole declarations, which is what stops
 * `maxBytes: 1000 → 999999` slipping through an upgrade unapproved. Widening
 * access from `admin` to `public` is at least as dangerous as raising a byte
 * limit, so the rules live here where that diff already sees them. Alongside,
 * an upgrade could quietly open a capability to everyone with no re-approval.
 *
 * ## Absent or empty `access` means NOBODY
 *
 * Deny by default, exactly as an unregistered collection is unreachable —
 * including for `owner`, whose real power is the datastore (D3) rather than an
 * in-system bypass. A capability with no rules is declared, inert, and safe;
 * the upgrade that later adds a rule re-triggers approval because the
 * declaration changed.
 */
export interface CapabilityDeclaration {
  kind: string
  /** Who may exercise it, and under what constraint on the ARGUMENTS. */
  access?: CapabilityAccessRule[]
  /** kind-specific arguments and limits. */
  [arg: string]: unknown
}

export interface CapabilityAccessRule {
  role: string
  /**
   * `'ALL'`, or a constraint on the call arguments.
   *
   * The same `AccessGrant` a collection uses, pointed at arguments instead of a
   * stored row — `visible` constrains ("the recipient must be a project
   * member", "bytes must be lte 1e6") and `project` narrows which arguments
   * may be passed at all. Argument clamping IS field projection, which is what
   * makes sharing the lattice legitimate rather than a pun.
   */
  use: AccessGrant
}

export interface Manifest {
  manifest: 1
  name: string
  version: string
  collections: Record<string, InstalledCollection>
  /**
   * Keyed by namespaced name, mirroring `collections`. An array carried no
   * identity, so an upgrade that reordered it looked like a change and one
   * that renamed a capability looked like none.
   */
  capabilities?: Record<string, CapabilityDeclaration>
  /** Stored ajs, keyed by namespaced name (D30, procedures/declaration.ts). */
  procedures?: Record<string, ProcedureDeclaration>
  /** Link previews, keyed by route (D32, preview/declaration.ts). */
  previews?: Record<string, PreviewDeclaration>
  usesRoles?: string[]
  functions?: never
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/** Every top-level field a manifest may have (`functions` is refused with its own message). */
export const MANIFEST_KEYS = ['manifest', 'name', 'version', 'description', 'collections', 'capabilities', 'procedures', 'previews', 'usesRoles']
/** Every field a collection may have. */
export const COLLECTION_KEYS = ['schema', 'access', 'unique', 'tagFields', 'derive', 'immutable', 'blob', 'cacheLatencySeconds', 'account', 'envelope']

/** Walk every nested object in a schema. */
function* walk(node: unknown): Generator<Record<string, unknown>> {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const item of node) yield* walk(item)
    return
  }
  yield node as Record<string, unknown>
  for (const value of Object.values(node as Record<string, unknown>)) {
    yield* walk(value)
  }
}

/**
 * Refuse a schema that would not actually validate what it appears to.
 *
 * Both checks are measured behaviour of tosijs-schema 1.9.0, and BOTH are
 * needed because neither catches the other:
 *
 * 1. `unenforcedKeywords()` reports keywords the validator accepts but ignores
 *    — `contains` among them. A manifest using `contains` for row visibility
 *    would look enforced and let everything through.
 *
 * 2. `$predicate` is IN the enforced set, so `unenforcedKeywords()` returns
 *    `[]` for it, yet with no evaluator registered `validate()` returns true for
 *    anything. It is invisible to check (1) and fails OPEN, so it is refused by
 *    name. This is the one a manifest author could weaponise deliberately.
 *
 * `unenforced` is injected so this module stays pure and testable; the installer
 * passes tosijs-schema's real implementation.
 */
export function assertSafeSchema(
  schema: JsonSchema,
  where: string,
  unenforced: (s: JsonSchema) => string[]
): Error[] {
  const problems: Error[] = []

  for (const node of walk(schema)) {
    if ('$predicate' in node) {
      problems.push(
        new Error(
          `${where}: "$predicate" is not allowed — with no evaluator registered it ` +
            'accepts ANY value, and unenforcedKeywords() cannot see it'
        )
      )
      break
    }
  }

  let ignored: string[] = []
  try {
    ignored = unenforced(schema)
  } catch (e) {
    problems.push(new Error(`${where}: could not analyse schema: ${String(e)}`))
    return problems
  }
  if (ignored.length) {
    problems.push(
      new Error(
        `${where}: uses keyword(s) the validator IGNORES, so the schema would ` +
          `not enforce what it appears to: ${ignored.join(', ')}`
      )
    )
  }
  return problems
}

/** Is this a well-formed Visibility? Returns problems, empty when fine. */
export function validateVisibility(v: unknown, where: string): Error[] {
  if (v === null || typeof v !== 'object') {
    return [new Error(`${where}: visibility must be an object`)]
  }
  const node = v as Record<string, unknown>
  // Every node is exactly one thing: a leaf, an `all` or an `any` (0.5.0
  // review B2). A second key beside a combinator was never read, so
  // `{all: [public], field: 'owner', op: 'eq', principal: 'uid'}` granted
  // every public row.
  if ('schema' in node) {
    return [
      new Error(
        `${where}: a "schema" visibility rule is not supported — it was never evaluated, ` +
          'so it granted every row. Use field/op rules under all/any.'
      ),
    ]
  }
  if ('all' in node || 'any' in node) {
    const keys = Object.keys(node)
    if (keys.length !== 1) {
      return [
        new Error(
          `${where}: an "all" or "any" node takes that one key alone, not ${keys.map((k) => `"${k}"`).join(', ')}`
        ),
      ]
    }
    const list = (node.all ?? node.any) as unknown
    if (!Array.isArray(list) || list.length === 0) {
      return [new Error(`${where}: all/any must be a non-empty array`)]
    }
    return list.flatMap((child, i) =>
      validateVisibility(child, `${where}[${i}]`)
    )
  }
  if (typeof node.field !== 'string' || !node.field) {
    return [new Error(`${where}: missing "field"`)]
  }
  if (!VISIBILITY_OPS.includes(node.op as string)) {
    return [
      new Error(
        `${where}: unknown op "${String(node.op)}" — expected one of ${VISIBILITY_OPS.join(', ')}`
      ),
    ]
  }
  // A key nobody reads is a rule nobody enforces: `principle: 'uid'` (a typo)
  // compiled to `owner === undefined` and showed every row without an owner.
  const unknown = Object.keys(node).filter((k) => !LEAF_KEYS.includes(k))
  if (unknown.length) {
    return [
      new Error(
        `${where}: unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')} — ` +
          `a visibility rule takes ${LEAF_KEYS.join(', ')}`
      ),
    ]
  }
  const takesOperand = !NO_OPERAND_OPS.includes(node.op as string)
  if (!takesOperand) {
    if ('value' in node || 'principal' in node) {
      return [new Error(`${where}: op "${String(node.op)}" takes no value or principal`)]
    }
    return []
  }
  if (!('value' in node) && !('principal' in node)) {
    // A missing value compared as `=== undefined`: a grant for every row
    // without the field.
    return [new Error(`${where}: op "${String(node.op)}" needs a "value" or a "principal"`)]
  }
  if ('value' in node && !['string', 'number', 'boolean'].includes(typeof node.value)) {
    return [new Error(`${where}: "value" must be a string, number or boolean`)]
  }
  if ('principal' in node) {
    if ('value' in node) {
      return [new Error(`${where}: give "value" or "principal", not both`)]
    }
    if (!isPrincipalOperand(node.principal)) {
      return [
        new Error(
          `${where}: unknown principal "${String(node.principal)}" — expected one of ` +
            `${PRINCIPAL_OPERANDS.join(', ')} or attr.<name> (a lowercase-first name, up to 32 letters, digits or _)`
        ),
      ]
    }
    if (!PRINCIPAL_OPS.includes(node.op as string)) {
      return [
        new Error(
          `${where}: op "${String(node.op)}" cannot take a principal — use ${PRINCIPAL_OPS.join(' or ')}`
        ),
      ]
    }
  }
  return []
}

/**
 * The keys each kind of grant takes (0.5.0 review B2). A key nothing reads is
 * a rule nothing enforces: `write: {visble: …, accept}` installed and let
 * anyone write any row.
 */
export const GRANT_KEYS = {
  read: ['visible', 'project'],
  list: ['visible', 'project'],
  write: ['visible', 'accept'],
} as const satisfies Record<string, readonly string[]>

/**
 * What is wrong with one grant's SHAPE: its keys, the parts it needs, its
 * visibility rule. The validator reports these at install, and the compiler
 * (compile.ts) turns a grant with any of them into one that refuses every
 * row, because a manifest installed earlier is compiled without passing this
 * validator again. One check, two places that act on it.
 *
 * A restricted write needs `visible`: without it the guard saw every row, so
 * `{accept: …}` alone let anyone, anonymous included, replace and delete
 * every row. `write: "ALL"` says that plainly when it is meant.
 */
export function grantShapeProblems(grant: unknown, method: keyof typeof GRANT_KEYS, where: string): Error[] {
  if (grant === 'ALL') return []
  if (grant === null || typeof grant !== 'object' || Array.isArray(grant)) {
    return [new Error(`${where}: must be "ALL" or an object`)]
  }
  const g = grant as Record<string, unknown>
  const allowed: readonly string[] = GRANT_KEYS[method]
  const problems: Error[] = []
  const unknown = Object.keys(g).filter((k) => !allowed.includes(k))
  if (unknown.length) {
    problems.push(
      new Error(
        `${where}: unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')} — ` +
          `a ${method} grant takes ${allowed.join(' and ')}`
      )
    )
  }
  if (method === 'write') {
    if (g.visible === undefined) {
      problems.push(
        new Error(
          `${where}: a restricted write must declare "visible", the rows it may write — ` +
            'without it, it could replace and delete every row (say write: "ALL" if that is meant)'
        )
      )
    }
    if (g.accept === undefined) {
      problems.push(new Error(`${where}: a restricted write must declare "accept"`))
    }
  }
  for (const key of ['project', 'accept'] as const) {
    if (g[key] !== undefined && (g[key] === null || typeof g[key] !== 'object' || Array.isArray(g[key]))) {
      problems.push(new Error(`${where}.${key}: must be a schema object`))
    }
  }
  if (g.visible !== undefined) problems.push(...validateVisibility(g.visible, `${where}.visible`))
  return problems
}

export interface ValidateManifestOptions {
  /** tosijs-schema's `unenforcedKeywords`, injected to keep this pure. */
  unenforced: (schema: JsonSchema) => string[]
  /** Roles the host actually defines. A manifest may not invent one. */
  knownRoles: readonly string[]
}

/**
 * Validate a manifest. Returns EVERY problem, not just the first — an installer
 * that reports one error per attempt turns a ten-mistake manifest into ten
 * round trips.
 */
export function validateManifest(
  input: unknown,
  { unenforced, knownRoles }: ValidateManifestOptions
): Error[] {
  const problems: Error[] = []
  const fail = (m: string) => problems.push(new Error(m))

  if (input === null || typeof input !== 'object') {
    return [new Error('manifest must be an object')]
  }
  const m = input as Record<string, unknown>

  // Format version FIRST: an unknown version means every check below is being
  // applied to a shape it was not written for, so refuse rather than guess.
  if (m.manifest !== 1) {
    return [
      new Error(
        `unsupported manifest version ${JSON.stringify(m.manifest)} — this host understands 1`
      ),
    ]
  }

  if (typeof m.name !== 'string' || !NAMESPACE_PATTERN.test(m.name)) {
    fail(`"name" must be a valid namespace, got ${JSON.stringify(m.name)}`)
  }
  // Refused by name as well as per collection: a manifest named `system` with
  // no collections declares nothing, but its grant record would still claim
  // the platform's namespace.
  if ((RESERVED_NAMESPACES as readonly string[]).includes(m.name as string)) {
    fail(`"name": "${String(m.name)}" is a reserved namespace; it belongs to the platform`)
  }
  if (typeof m.version !== 'string' || !SEMVER.test(m.version)) {
    fail(`"version" must be semver, got ${JSON.stringify(m.version)}`)
  }

  // Refuse rather than ignore — see the header. Stored ajs is `procedures`.
  if ('functions' in m && m.functions !== undefined) {
    fail(
      '"functions" is not supported and is refused rather than ignored; ' +
        'stored ajs is declared as "procedures" (D30)'
    )
  }

  if (Array.isArray(m.usesRoles)) {
    for (const role of m.usesRoles) {
      if (!knownRoles.includes(role as string)) {
        fail(
          `usesRoles: "${String(role)}" is not a role this host defines — ` +
            'installs declare the roles they need, they never create principals'
        )
      }
    }
  }

  // Refused, never ignored (0.8.0 review F4): a misspelled `previews` installs
  // a manifest that never previews, and the owner approves it believing it does.
  for (const key of Object.keys(m)) {
    if (!MANIFEST_KEYS.includes(key) && key !== 'functions') {
      fail(`"${key}" is not a manifest field (${MANIFEST_KEYS.join(', ')}); refused rather than ignored`)
    }
  }

  const collections = m.collections
  if (collections === null || typeof collections !== 'object') {
    fail('"collections" must be an object')
    return problems
  }

  const namespace = typeof m.name === 'string' ? m.name : ''
  for (const [logical, raw] of Object.entries(
    collections as Record<string, unknown>
  )) {
    const where = `collections["${logical}"]`

    // The gate that keeps a manifest out of the platform's and other
    // libraries' collections.
    const refusal = namespace ? refuseDeclaration(namespace, logical) : null
    if (refusal) fail(`${where}: ${refusal.message}`)

    if (raw === null || typeof raw !== 'object') {
      fail(`${where}: must be an object`)
      continue
    }
    const c = raw as Record<string, unknown>

    // A misspelled `account` would install, and account deletion would then
    // never remove those rows (0.8.0 review F4): refused, never ignored.
    for (const key of Object.keys(c)) {
      if (!COLLECTION_KEYS.includes(key)) {
        fail(`${where}.${key}: not a collection field (${COLLECTION_KEYS.join(', ')}); refused rather than ignored`)
      }
    }

    if (c.blob !== undefined) {
      for (const problem of blobLimitsProblems(c.blob, `${where}.blob`)) fail(problem)
    }

    // A storage area's schema is optional: it defaults to the metadata schema.
    if (c.schema === undefined && c.blob !== undefined) {
      // nothing to check
    } else if (c.schema === null || typeof c.schema !== 'object') {
      fail(`${where}.schema: required`)
    } else {
      problems.push(
        ...assertSafeSchema(c.schema as JsonSchema, `${where}.schema`, unenforced)
      )
    }

    if (c.unique !== undefined) {
      if (!Array.isArray(c.unique) || c.unique.some((f) => typeof f !== 'string')) {
        fail(`${where}.unique: must be an array of field names`)
      }
      // Several fields are allowed, and each is unique ON ITS OWN — the write
      // pipeline checks them one at a time, each a single-field equality query
      // that Firestore indexes automatically. This used to be refused as a
      // "composite constraint needing an index", which misread it: nothing
      // here asks for the COMBINATION to be unique. The refusal kept `post`
      // (unique title AND unique path) from being expressible as data (D19).
    }

    if (c.account !== undefined) {
      if (typeof c.account !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(c.account)) {
        fail(`${where}.account: the name of the field that says whose the row is, e.g. "owner"`)
      } else if (c.blob !== undefined) {
        fail(`${where}.account: a storage area's files are not deleted with an account yet; declare it on a collection`)
      }
    }

    // Refused rather than coerced, like the envelope flags: `immutable: "yes"`
    // read as false would leave a consumer believing its log cannot be
    // rewritten when every writer can rewrite it.
    if (c.immutable !== undefined && typeof c.immutable !== 'boolean') {
      fail(`${where}.immutable: must be true or false`)
    }

    if (c.envelope !== undefined) {
      const env = c.envelope as Record<string, unknown>
      if (env === null || typeof env !== 'object') {
        fail(`${where}.envelope: must be an object`)
      } else {
        for (const flag of ['seq', 'requireAttribution'] as const) {
          if (env[flag] !== undefined && typeof env[flag] !== 'boolean') {
            fail(`${where}.envelope.${flag}: must be true or false`)
          }
        }
      }
    }

    if (c.derive !== undefined) {
      if (!Array.isArray(c.derive)) {
        fail(`${where}.derive: must be an array`)
      } else {
        c.derive.forEach((op, i) => deriveOpProblems(op, `${where}.derive[${i}]`).forEach(fail))
      }
    }

    if (!Array.isArray(c.access)) {
      fail(`${where}.access: must be an ARRAY of rules (order must not matter)`)
      continue
    }
    c.access.forEach((rule, i) => {
      const r = rule as Record<string, unknown>
      const rw = `${where}.access[${i}]`
      if (typeof r?.role !== 'string' || !knownRoles.includes(r.role)) {
        fail(`${rw}.role: "${String(r?.role)}" is not a role this host defines`)
      }
      const ruleKeys = Object.keys(r ?? {}).filter((k) => !['role', 'read', 'list', 'write'].includes(k))
      if (ruleKeys.length) {
        fail(`${rw}: unknown key${ruleKeys.length > 1 ? 's' : ''} ${ruleKeys.map((k) => `"${k}"`).join(', ')} — a rule takes role, read, list and write`)
      }
      for (const method of ['read', 'list', 'write'] as const) {
        const grant = r?.[method]
        if (grant === undefined || grant === 'ALL') continue
        const shape = grantShapeProblems(grant, method, `${rw}.${method}`)
        problems.push(...shape)
        if (grant === null || typeof grant !== 'object') continue
        const g = grant as Record<string, unknown>
        for (const [key, label] of [
          ['project', 'project'],
          ['accept', 'accept'],
        ] as const) {
          if (g[key] && typeof g[key] === 'object') {
            problems.push(
              ...assertSafeSchema(
                g[key] as JsonSchema,
                `${rw}.${method}.${label}`,
                unenforced
              )
            )
          }
        }
      }
    })
  }

  // --- capabilities ---------------------------------------------------------
  //
  // Previously UNVALIDATED: a manifest could request any kind with any
  // arguments and it passed. That is tolerable only while nothing consults the
  // grant; it stops being tolerable the moment anything does.
  if (m.capabilities !== undefined) {
    if (Array.isArray(m.capabilities)) {
      fail(
        '"capabilities" must be an object keyed by name, not an array — ' +
          'an array carries no identity, so a reorder looks like a change and ' +
          'a rename looks like none'
      )
    } else if (m.capabilities === null || typeof m.capabilities !== 'object') {
      fail('"capabilities" must be an object')
    } else {
      for (const [logical, raw] of Object.entries(
        m.capabilities as Record<string, unknown>
      )) {
        const where = `capabilities["${logical}"]`

        // Namespaced like a collection, and for the same reason: two libraries
        // that both want `notify` must not collide.
        const refusal = namespace ? refuseDeclaration(namespace, logical) : null
        if (refusal) fail(`${where}: ${refusal.message}`)

        if (raw === null || typeof raw !== 'object') {
          fail(`${where}: must be an object`)
          continue
        }
        const cap = raw as Record<string, unknown>

        if (!CAPABILITY_KINDS.includes(cap.kind as string)) {
          fail(
            `${where}.kind: ${JSON.stringify(cap.kind)} is not a capability ` +
              `this host recognises — expected one of ` +
              `${CAPABILITY_KINDS.join(', ')}`
          )
        }

        // What the proposer says it is for (#4921): shown, never enforced.
        const described = descriptionProblem(cap.description, where)
        if (described) fail(described)
        if (cap.kind === 'outbound') for (const p of outboundProblems(cap, where)) fail(p)
        if (cap.kind === 'appstore') for (const p of appstoreProblems(cap, where)) fail(p)
        if (cap.kind === 'entitlement') {
          for (const p of entitlementProblems(cap, where, collections as Record<string, unknown>)) fail(p)
          if (typeof cap.collection === 'string' && namespace && !cap.collection.startsWith(`${namespace}:`)) {
            fail(`${where}.collection: must be one of this manifest's own collections`)
          }
        }

        if (cap.access === undefined) continue
        if (!Array.isArray(cap.access)) {
          fail(`${where}.access: must be an ARRAY of rules`)
          continue
        }
        cap.access.forEach((rule, i) => {
          const r = rule as Record<string, unknown>
          const rw = `${where}.access[${i}]`
          if (typeof r?.role !== 'string' || !knownRoles.includes(r.role)) {
            fail(`${rw}.role: "${String(r?.role)}" is not a role this host defines`)
          }
          // Refused, never ignored (0.8.0 re-review m3, the class F4 closed):
          // a `visible` beside `use: "ALL"` installed as "anyone may use it".
          for (const key of Object.keys(r ?? {})) {
            if (key !== 'role' && key !== 'use') fail(`${rw}.${key}: not a field of a capability's access rule (role, use); a condition goes inside use`)
          }
          const use = r?.use
          if (use === undefined) {
            // Silence here would mean "declared a rule, granted nothing",
            // which reads as a grant to whoever wrote it.
            fail(`${rw}.use: required — a rule that grants nothing is a mistake`)
            return
          }
          if (use === 'ALL') return
          if (use === null || typeof use !== 'object') {
            fail(`${rw}.use: must be "ALL" or an object`)
            return
          }
          const g = use as Record<string, unknown>
          for (const key of Object.keys(g)) {
            if (key !== 'visible' && key !== 'project') fail(`${rw}.use.${key}: not a field of use (visible, project); refused rather than ignored`)
          }
          if (g.visible !== undefined) {
            problems.push(...validateVisibility(g.visible, `${rw}.use.visible`))
          }
          if (g.project !== undefined) {
            problems.push(
              ...assertSafeSchema(g.project as JsonSchema, `${rw}.use.project`, unenforced)
            )
          }
        })
      }
    }
  }

  // --- procedures (D30) ------------------------------------------------------
  const declared =
    m.capabilities && typeof m.capabilities === 'object' && !Array.isArray(m.capabilities)
      ? (m.capabilities as Record<string, { kind?: unknown }>)
      : {}
  for (const p of procedureProblems(m.procedures, { namespace, capabilities: declared, knownRoles })) fail(p)

  // --- previews (D32) --------------------------------------------------------
  for (const p of previewProblems(m.previews, { procedures: m.procedures, capabilities: m.capabilities })) fail(p)

  return problems
}

/**
 * Declared capabilities whose kind this host recognises but cannot yet enforce.
 *
 * Surfaced in the install response rather than refused. They are inert — no
 * code consults the grant — so refusing them would block a library from
 * declaring its real needs ahead of the host supporting them. But the human
 * approving must not be told they are approving a live power.
 */
/**
 * Capability kinds that a real feature has replaced, with what to use instead.
 * A `blob` capability was the placeholder shape for file storage; storage is
 * now a COLLECTION with `blob` limits (collections/blob.ts). The capability is
 * still accepted — refusing it would break manifests that declared it ahead of
 * time — but it grants nothing, so the install response says so and points at
 * the real thing.
 */
export const SUPERSEDED_CAPABILITY_KINDS: Record<string, string> = {
  blob:
    'a blob capability grants nothing; declare a storage area instead — a ' +
    'collection with `blob: {maxBytes, contentTypes?}` (BETA.md "Store files")',
}

export function supersededCapabilities(
  manifest: Manifest
): Array<{ capability: string; use: string }> {
  return Object.entries(manifest.capabilities ?? {})
    .filter(([, c]) => c.kind in SUPERSEDED_CAPABILITY_KINDS)
    .map(([capability, c]) => ({ capability, use: SUPERSEDED_CAPABILITY_KINDS[c.kind] }))
}

export function unenforcedCapabilities(manifest: Manifest): string[] {
  return Object.entries(manifest.capabilities ?? {})
    .filter(([, c]) => !isEnforcedCapability(c))
    .map(([name]) => name)
}
