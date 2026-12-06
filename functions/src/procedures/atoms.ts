/**
 * The atoms a procedure's capabilities give it (D30, #4842), real and mocked.
 *
 * `appstore`:
 *   appstoreNotification({ signedPayload })     → facts
 *   appstoreTransaction({ signedTransaction })  → facts
 *
 * `entitlement`:
 *   entitlementApply({ handle, entitlement, action })  → { applied, reason? }
 *
 * The facts are what Apple signed, in Apple's own names and values (dates in
 * ms), plus `handle`, `environment` and `account` (whether the purchase's
 * appAccountToken names an account on this host). The procedure decides from
 * them; it cannot change them. `entitlementApply` takes the HANDLE, so the
 * record's account, product, expiry and environment come from what Apple
 * signed, and the procedure picks only which entitlement and whether to
 * `grant` or `revoke`.
 *
 * `applied: false` comes with a reason: `no-account` (the token names nobody
 * here) or `stale` (the record already reflects something Apple signed
 * later). Anything else wrong is the procedure's mistake and ends the run.
 *
 * The mocks are the platform's (D12): a test supplies the facts, the mock
 * checks they have the real atom's shape, and records what was asked.
 */
import { defineAtom } from 'tjs-lang/vm-ast'
import { PROCEDURE_ATOMS } from './declaration'
import { AppStoreRefusal, type AppStoreVerified, type AppStoreVerifier } from './appstore'
import { ENTITLEMENT_NAME, type AppStoreCapability, type EntitlementCapability } from './kinds'
import type { EntitlementRecord, EntitlementWrite } from './entitlement'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Atom = any
export type Atoms = Record<string, Atom>

/** The capabilities one procedure holds, by kind, as its grant approved them. */
export interface Held {
  appstore?: { name: string; cap: AppStoreCapability }
  entitlement?: { name: string; cap: EntitlementCapability }
}

export interface AtomDeps {
  appstore: (cap: AppStoreCapability) => AppStoreVerifier
  uidForAccountToken: (token: string) => Promise<string | null>
  entitlements: EntitlementWrite
  /** When the platform writes, as ISO. */
  now?: () => string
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
  account: boolean
}

const nullable = (type: string) => ({ type: [type, 'null'] })
/** The facts' shape: what a test's `given` must match, field for field. */
export const FACT_FIELDS: Record<string, { type: string | string[]; enum?: string[] }> = {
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
  appAccountToken: string | null
  uid: string | null
  hasTransaction: boolean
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
  get(handle: unknown): Verified {
    const v = typeof handle === 'string' ? this.map.get(handle) : undefined
    if (!v) throw new Error('entitlementApply: that handle is not one this run verified')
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
    account,
  }
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())

/** The record `entitlementApply` writes, from verified facts only. */
export function recordFor(v: Verified, entitlement: string, action: 'grant' | 'revoke'): EntitlementRecord {
  const f = v.facts
  return {
    uid: v.uid as string,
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

const VERIFY_COST = 5
const APPLY_COST = 5

/** The real atoms for what `held` grants. */
export function procedureAtoms(held: Held, deps: AtomDeps): Atoms {
  const handles = new Handles()
  const atoms: Atoms = {}
  const appstore = held.appstore
  if (appstore) {
    const verify = async (v: () => Promise<AppStoreVerified>): Promise<Facts> => {
      let verified: AppStoreVerified
      try {
        verified = await v()
      } catch (e) {
        throw e instanceof AppStoreRefusal ? new Error(`appstore: ${e.message}`) : new Error('appstore: verification could not finish; try again')
      }
      const token = verified.transaction?.appAccountToken ?? null
      const uid = token ? await deps.uidForAccountToken(token) : null
      return handles.add({ facts: factsOf(verified, uid !== null), appAccountToken: token, uid, hasTransaction: verified.transaction !== null })
    }
    atoms.appstoreNotification = defineAtom('appstoreNotification', objectSchema(['signedPayload']), undefined,
      async (input: { signedPayload: string }) => verify(() => deps.appstore(appstore.cap).notification(input.signedPayload)),
      { cost: VERIFY_COST, timeoutMs: 15_000, docs: 'Verify an App Store Server Notification (v2) signedPayload.' })
    atoms.appstoreTransaction = defineAtom('appstoreTransaction', objectSchema(['signedTransaction']), undefined,
      async (input: { signedTransaction: string }) => verify(() => deps.appstore(appstore.cap).transaction(input.signedTransaction)),
      { cost: VERIFY_COST, timeoutMs: 15_000, docs: 'Verify a StoreKit 2 signed transaction.' })
  }
  const entitlement = held.entitlement
  if (entitlement) {
    atoms.entitlementApply = defineAtom('entitlementApply', objectSchema(['handle', 'entitlement', 'action']), undefined,
      async (input: { handle: string; entitlement: string; action: string }) => {
        const { v, entitlement: name, action } = admit(held, handles, input)
        if (!v.uid) return { applied: false, reason: 'no-account' }
        try {
          return await deps.entitlements(entitlement.cap.collection, recordFor(v, name, action), entitlement.name, (deps.now ?? (() => new Date().toISOString()))())
        } catch {
          throw new Error('entitlementApply: the record could not be written; try again')
        }
      },
      { cost: APPLY_COST, timeoutMs: 10_000, docs: 'Record a grant or revocation of an entitlement from a verified handle.' })
  }
  return atoms
}

/** Atom input schemas, for the transpiler's call checks at install. */
export function atomSignatures(kinds: string[]): Atoms {
  const inputs: Record<string, string[]> = {
    appstoreNotification: ['signedPayload'],
    appstoreTransaction: ['signedTransaction'],
    entitlementApply: ['handle', 'entitlement', 'action'],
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
    const types = Array.isArray(spec.type) ? spec.type : [spec.type]
    const raw = field in v ? v[field] : types.includes('null') ? null : undefined
    const typeOk = raw === null ? types.includes('null') : types.includes(typeof raw)
    if (raw === undefined || !typeOk || (spec.enum && !spec.enum.includes(raw as string))) {
      problems.push(`${field}: ${spec.enum ? spec.enum.join(' or ') : types.join(' or ')}${field in v ? '' : ' (required)'}`)
    }
    out[field] = raw
  }
  if (problems.length) throw new MockMismatch(`${where}: ${problems.join('; ')}`)
  return { ...(out as Omit<Facts, 'handle'>), hasTransaction: out.productId !== null || out.originalTransactionId !== null }
}

/**
 * The platform's mocks for what `held` grants. `given` is the test's answers,
 * call by call; `calls` collects what each atom was asked.
 */
export function mockAtoms(held: Held, given: Record<string, unknown[]>, calls: Record<string, unknown[]>, mismatches: string[] = []): Atoms {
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
        return handles.add({ facts, appAccountToken: null, uid: facts.account ? 'test-account' : null, hasTransaction })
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
            ((a.applied === true && a.reason === undefined) || (a.applied === false && (a.reason === 'stale' || a.reason === 'no-account')))
          if (!ok) mismatch(`given.entitlementApply[${i}]: { applied: true } or { applied: false, reason: "stale" | "no-account" }`)
          return a
        }
        return v.uid ? { applied: true } : { applied: false, reason: 'no-account' }
      }, { cost: APPLY_COST })
  }
  return atoms
}
