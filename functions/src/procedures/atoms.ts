/**
 * The atoms a procedure's capabilities give it (D30, #4842), real and mocked.
 *
 * `appstore`:
 *   appstoreNotification({ signedPayload })     → facts
 *   appstoreTransaction({ signedTransaction })  → facts
 *
 * `entitlement`:
 *   entitlementApply({ handle, entitlement, action })  → { applied, reason? }
 *   entitlementClaim({ handle })                       → { claimed, reason? }
 *
 * `outbound` (D32):
 *   feedItem({ url, id })  → { show, item, reason? }
 *
 * `feedItem` reads a feed through the outbound capability with every check
 * /outbound makes, for the procedure's CALLER (its access rules, its refuse
 * list, its host pin and per-host limit), and answers the show's title and
 * image and the item with that id (an RSS guid, an Atom id). It reads, never
 * writes, and what it cannot read is an answer, not an error:
 * `{ show: null, item: null, reason }` with `refused` (the capability will not
 * read it for this caller), `limited` (that host was asked too often this
 * minute), `unreachable`, `not-a-feed` or `too-large`; and
 * `{ show, item: null, reason: "no-such-item" }`.
 *
 * The facts are what Apple signed, in Apple's own names and values (dates in
 * ms), plus `handle`, `environment`, `hasAccountToken` (whether the app set
 * appAccountToken on the purchase) and `account` (whether the purchase belongs
 * to an account on this host: its token's, or whoever claimed it). The procedure decides from
 * them; it cannot change them. `entitlementApply` takes the HANDLE, so the
 * record's account, product, expiry and environment come from what Apple
 * signed, and the procedure picks only which entitlement and whether to
 * `grant` or `revoke`.
 *
 * `applied: false` comes with a reason: `no-account` (the purchase belongs to
 * nobody here), `stale` (the record already reflects something Apple signed
 * later), or `held` (the account holds the entitlement through another
 * purchase). Anything else wrong is the procedure's mistake and ends the run.
 *
 * `entitlementClaim` gives a purchase made before sign-in to the CALLER (the
 * endpoint's verified caller; the procedure can't name anyone), first claim
 * winning (purchase-claim.ts, #4871). Only for a handle from
 * `appstoreTransaction` whose purchase carries no token, or that a family
 * member holds through Family Sharing (`inAppOwnershipType: FAMILY_SHARED`):
 * that one is always its member's to claim, never the purchaser's token's. `claimed: false`
 * comes with `not-a-transaction`, `not-signed-in`, `has-token` or `claimed`
 * (someone else's).
 *
 * The mocks are the platform's (D12): a test supplies the facts, the mock
 * checks they have the real atom's shape, and records what was asked.
 */
import { defineAtom } from 'tjs-lang/vm-ast'
import { PROCEDURE_ATOMS } from './declaration'
import { AppStoreRefusal, type AppStoreVerified, type AppStoreVerifier } from './appstore'
import { ENTITLEMENT_NAME, type AppStoreCapability, type EntitlementCapability } from './kinds'
import type { EntitlementRecord, EntitlementWrite } from './entitlement'
import { claimPath, type PurchaseClaims } from './purchase-claim'
import type { ProcedureCaller } from './declaration'
import type { OutboundRead } from '../install/outbound-capability'
import { refusedUrl } from '../install/outbound-capability'
import { admits } from '../outbound'
import type { UserRoles } from '../collections/roles'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Atom = any
export type Atoms = Record<string, Atom>

/** The capabilities one procedure holds, by kind, as its grant approved them. */
export interface Held {
  appstore?: { name: string; cap: AppStoreCapability }
  entitlement?: { name: string; cap: EntitlementCapability }
  outbound?: { name: string; cap: OutboundRead }
}

/** A show or an item, as `feedItem` answers it. */
export interface FeedEntry {
  title: string
  image: string | null
}
export const FEED_REASONS = ['refused', 'limited', 'unreachable', 'not-a-feed', 'too-large'] as const
export type FeedItemAnswer =
  | { show: FeedEntry; item: FeedEntry }
  | { show: FeedEntry; item: null; reason: 'no-such-item' }
  | { show: null; item: null; reason: (typeof FEED_REASONS)[number] }

/** Reads a feed through an outbound capability for a caller (preview/feed-reader.ts). */
export type FeedSource = (input: { capability: string; cap: OutboundRead; caller: ProcedureCaller; url: string; id: string }) => Promise<FeedItemAnswer>

/** Nobody signed in. */
export const NOBODY: ProcedureCaller = { uid: null, person: null, roles: [] }

/** A test's signed-in caller holds what they claim as this person. */
const testPerson = (caller: ProcedureCaller): string => caller.person ?? 'test-person'

/** The caller as the outbound access rules see one. */
export const callerRoles = (caller: ProcedureCaller): UserRoles =>
  ({
    name: '',
    contacts: [],
    roles: caller.roles,
    ...(caller.uid ? { principal: { uid: caller.uid } } : {}),
    ...(caller.person ? { person: caller.person } : {}),
  }) as unknown as UserRoles

/**
 * Why the real `feedItem` would refuse `url` for `caller` before asking
 * anyone: not http(s) on 80 or 443, off the host pin, on the refuse list, or
 * not admitted by the access rules. Null when it would try.
 */
export function feedRefusal(cap: OutboundRead, caller: ProcedureCaller, url: string): string | null {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return 'not a URL'
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return 'only http and https'
  if (target.port !== '' && target.port !== '80' && target.port !== '443') return 'only ports 80 and 443'
  const host = target.hostname.toLowerCase()
  if (cap.host && host !== cap.host) return `this capability reads only ${cap.host}`
  const refused = refusedUrl(cap.refuse, target)
  if (refused) return refused
  if (!admits(cap, callerRoles(caller), { url: target.href, host })) return 'the capability does not admit this caller'
  return null
}

/** Why a test's `given.feedItem` entry is not something the real atom answers, or null. */
export function feedAnswerProblem(a: unknown): string | null {
  const entry = (e: unknown) =>
    e !== null && typeof e === 'object' && !Array.isArray(e) &&
    Object.keys(e).every((k) => k === 'title' || k === 'image') &&
    typeof (e as FeedEntry).title === 'string' && ((e as FeedEntry).image === null || typeof (e as FeedEntry).image === 'string')
  const shape = '{ show: { title, image }, item: { title, image } }, { show, item: null, reason: "no-such-item" }, or { show: null, item: null, reason: ' +
    FEED_REASONS.map((r) => `"${r}"`).join(' | ') + ' } (image: a string or null)'
  if (a === null || typeof a !== 'object' || Array.isArray(a)) return shape
  const v = a as Record<string, unknown>
  if (Object.keys(v).some((k) => k !== 'show' && k !== 'item' && k !== 'reason')) return shape
  if (v.show === null) return v.item === null && (FEED_REASONS as readonly unknown[]).includes(v.reason) ? null : shape
  if (!entry(v.show)) return shape
  if (v.item === null) return v.reason === 'no-such-item' ? null : shape
  return entry(v.item) && v.reason === undefined ? null : shape
}

export interface AtomDeps {
  appstore: (cap: AppStoreCapability) => AppStoreVerifier
  /** Whose token this is, in the procedure's app. */
  personForAccountToken: (token: string) => Promise<string | null>
  /**
   * The caller's person, made if they have none: a claim is the first thing
   * many people hold (D34). Null for a caller who can't have one.
   */
  person: () => Promise<string | null>
  entitlements: EntitlementWrite
  claims: PurchaseClaims
  /**
   * Called when a capability could not finish (a store unreachable), so the
   * endpoint answers 503 and a store retries. Structural, never read off the
   * error text, which a procedure's author can write (#4885).
   */
  unavailable?: () => void
  /** When the platform writes, as ISO. */
  now?: () => string
  /** How `feedItem` reads; absent, a procedure holding outbound fails its call. */
  feeds?: FeedSource
}

/** What a verify atom hands the procedure. */
export interface Facts {
  handle: string
  source: 'appstore'
  environment: string
  notificationType: string | null
  subtype: string | null
  notificationUUID: string | null
  signedDate: number
  productId: string | null
  type: string | null
  originalTransactionId: string | null
  transactionId: string | null
  purchaseDate: number | null
  expiresDate: number | null
  revocationDate: number | null
  revocationReason: number | null
  inAppOwnershipType: string | null
  autoRenewStatus: number | null
  hasAccountToken: boolean
  account: boolean
}

const nullable = (type: string) => ({ type: [type, 'null'] })
/**
 * The facts' shape: what a test's `given` must match, field for field.
 * `hasAccountToken` may be left out, and is then taken to be `account` (tests
 * written before it existed meant a purchase with its token).
 */
export const FACT_FIELDS: Record<string, { type: string | string[]; enum?: string[]; optional?: true }> = {
  environment: { type: 'string', enum: ['Production', 'Sandbox'] },
  notificationType: nullable('string'),
  subtype: nullable('string'),
  notificationUUID: nullable('string'),
  signedDate: { type: 'number' },
  productId: nullable('string'),
  type: nullable('string'),
  originalTransactionId: nullable('string'),
  transactionId: nullable('string'),
  purchaseDate: nullable('number'),
  expiresDate: nullable('number'),
  revocationDate: nullable('number'),
  revocationReason: nullable('number'),
  inAppOwnershipType: nullable('string'),
  autoRenewStatus: nullable('number'),
  hasAccountToken: { type: 'boolean', optional: true },
  account: { type: 'boolean' },
}

const objectSchema = (fields: string[]) => ({
  type: 'object',
  properties: Object.fromEntries(fields.map((f) => [f, { type: 'string' }])),
  required: fields,
})

/** Facts plus what only the platform sees. */
interface Verified {
  facts: Facts
  /** Which atom verified it: only a transaction the app posted can be claimed. */
  kind: 'notification' | 'transaction'
  appAccountToken: string | null
  /** Whose purchase it is, or null. */
  person: string | null
  hasTransaction: boolean
  /** Where a claim on this purchase lives, if it can have one. */
  claimAt: string | null
}

/** The run's handles: a handle names one verified payload, and only in this run. */
class Handles {
  private next = 1
  private map = new Map<string, Verified>()
  add(v: Omit<Verified, 'facts'> & { facts: Omit<Facts, 'handle'> }): Facts {
    const handle = `appstore-${this.next++}`
    const facts = { handle, ...v.facts } as Facts
    this.map.set(handle, { ...v, facts })
    return facts
  }
  get(handle: unknown, op = 'entitlementApply'): Verified {
    const v = typeof handle === 'string' ? this.map.get(handle) : undefined
    if (!v) throw new Error(`${op}: that handle is not one this run verified`)
    return v
  }
}

function factsOf(v: AppStoreVerified, account: boolean): Omit<Facts, 'handle'> {
  const t = v.transaction
  return {
    source: 'appstore',
    environment: v.environment,
    notificationType: v.notificationType,
    subtype: v.subtype,
    notificationUUID: v.notificationUUID,
    signedDate: v.signedDate,
    productId: t?.productId ?? null,
    type: t?.type ?? null,
    originalTransactionId: t?.originalTransactionId ?? null,
    transactionId: t?.transactionId ?? null,
    purchaseDate: t?.purchaseDate ?? null,
    expiresDate: t?.expiresDate ?? null,
    revocationDate: t?.revocationDate ?? null,
    revocationReason: t?.revocationReason ?? null,
    inAppOwnershipType: t?.inAppOwnershipType ?? null,
    autoRenewStatus: v.renewal?.autoRenewStatus ?? null,
    hasAccountToken: Boolean(t?.appAccountToken),
    account,
  }
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

/** The record `entitlementApply` writes, from verified facts only. */
export function recordFor(v: Verified, entitlement: string, action: 'grant' | 'revoke'): EntitlementRecord {
  const f = v.facts
  return {
    person: v.person as string,
    entitlement,
    source: f.source,
    environment: f.environment,
    productId: f.productId,
    originalTransactionId: f.originalTransactionId,
    transactionId: f.transactionId,
    expiresAt: iso(f.expiresDate),
    revokedAt: action === 'revoke' ? (iso(f.revocationDate) ?? iso(f.signedDate)) : null,
    asOf: iso(f.signedDate) as string,
  }
}

/** When a revocation took effect, and as of when Apple said so. */
function revocationOf(v: Verified): { revokedAt: string; asOf: string } {
  const f = v.facts
  return { revokedAt: (iso(f.revocationDate) ?? iso(f.signedDate)) as string, asOf: iso(f.signedDate) as string }
}

/** The checks every entitlementApply makes, mocked or not. */
function admit(held: Held, handles: Handles, input: { handle?: unknown; entitlement?: unknown; action?: unknown }): { v: Verified; entitlement: string; action: 'grant' | 'revoke' } {
  const cap = held.entitlement?.cap
  if (!cap) throw new Error('entitlementApply: this procedure holds no entitlement capability')
  const v = handles.get(input.handle)
  const entitlement = input.entitlement
  if (typeof entitlement !== 'string' || !ENTITLEMENT_NAME.test(entitlement) || !cap.names.includes(entitlement)) {
    throw new Error(`entitlementApply: "${String(entitlement)}" is not an entitlement this capability records (${cap.names.join(', ')})`)
  }
  const action = input.action
  if (action !== 'grant' && action !== 'revoke') throw new Error('entitlementApply: action is "grant" or "revoke"')
  if (!v.hasTransaction) throw new Error('entitlementApply: that notification carries no transaction to record')
  return { v, entitlement, action }
}

/**
 * Does the purchase's token decide its account? Not for a family member's
 * transaction (FAMILY_SHARED): whatever token it carries, the purchase is the
 * family member's, and they claim it. Apple gives each member's transaction
 * its own originalTransactionId, so each claim is its own.
 */
const tokenDecides = (hasToken: boolean, ownership: string | null): boolean => hasToken && ownership !== 'FAMILY_SHARED'

/** Why a handle can't be claimed for the caller, or null when it can. */
function unclaimable(v: Verified, caller: ProcedureCaller): 'not-a-transaction' | 'not-signed-in' | 'has-token' | null {
  if (v.kind !== 'transaction' || !v.hasTransaction || !v.claimAt) return 'not-a-transaction'
  if (!caller.uid) return 'not-signed-in'
  if (tokenDecides(v.facts.hasAccountToken, v.facts.inAppOwnershipType)) return 'has-token'
  return null
}

/** Give a claimed purchase to `person` for the rest of the run. */
function giveTo(v: Verified, person: string): void {
  v.person = person
  v.facts.account = true
}

const VERIFY_COST = 5
const APPLY_COST = 5
const FEED_COST = 5
/** Longer than the reader's own deadline, so a slow feed is an answer (`unreachable`), not a failed run. */
const FEED_TIMEOUT_MS = 20_000

/**
 * The real atoms for what `held` grants. `caller` is the endpoint's verified
 * caller, whose person (`deps.person`) is the only one a claim can give a
 * purchase to.
 */
export function procedureAtoms(held: Held, deps: AtomDeps, caller: ProcedureCaller = NOBODY): Atoms {
  const handles = new Handles()
  const atoms: Atoms = {}
  const now = deps.now ?? (() => new Date().toISOString())
  const appstore = held.appstore
  if (appstore) {
    const verify = async (kind: Verified['kind'], v: () => Promise<AppStoreVerified>): Promise<Facts> => {
      let verified: AppStoreVerified
      try {
        verified = await v()
      } catch (e) {
        if (e instanceof AppStoreRefusal) throw new Error(`appstore: ${e.message}`)
        deps.unavailable?.()
        throw new Error('appstore: verification could not finish; try again')
      }
      const t = verified.transaction
      const token = t?.appAccountToken ?? null
      const claimAt = t ? claimPath('appstore', verified.environment, t.originalTransactionId) : null
      // Whose it is: the token's when the token decides, else whoever claimed it.
      let person: string | null
      try {
        person = token && tokenDecides(true, t?.inAppOwnershipType ?? null)
          ? await deps.personForAccountToken(token)
          : claimAt ? await deps.claims.owner(claimAt) : null
      } catch {
        deps.unavailable?.()
        throw new Error('appstore: the purchase\'s account could not be looked up; try again')
      }
      return handles.add({ facts: factsOf(verified, person !== null), kind, appAccountToken: token, person, hasTransaction: t !== null, claimAt })
    }
    atoms.appstoreNotification = defineAtom('appstoreNotification', objectSchema(['signedPayload']), undefined,
      async (input: { signedPayload: string }) => verify('notification', () => deps.appstore(appstore.cap).notification(input.signedPayload)),
      { cost: VERIFY_COST, timeoutMs: 15_000, docs: 'Verify an App Store Server Notification (v2) signedPayload.' })
    atoms.appstoreTransaction = defineAtom('appstoreTransaction', objectSchema(['signedTransaction']), undefined,
      async (input: { signedTransaction: string }) => verify('transaction', () => deps.appstore(appstore.cap).transaction(input.signedTransaction)),
      { cost: VERIFY_COST, timeoutMs: 15_000, docs: 'Verify a StoreKit 2 signed transaction.' })
  }
  const entitlement = held.entitlement
  if (entitlement) {
    atoms.entitlementApply = defineAtom('entitlementApply', objectSchema(['handle', 'entitlement', 'action']), undefined,
      async (input: { handle: string; entitlement: string; action: string }) => {
        const { v, entitlement: name, action } = admit(held, handles, input)
        // A purchase whose account comes from a claim remembers its revocations
        // on the claim record, claimed yet or not (0.7.0 re-review F1).
        const byClaim = v.claimAt !== null && !tokenDecides(v.facts.hasAccountToken, v.facts.inAppOwnershipType)
        try {
          if (byClaim && action === 'revoke') await deps.claims.noteRevocation(v.claimAt as string, name, revocationOf(v))
          if (!v.person) return { applied: false, reason: 'no-account' }
          const record = recordFor(v, name, action)
          if (byClaim && action === 'grant') {
            const known = await deps.claims.revocation(v.claimAt as string, name)
            if (known && known.asOf > record.asOf) {
              // Signed before a revocation already known: record that instead.
              await deps.entitlements(entitlement.cap.collection, { ...record, ...known }, entitlement.name, now())
              return { applied: false, reason: 'stale' }
            }
          }
          return await deps.entitlements(entitlement.cap.collection, record, entitlement.name, now())
        } catch {
          deps.unavailable?.()
          throw new Error('entitlementApply: the record could not be written; try again')
        }
      },
      { cost: APPLY_COST, timeoutMs: 10_000, docs: 'Record a grant or revocation of an entitlement from a verified handle.' })
    atoms.entitlementClaim = defineAtom('entitlementClaim', objectSchema(['handle']), undefined,
      async (input: { handle: string }) => {
        const v = handles.get(input.handle, 'entitlementClaim')
        const refused = unclaimable(v, caller)
        if (refused) return { claimed: false, reason: refused }
        let outcome
        let me: string | null
        try {
          me = await deps.person()
          if (!me) return { claimed: false, reason: 'not-signed-in' }
          outcome = await deps.claims.claim(v.claimAt as string, me, now())
        } catch {
          deps.unavailable?.()
          throw new Error('entitlementClaim: the claim could not be recorded; try again')
        }
        if (outcome === 'taken') return { claimed: false, reason: 'claimed' }
        giveTo(v, me)
        return { claimed: true }
      },
      { cost: APPLY_COST, timeoutMs: 10_000, docs: 'Claim a purchase made before sign-in for the signed-in caller; the first claim wins.' })
  }
  const outbound = held.outbound
  if (outbound) {
    atoms.feedItem = defineAtom('feedItem', objectSchema(['url', 'id']), undefined,
      async (input: { url: string; id: string }) => {
        if (!deps.feeds) throw new Error('feedItem: this host cannot read feeds')
        return deps.feeds({ capability: outbound.name, cap: outbound.cap, caller, url: input.url, id: input.id })
      },
      { cost: FEED_COST, timeoutMs: FEED_TIMEOUT_MS, docs: "Read a feed through the outbound capability: the show, and the item with this id." })
  }
  return atoms
}

/** Atom input schemas, for the transpiler's call checks at install. */
export function atomSignatures(kinds: string[]): Atoms {
  const inputs: Record<string, string[]> = {
    appstoreNotification: ['signedPayload'],
    appstoreTransaction: ['signedTransaction'],
    entitlementApply: ['handle', 'entitlement', 'action'],
    entitlementClaim: ['handle'],
    feedItem: ['url', 'id'],
  }
  return Object.fromEntries(
    kinds.flatMap((k) => PROCEDURE_ATOMS[k] ?? []).map((op) => [op, { op, inputSchema: objectSchema(inputs[op]) }])
  )
}

export class MockMismatch extends Error {}

/** A test's facts, checked against the real atom's shape. */
function givenFacts(atom: string, value: unknown, call: number): Omit<Facts, 'handle'> & { hasTransaction: boolean } {
  const where = `given.${atom}[${call}]`
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new MockMismatch(`${where}: facts, as an object`)
  const v = value as Record<string, unknown>
  const problems: string[] = []
  for (const key of Object.keys(v)) {
    if (key === 'handle' || key === 'source') problems.push(`${key} is the platform's`)
    else if (!(key in FACT_FIELDS)) problems.push(`${key} is not a fact (${Object.keys(FACT_FIELDS).join(', ')})`)
  }
  const out: Record<string, unknown> = { source: 'appstore' }
  for (const [field, spec] of Object.entries(FACT_FIELDS)) {
    if (spec.optional && !(field in v)) continue
    const types = Array.isArray(spec.type) ? spec.type : [spec.type]
    const raw = field in v ? v[field] : types.includes('null') ? null : undefined
    const typeOk = raw === null ? types.includes('null') : types.includes(typeof raw)
    if (raw === undefined || !typeOk || (spec.enum && !spec.enum.includes(raw as string))) {
      problems.push(`${field}: ${spec.enum ? spec.enum.join(' or ') : types.join(' or ')}${field in v ? '' : ' (required)'}`)
    }
    out[field] = raw
  }
  if (problems.length) throw new MockMismatch(`${where}: ${problems.join('; ')}`)
  if (!('hasAccountToken' in out)) out.hasAccountToken = out.account
  return { ...(out as Omit<Facts, 'handle'>), hasTransaction: out.productId !== null || out.originalTransactionId !== null }
}

/**
 * The platform's mocks for what `held` grants. `given` is the test's answers,
 * call by call; `calls` collects what each atom was asked.
 */
export function mockAtoms(
  held: Held,
  given: Record<string, unknown[]>,
  calls: Record<string, unknown[]>,
  mismatches: string[] = [],
  caller: ProcedureCaller = NOBODY
): Atoms {
  const handles = new Handles()
  const atoms: Atoms = {}
  // A mismatch is the TEST's mistake, so it is recorded here as well as thrown:
  // a procedure that catches the throw must not turn it into a pass.
  const mismatch = (message: string): never => {
    mismatches.push(message)
    throw new MockMismatch(message)
  }
  const next = (atom: string): unknown => {
    const list = given[atom] ?? []
    const i = (calls[atom] ?? []).length
    ;(calls[atom] ??= []).push(null)
    if (i >= list.length) mismatch(`given.${atom}: the procedure made call ${i + 1}, and the test gives ${list.length}`)
    return list[i]
  }
  const record = (atom: string, asked: unknown) => {
    const list = calls[atom]
    list[list.length - 1] = asked
  }
  if (held.appstore) {
    for (const [atom, arg] of [['appstoreNotification', 'signedPayload'], ['appstoreTransaction', 'signedTransaction']] as const) {
      atoms[atom] = defineAtom(atom, objectSchema([arg]), undefined, async (input: Record<string, string>) => {
        const answer = next(atom)
        record(atom, { [arg]: input[arg] })
        if (answer && typeof answer === 'object' && 'refused' in (answer as object)) {
          throw new Error(`appstore: the App Store payload did not verify (${String((answer as { refused: unknown }).refused)})`)
        }
        let checked: ReturnType<typeof givenFacts>
        try {
          checked = givenFacts(atom, answer, (calls[atom] ?? []).length - 1)
        } catch (e) {
          return mismatch((e as Error).message)
        }
        const { hasTransaction, ...facts } = checked
        // A tokenless purchase that already has an account was claimed: by this caller, as the test tells it.
        const byToken = tokenDecides(facts.hasAccountToken, facts.inAppOwnershipType)
        const person = !facts.account ? null : byToken || !caller.uid ? 'test-account' : testPerson(caller)
        return handles.add({
          facts,
          kind: atom === 'appstoreTransaction' ? 'transaction' : 'notification',
          appAccountToken: facts.hasAccountToken ? 'test-token' : null,
          person,
          hasTransaction,
          claimAt: hasTransaction && facts.originalTransactionId ? `test/${facts.originalTransactionId}` : null,
        })
      }, { cost: VERIFY_COST })
    }
  }
  if (held.entitlement) {
    atoms.entitlementApply = defineAtom('entitlementApply', objectSchema(['handle', 'entitlement', 'action']), undefined,
      async (input: { handle: string; entitlement: string; action: string }) => {
        ;(calls.entitlementApply ??= []).push(null)
        const { v, entitlement, action } = admit(held, handles, input)
        record('entitlementApply', { entitlement, action })
        const answers = given.entitlementApply
        const i = calls.entitlementApply.length - 1
        if (answers && i < answers.length) {
          const a = answers[i] as { applied?: unknown; reason?: unknown } | null
          const ok = a !== null && typeof a === 'object' && Object.keys(a).every((k) => k === 'applied' || k === 'reason') &&
            ((a.applied === true && a.reason === undefined) || (a.applied === false && ['stale', 'no-account', 'held'].includes(a.reason as string)))
          if (!ok) mismatch(`given.entitlementApply[${i}]: { applied: true } or { applied: false, reason: "stale" | "no-account" | "held" }`)
          return a
        }
        return v.person ? { applied: true } : { applied: false, reason: 'no-account' }
      }, { cost: APPLY_COST })
    atoms.entitlementClaim = defineAtom('entitlementClaim', objectSchema(['handle']), undefined,
      async (input: { handle: string }) => {
        ;(calls.entitlementClaim ??= []).push(null)
        const v = handles.get(input.handle, 'entitlementClaim')
        record('entitlementClaim', {})
        const answers = given.entitlementClaim
        const i = calls.entitlementClaim.length - 1
        const refused = unclaimable(v, caller)
        let answer: { claimed?: unknown; reason?: unknown } | null
        if (answers && i < answers.length) {
          answer = answers[i] as typeof answer
          const reasons = ['not-a-transaction', 'not-signed-in', 'has-token', 'claimed']
          const ok = answer !== null && typeof answer === 'object' && Object.keys(answer).every((k) => k === 'claimed' || k === 'reason') &&
            ((answer.claimed === true && answer.reason === undefined) || (answer.claimed === false && reasons.includes(answer.reason as string)))
          if (!ok) mismatch(`given.entitlementClaim[${i}]: { claimed: true } or { claimed: false, reason: ${reasons.map((r) => `"${r}"`).join(' | ')} }`)
          // A test can make a claim lose to someone else; it can't make a refused one succeed.
          if (refused && (answer as { claimed: boolean }).claimed) mismatch(`given.entitlementClaim[${i}]: the real atom answers { claimed: false, reason: "${refused}" } here`)
        } else if (refused) answer = { claimed: false, reason: refused }
        else answer = v.person && v.person !== testPerson(caller) ? { claimed: false, reason: 'claimed' } : { claimed: true }
        if ((answer as { claimed: boolean }).claimed) giveTo(v, testPerson(caller))
        return answer
      }, { cost: APPLY_COST })
  }
  const outbound = held.outbound
  if (outbound) {
    atoms.feedItem = defineAtom('feedItem', objectSchema(['url', 'id']), undefined,
      async (input: { url: string; id: string }) => {
        ;(calls.feedItem ??= []).push(null)
        record('feedItem', { url: input.url, id: input.id })
        const i = calls.feedItem.length - 1
        // What the real atom refuses without asking anyone, it refuses here too:
        // a test can't make a private feed (on the refuse list) answer.
        const refused = feedRefusal(outbound.cap, caller, input.url)
        const answers = given.feedItem
        if (answers && i < answers.length) {
          const a = answers[i]
          const problem = feedAnswerProblem(a)
          if (problem) mismatch(`given.feedItem[${i}]: ${problem}`)
          if (refused && (a as { reason?: unknown }).reason !== 'refused') {
            mismatch(`given.feedItem[${i}]: the real atom answers { show: null, item: null, reason: "refused" } here (${refused})`)
          }
          return a
        }
        if (refused) return { show: null, item: null, reason: 'refused' }
        return mismatch(`given.feedItem: the procedure made call ${i + 1}, and the test gives ${answers?.length ?? 0}`)
      }, { cost: FEED_COST })
  }
  return atoms
}
