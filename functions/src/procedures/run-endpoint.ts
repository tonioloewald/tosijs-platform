/**
 * `/run`: call an installed stored procedure (D30). The first piece of the
 * universal stored-ajs endpoint (ROADMAP Phase 1).
 *
 *   POST /run/<ns:name>      body: the procedure's input, as JSON
 *   POST /run?p=<ns:name>    the same
 *
 * → 200 with what the procedure returned. The procedure is the one its
 * namespace's grant approved (`grant.procedures`), with the capabilities that
 * grant approved; a revoked grant serves nothing.
 *
 * - **404:** no such procedure here, or its `invoke` doesn't admit the caller:
 *   one answer, so a caller learns neither which exist nor who may call them (#5061).
 * - **400:** the body isn't what the procedure takes (its declared input).
 * - **422:** the procedure failed, with its message: a payload that did not
 *   verify, a policy that raised an error, fuel exhausted.
 * - **503:** a capability could not finish (a store unreachable): retry.
 *   Stores retry anything but a 2xx, which is what an unrecorded
 *   notification needs.
 *
 * Every call is logged with the procedure's name and the hash of its source
 * (UNIVERSAL-ENDPOINT §9.11), never its input.
 */
import type { Handler } from '../http'
import { dataStore, type DataStore } from '../datastore'
import { getUserRoles, optionsResponse } from '../utilities'
import { fail, noStore, oneAnswerIfUnsigned } from '../errors'
import { log } from '../log'
import { parseCollection } from '../collections/namespace'
import type { UserRoles } from '../collections/roles'
import type { Grant } from '../install/apply'
import { approvalName, PROCEDURE_CAPABILITY_KINDS, type ProcedureApproval, type ProcedureCaller } from './declaration'
import { heldFor } from './approvals'
import { procedureAtoms, type Atoms, type Held } from './atoms'
import { compiledProcedure, runProcedure, sourceHash } from './vm'
import { verifierFor } from './appstore'
import { personForAccountToken } from '../account-token'
import { withPerson } from '../persons'
import { entitlementWriter } from './entitlement'
import { purchaseClaims } from './purchase-claim'
import { feedReader } from '../preview/feed-reader'

/** feedItem for /run (D32): one reader per instance, so its cache serves every run (0.8.0 review m1). */
const runFeeds = feedReader()

/** How long an instance trusts a grant it read; an install takes effect within this. */
const GRANT_TTL_MS = 30_000
/** A procedure's input is a request body, not a file. */
export const RUN_MAX_BODY_BYTES = 256 * 1024

export interface RunDeps {
  store: Pick<DataStore, 'get'>
  roles: (req: Parameters<Handler>[0]) => Promise<UserRoles>
  /** `run`: the app (the procedure's namespace, one installed manifest), and who is really calling. */
  atoms: (held: Held, caller: ProcedureCaller, unavailable: () => void, run: { app: string; who: UserRoles }) => Atoms
  now?: () => number
}

type Cached = { at: number; grant: Grant | null }

/** The procedure's name, from `?p=` or the path after `/run/`. */
export function procedureNameOf(path: string | undefined, query: unknown): string | null {
  const p = (query as { p?: unknown } | undefined)?.p
  let raw: string
  if (typeof p === 'string' && p !== '') raw = p
  else {
    raw = (path ?? '').replace(/^\/+/, '').replace(/^run(\/|$)/, '')
    try {
      raw = decodeURIComponent(raw)
    } catch {
      return null
    }
  }
  const parsed = parseCollection(raw)
  return parsed instanceof Error || !parsed.namespace || raw.includes('/') ? null : raw
}

export function runHandler(deps: RunDeps): Handler {
  const grants = new Map<string, Cached>()
  const grantOf = async (namespace: string): Promise<Grant | null> => {
    const now = (deps.now ?? Date.now)()
    const cached = grants.get(namespace)
    if (cached && now - cached.at < GRANT_TTL_MS) return cached.grant
    const doc = await deps.store.get(`grant/${namespace}`)
    const grant = doc.exists ? (doc.data as unknown as Grant) : null
    if (grants.size > 1000) grants.clear()
    grants.set(namespace, { at: now, grant })
    return grant
  }

  return async (req, res) => {
    noStore(res)
    if (optionsResponse(req, res, ['OPTIONS', 'POST'])) return
    const who = await deps.roles(req)
    // D35 (#5065): an unsigned caller's every failure below is the one 404,
    // whatever it was, the procedure's own error included (its words go to
    // nobody but a signed-in caller). A signed-in caller gets what it can act on.
    oneAnswerIfUnsigned(res, who)

    const name = procedureNameOf(req.path, req.query)
    if (!name) {
      fail(res, 404, 'not-found', 'name a procedure: POST /run/<namespace:name>')
      return
    }
    const namespace = name.slice(0, name.indexOf(':'))
    const grant = await grantOf(namespace)
    const live = grant && (grant.status === 'active' || grant.status === 'pending')
    const approved: ProcedureApproval | undefined = live ? grant.procedures?.[approvalName(name)] : undefined
    // One answer for "not installed" and "not yours to call": a 403 would tell
    // any caller which procedures exist, and naming who may call one would
    // tell them which roles to go after (D35, #5061). Like /doc's 404.
    const noSuchProcedure = () => fail(res, 404, 'not-found', `no procedure "${name}" is installed here`)
    if (!grant || !approved || approved.kind !== 'procedure') {
      noSuchProcedure()
      return
    }

    const caller: ProcedureCaller = { uid: who.principal?.uid ?? null, person: who.person ?? null, roles: [...who.roles] }
    const holds = new Set<string>(['public', ...caller.roles])
    if (!approved.invoke.some(({ role }) => holds.has(role))) {
      noSuchProcedure()
      return
    }

    const raw = (req as unknown as { rawBody?: Buffer }).rawBody
    if (raw && raw.length > RUN_MAX_BODY_BYTES) {
      fail(res, 413, 'bad-request', `the body is over ${RUN_MAX_BODY_BYTES} bytes`)
      return
    }
    const input = req.body
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      fail(res, 400, 'bad-request', "the body is the procedure's input: a JSON object")
      return
    }

    const capabilities = grant.capabilities ?? {}
    const held = heldFor(approved.capabilities, capabilities)
    const kinds = Object.keys(held)
    if (kinds.length !== approved.capabilities.length || kinds.some((k) => !PROCEDURE_CAPABILITY_KINDS.includes(k))) {
      log.error(`run: ${name} names a capability its grant does not hold as approved`)
      fail(res, 500, 'internal', `"${name}" can't run on this host right now`)
      return
    }

    const version = sourceHash(approved.source)
    let ast
    try {
      ast = compiledProcedure(approved.source, kinds)
    } catch (e) {
      log.error(`run: ${name} (${version}) does not compile`, e)
      fail(res, 500, 'internal', `"${name}" can't run on this host right now`)
      return
    }

    let capabilityDown = false
    const out = await runProcedure(ast, { input, caller }, deps.atoms(held, caller, () => (capabilityDown = true), { app: namespace, who }), { fuel: approved.fuel })
    if (out.error !== undefined) {
      // Classified by what happened, not by the message, which the author
      // writes (#4885): the VM refuses a mismatched input before any fuel is
      // spent, and a capability says itself when it could not finish.
      const badInput = out.fuelUsed === 0 && /^Input validation failed/.test(out.error)
      const status = badInput ? 400 : capabilityDown ? 503 : 422
      log.info(`run: ${name} (${version}) failed ${status}, fuel ${Math.round(out.fuelUsed)}`)
      if (status === 503) res.set('Retry-After', '60')
      fail(res, status, status === 400 ? 'bad-request' : status === 503 ? 'internal' : 'refused', out.error)
      return
    }
    log.info(`run: ${name} (${version}) ok, fuel ${Math.round(out.fuelUsed)}`)
    res.status(200).json(out.result)
  }
}

export const handleRun: Handler = runHandler({
  store: dataStore,
  roles: getUserRoles,
  atoms: (held, caller, unavailable, { app, who }) =>
    procedureAtoms(
      held,
      {
        appstore: verifierFor,
        personForAccountToken: (token) => personForAccountToken(token, app, dataStore),
        person: async () => (await withPerson(dataStore, who)).person ?? null,
        entitlements: entitlementWriter(dataStore),
        claims: purchaseClaims(dataStore, app),
        feeds: runFeeds,
        unavailable,
      },
      caller
    ),
})
