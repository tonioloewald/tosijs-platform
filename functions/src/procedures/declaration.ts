/**
 * Stored procedures in a manifest (D30, #4842): what a manifest may declare,
 * and the pure validator for it.
 *
 *   "procedures": {
 *     "longtime:appstore-notification": {
 *       "source": "function notification({ input, caller }) { … }",
 *       "capabilities": ["longtime:appstore", "longtime:entitlements"],
 *       "invoke": [{ "role": "public" }],
 *       "tests": [{ "name": "…", "input": {…}, "given": {…}, "expect": {…} }]
 *     }
 *   }
 *
 * - **source:** ajs, at most 8 KB. The entry (the last function) is called
 *   with `{ input, caller }`: `input` is the request body, `caller` is
 *   `{ uid, person, roles }`: the sign-in, whose it is (D34; null until they
 *   first hold something), and their roles; uid is null when nobody is signed
 *   in. Rows and purchases are the person's. The caller is data for the
 *   procedure's own decisions, never authority (D30).
 * - **capabilities:** the names of capabilities this manifest declares. They
 *   are all the procedure can do; each kind gives it atoms (kinds.ts).
 * - **invoke:** who may call it, by role; `public` is anyone.
 * - **tests:** at least one. They run at install against the platform's mocks,
 *   and a procedure whose tests fail is not installed (D12).
 * - **fuel:** the VM budget per run (default 1000, at most 5000).
 * - **description** (optional): what the proposer says it does, shown on the
 *   approval page and in the review pack as their words (#4921). Not part of
 *   what is approved: changing it changes nothing the procedure does.
 */
import { createHash } from 'crypto'
import { refuseDeclaration } from '../collections/namespace'
import { isOutboundRead } from '../install/outbound-capability'

/**
 * A procedure version's name: what /run logs, the approval page shows and GET
 * /install lists. One function, so the three always agree (0.7.0 re-review m8).
 */
export const sourceHash = (source: string): string => createHash('sha256').update(source).digest('hex').slice(0, 32)

export const PROCEDURE_MAX_SOURCE_BYTES = 8192
export const PROCEDURE_DEFAULT_FUEL = 1000
export const PROCEDURE_MAX_FUEL = 5000
export const PROCEDURE_MAX_TESTS = 50
/** A proposer's explanation of a procedure or a capability (#4921). */
export const DESCRIPTION_MAX_CHARS = 2000

/** Why a `description` can't be installed, or null. */
export const descriptionProblem = (value: unknown, where: string): string | null =>
  value === undefined
    ? null
    : typeof value !== 'string' || value.trim() === '' || value.length > DESCRIPTION_MAX_CHARS
      ? `${where}.description: plain text, 1 to ${DESCRIPTION_MAX_CHARS} characters`
      : null

/** Capability kinds a procedure may hold, and the atoms each gives it. */
export const PROCEDURE_ATOMS: Record<string, readonly string[]> = {
  appstore: ['appstoreNotification', 'appstoreTransaction'],
  entitlement: ['entitlementApply', 'entitlementClaim'],
  // Read a feed through the capability's own checks (D32).
  outbound: ['feedItem'],
}
export const PROCEDURE_CAPABILITY_KINDS = Object.keys(PROCEDURE_ATOMS)

export interface ProcedureCaller {
  /** The sign-in, or null when nobody is signed in. */
  uid: string | null
  /** Whose sign-in it is, or null when they hold nothing yet (D34, #5033). */
  person: string | null
  roles: string[]
}

export interface ProcedureTest {
  name: string
  input: unknown
  caller?: Partial<ProcedureCaller>
  /** What each capability atom answers, call by call (the facts; the platform's mocks fix the shape). */
  given?: Record<string, unknown[]>
  expect: {
    /** The procedure's result, exactly. */
    result?: Record<string, unknown>
    /** A run that fails, with this in its message. */
    error?: string
    /** What each capability atom was asked, call by call. */
    calls?: Record<string, unknown[]>
  }
}

export interface ProcedureDeclaration {
  source: string
  capabilities: string[]
  invoke: Array<{ role: string }>
  tests: ProcedureTest[]
  fuel?: number
  description?: string
}

/**
 * What a configurator approves: everything that decides what the procedure
 * does, which is all of it but the tests. A change to any of it on an upgrade
 * waits for approval, as an added capability does (D30).
 */
export interface ProcedureApproval {
  kind: 'procedure'
  source: string
  capabilities: string[]
  invoke: Array<{ role: string }>
  fuel: number
}

export const approvalOf = (decl: ProcedureDeclaration): ProcedureApproval => ({
  kind: 'procedure',
  source: decl.source,
  capabilities: [...decl.capabilities],
  invoke: decl.invoke.map(({ role }) => ({ role })),
  fuel: decl.fuel ?? PROCEDURE_DEFAULT_FUEL,
})

/** The name an approval entry goes by beside capabilities (a space, so no capability can collide). */
export const approvalName = (procedure: string): string => `procedure ${procedure}`

const DECL_KEYS = ['source', 'capabilities', 'invoke', 'tests', 'fuel', 'description']
const TEST_KEYS = ['name', 'input', 'caller', 'given', 'expect']
const EXPECT_KEYS = ['result', 'error', 'calls']

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Every problem with `m.procedures`, as messages. `capabilities` is the
 * manifest's own declarations (already validated on their own).
 */
export function procedureProblems(
  procedures: unknown,
  { namespace, capabilities, knownRoles }: { namespace: string; capabilities: Record<string, { kind?: unknown }>; knownRoles: readonly string[] }
): string[] {
  if (procedures === undefined) return []
  if (!isObject(procedures)) return ['"procedures" must be an object keyed by name']
  const problems: string[] = []
  for (const [name, raw] of Object.entries(procedures)) {
    const where = `procedures["${name}"]`
    const refusal = namespace ? refuseDeclaration(namespace, name) : null
    if (refusal) problems.push(`${where}: ${refusal.message}`)
    if (!isObject(raw)) {
      problems.push(`${where}: must be an object`)
      continue
    }
    for (const key of Object.keys(raw)) {
      if (!DECL_KEYS.includes(key)) problems.push(`${where}.${key}: not a procedure field (${DECL_KEYS.join(', ')})`)
    }

    if (typeof raw.source !== 'string' || raw.source.trim() === '') {
      problems.push(`${where}.source: the procedure's ajs, as a string`)
    } else if (Buffer.byteLength(raw.source, 'utf8') > PROCEDURE_MAX_SOURCE_BYTES) {
      problems.push(`${where}.source: ${Buffer.byteLength(raw.source, 'utf8')} bytes, over the ${PROCEDURE_MAX_SOURCE_BYTES}-byte limit`)
    }

    const kinds = new Set<string>()
    if (!Array.isArray(raw.capabilities)) {
      problems.push(`${where}.capabilities: an array of the manifest's capability names (may be empty)`)
    } else {
      for (const cap of raw.capabilities) {
        const declared = typeof cap === 'string' ? capabilities[cap] : undefined
        if (!declared) {
          problems.push(`${where}.capabilities: "${String(cap)}" is not a capability this manifest declares`)
          continue
        }
        const kind = String(declared.kind)
        if (!PROCEDURE_CAPABILITY_KINDS.includes(kind)) {
          problems.push(`${where}.capabilities: "${cap}" is a ${kind} capability, which a procedure cannot hold (${PROCEDURE_CAPABILITY_KINDS.join(', ')})`)
        } else if (kind === 'outbound' && !isOutboundRead(declared)) {
          problems.push(`${where}.capabilities: "${cap}" is declared ahead of time and grants nothing; a procedure holds an outbound capability that says what it reads (accept, maxBytes, perHostPerMinute)`)
        } else if (kinds.has(kind)) {
          problems.push(`${where}.capabilities: two ${kind} capabilities; a procedure holds at most one of each kind`)
        }
        kinds.add(kind)
      }
    }
    const atoms = [...kinds].flatMap((k) => PROCEDURE_ATOMS[k] ?? [])

    if (!Array.isArray(raw.invoke) || raw.invoke.length === 0) {
      problems.push(`${where}.invoke: who may call it, as [{ "role": … }]; "public" is anyone. A procedure nobody may call is a mistake`)
    } else {
      raw.invoke.forEach((rule, i) => {
        const role = isObject(rule) ? rule.role : undefined
        if (typeof role !== 'string' || !knownRoles.includes(role)) {
          problems.push(`${where}.invoke[${i}].role: "${String(role)}" is not a role this host defines`)
        }
        if (isObject(rule) && Object.keys(rule).some((k) => k !== 'role')) {
          problems.push(`${where}.invoke[${i}]: only "role" is understood`)
        }
      })
    }

    const described = descriptionProblem(raw.description, where)
    if (described) problems.push(described)

    if (raw.fuel !== undefined && (!Number.isInteger(raw.fuel) || (raw.fuel as number) < 1 || (raw.fuel as number) > PROCEDURE_MAX_FUEL)) {
      problems.push(`${where}.fuel: a whole number from 1 to ${PROCEDURE_MAX_FUEL}`)
    }

    if (!Array.isArray(raw.tests) || raw.tests.length === 0) {
      problems.push(`${where}.tests: at least one; a procedure is installed only when its own tests pass (D12)`)
    } else if (raw.tests.length > PROCEDURE_MAX_TESTS) {
      problems.push(`${where}.tests: at most ${PROCEDURE_MAX_TESTS}`)
    } else {
      const names = new Set<string>()
      raw.tests.forEach((test, i) => {
        const tw = `${where}.tests[${i}]`
        if (!isObject(test)) {
          problems.push(`${tw}: must be an object`)
          return
        }
        for (const key of Object.keys(test)) {
          if (!TEST_KEYS.includes(key)) problems.push(`${tw}.${key}: not a test field (${TEST_KEYS.join(', ')})`)
        }
        if (typeof test.name !== 'string' || test.name === '') problems.push(`${tw}.name: required`)
        else if (names.has(test.name)) problems.push(`${tw}.name: "${test.name}" is used twice`)
        else names.add(test.name)
        if (!('input' in test)) problems.push(`${tw}.input: required (the request body the test sends)`)
        if (test.caller !== undefined) {
          const c = test.caller
          const ok =
            isObject(c) &&
            Object.keys(c).every((k) => k === 'uid' || k === 'person' || k === 'roles') &&
            [c.uid, c.person].every((id) => id === undefined || id === null || typeof id === 'string') &&
            (c.roles === undefined || (Array.isArray(c.roles) && c.roles.every((r) => typeof r === 'string')))
          if (!ok) problems.push(`${tw}.caller: { uid?: string | null, person?: string | null, roles?: string[] }`)
        }
        for (const [field, value] of [['given', test.given], ['expect.calls', isObject(test.expect) ? test.expect.calls : undefined]] as const) {
          if (value === undefined) continue
          if (!isObject(value)) {
            problems.push(`${tw}.${field}: an object keyed by atom name`)
            continue
          }
          for (const [atom, list] of Object.entries(value)) {
            if (!atoms.includes(atom)) problems.push(`${tw}.${field}.${atom}: not an atom this procedure holds (${atoms.join(', ') || 'none'})`)
            if (!Array.isArray(list)) problems.push(`${tw}.${field}.${atom}: an array, one entry per call`)
          }
        }
        if (!isObject(test.expect)) {
          problems.push(`${tw}.expect: required — { result?, error?, calls? }`)
        } else {
          for (const key of Object.keys(test.expect)) {
            if (!EXPECT_KEYS.includes(key)) problems.push(`${tw}.expect.${key}: not an expectation (${EXPECT_KEYS.join(', ')})`)
          }
          const e = test.expect
          if (e.result === undefined && e.error === undefined && e.calls === undefined) {
            problems.push(`${tw}.expect: expects nothing, so it tests nothing`)
          }
          if (e.result !== undefined && e.error !== undefined) problems.push(`${tw}.expect: a result or an error, not both`)
          if (e.result !== undefined && !isObject(e.result)) problems.push(`${tw}.expect.result: a procedure returns an object`)
          if (e.error !== undefined && (typeof e.error !== 'string' || e.error === '')) problems.push(`${tw}.expect.error: text the error must contain`)
        }
      })
    }
  }
  return problems
}
