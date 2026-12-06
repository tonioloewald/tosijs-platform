/**
 * The capability kinds a procedure holds (D30, #4842): their declarations and
 * the checks on them. They act with the host's authority, so each does one
 * thing, with facts the platform owns.
 *
 * `appstore`: verify what Apple signed.
 *
 *   "longtime:appstore": {
 *     "kind": "appstore",
 *     "bundleId": "com.example.longtime",
 *     "appAppleId": 1234567890,              // required with Production
 *     "environments": ["Production", "Sandbox"]
 *   }
 *
 * `entitlement`: record what a verified purchase entitles an account to.
 *
 *   "longtime:entitlements": {
 *     "kind": "entitlement",
 *     "collection": "longtime:entitlement",  // declared by this manifest
 *     "names": ["unlimited", "cloud"]
 *   }
 *
 * Neither takes `access`: only a procedure that declares one exercises it, and
 * who may call that procedure is its own `invoke`.
 */

export const APPSTORE_ENVIRONMENTS = ['Production', 'Sandbox'] as const
export type AppStoreEnvironment = (typeof APPSTORE_ENVIRONMENTS)[number]

export interface AppStoreCapability {
  kind: 'appstore'
  bundleId: string
  appAppleId?: number
  environments: AppStoreEnvironment[]
}

export interface EntitlementCapability {
  kind: 'entitlement'
  collection: string
  names: string[]
}

export const ENTITLEMENT_NAME = /^[a-z][a-z0-9_-]{0,39}$/
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

function closedKeys(cap: Record<string, unknown>, keys: string[], where: string): string[] {
  return Object.keys(cap)
    .filter((k) => !keys.includes(k))
    .map((k) =>
      k === 'access'
        ? `${where}.access: a ${String(cap.kind)} capability is exercised only by the procedures that declare it; who may call one is the procedure's "invoke"`
        : `${where}.${k}: not a field of a ${String(cap.kind)} capability (${keys.join(', ')})`
    )
}

export function appstoreProblems(cap: Record<string, unknown>, where: string): string[] {
  const problems = closedKeys(cap, ['kind', 'bundleId', 'appAppleId', 'environments', 'description'], where)
  if (typeof cap.bundleId !== 'string' || !BUNDLE_ID.test(cap.bundleId)) {
    problems.push(`${where}.bundleId: the app's bundle identifier, e.g. "com.example.app"`)
  }
  const envs = cap.environments
  if (!Array.isArray(envs) || envs.length === 0 || envs.some((e) => !(APPSTORE_ENVIRONMENTS as readonly unknown[]).includes(e)) || new Set(envs).size !== envs.length) {
    problems.push(`${where}.environments: which of ${APPSTORE_ENVIRONMENTS.join(', ')} to accept, each once`)
  }
  if (cap.appAppleId !== undefined && (!Number.isSafeInteger(cap.appAppleId) || (cap.appAppleId as number) <= 0)) {
    problems.push(`${where}.appAppleId: the app's Apple ID, a number`)
  }
  if (Array.isArray(envs) && envs.includes('Production') && cap.appAppleId === undefined) {
    problems.push(`${where}.appAppleId: required to accept Production (Apple checks it there)`)
  }
  return problems
}

export const isAppStoreCapability = (cap: unknown): cap is AppStoreCapability =>
  isObject(cap) && cap.kind === 'appstore' && appstoreProblems(cap, '').length === 0

/**
 * `collections` is the manifest's own. The collection an entitlement writes
 * must be its manifest's, and must take writes from nowhere else: a role that
 * could write it could grant itself anything.
 */
export function entitlementProblems(cap: Record<string, unknown>, where: string, collections: Record<string, unknown>): string[] {
  const problems = closedKeys(cap, ['kind', 'collection', 'names', 'description'], where)
  const names = cap.names
  if (!Array.isArray(names) || names.length === 0 || new Set(names).size !== names.length || names.some((n) => typeof n !== 'string' || !ENTITLEMENT_NAME.test(n))) {
    problems.push(`${where}.names: the entitlements it may record, each once (lower case: a letter, then letters, digits, _ or -)`)
  }
  const name = cap.collection
  const collection = typeof name === 'string' ? collections[name] : undefined
  if (!isObject(collection)) {
    problems.push(`${where}.collection: a collection this manifest declares`)
    return problems
  }
  const c = collection as Record<string, unknown>
  const at = `${where}.collection "${String(name)}"`
  const writers = Array.isArray(c.access) ? c.access.filter((r) => isObject(r) && r.write !== undefined).map((r) => (r as { role?: unknown }).role) : []
  if (writers.length) problems.push(`${at}: grants write to ${writers.join(', ')}; only the entitlement capability may write entitlements`)
  for (const key of ['immutable', 'blob', 'derive', 'unique', 'cacheLatencySeconds'] as const) {
    if (c[key] !== undefined) problems.push(`${at}: may not declare "${key}" (the platform writes its rows whole, and reads must be fresh)`)
  }
  const envelope = isObject(c.envelope) ? c.envelope : {}
  if (envelope.seq || envelope.version) problems.push(`${at}: may not declare envelope.seq or envelope.version`)
  return problems
}

export const isEntitlementCapability = (cap: unknown): cap is EntitlementCapability =>
  isObject(cap) && cap.kind === 'entitlement' && typeof cap.collection === 'string' && Array.isArray(cap.names) && cap.names.every((n) => typeof n === 'string' && ENTITLEMENT_NAME.test(n))
