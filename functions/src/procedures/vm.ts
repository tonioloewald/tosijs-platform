/**
 * Compiling and running a stored procedure (D30), and its install-time tests
 * (D12).
 *
 * - **Compile** (`compileProcedure`): tjs-lang's `transpile`, capped at 8 KB,
 *   with the procedure's atoms declared so a call with wrong inputs fails
 *   here. Only installed source is ever compiled, never a request.
 * - **Run** (`runProcedure`): the AST on `tjs-lang/vm-ast` (the VM with no
 *   parser), with the procedure's atoms and nothing else: no clock, no random
 *   source, no fetch, no model. Fuel-metered, with a deadline and per-atom
 *   call quotas.
 * - **Only pure core atoms.** tjs-lang's VM merges its own core atoms into
 *   every VM, and some keep state outside the run (`storeProcedure`,
 *   `agentRun` by token, `memoize`, the store atoms) whether or not a
 *   capability is passed. A procedure gets the core atoms that compute on data
 *   already in the run (`PURE_CORE_ATOMS`), its capabilities' atoms, and for
 *   every other core atom, one that refuses (0.7.0 review B1). A core atom
 *   tjs-lang adds later is refused until it is listed here.
 * - **Test** (`testProcedure`): each test runs on the same VM with the
 *   platform's mocks, and its own fuel. A procedure installs only when all
 *   pass.
 */
import { createHash } from 'crypto'
import { transpile } from 'tjs-lang/lang'
import { AgentVM, defineAtom } from 'tjs-lang/vm-ast'
import { PROCEDURE_DEFAULT_FUEL, PROCEDURE_MAX_SOURCE_BYTES, type ProcedureCaller, type ProcedureDeclaration, type ProcedureTest } from './declaration'
import { atomSignatures, mockAtoms, MockMismatch, type Atoms, type Held } from './atoms'

/** The run's deadline; atoms have their own, shorter ones. */
export const PROCEDURE_TIMEOUT_MS = 25_000
/** At most this many calls to each atom in one run. */
export const PROCEDURE_QUOTAS: Record<string, number> = {
  appstoreNotification: 2,
  appstoreTransaction: 2,
  entitlementApply: 8,
}

export type Ast = Record<string, unknown>

/**
 * The core atoms a procedure may use: control flow, variables, and operations
 * on data already in the run (tjs-lang marks each `effects: 'pure'`). Listed
 * by name, so an atom tjs-lang adds is refused until someone reads it.
 */
export const PURE_CORE_ATOMS: readonly string[] = [
  'seq', 'evaluate', 'if', 'while', 'return', 'try', 'Error',
  'varSet', 'varAssign', 'constSet', 'varGet', 'varsImport', 'varsLet', 'varsExport', 'scope', 'callLocal',
  'map', 'filter', 'reduce', 'find', 'push', 'len', 'split', 'join', 'template', 'regexMatch',
  'pick', 'omit', 'merge', 'keys', 'jsonParse', 'jsonStringify', 'hash',
]

const refusals = new WeakSet<object>()
const refusalOf = (op: string) => {
  const atom = defineAtom(
    op,
    undefined,
    undefined,
    async () => {
      throw new Error(`${op} is not available to a procedure: it can do only what its capabilities give it (D30)`)
    },
    { effects: 'pure', resolveInputs: false, docs: 'Refused: not a procedure capability.' }
  )
  refusals.add(atom)
  return atom
}
/** Is this atom one of the refusals? (Tests.) */
export const isRefusal = (atom: unknown): boolean => typeof atom === 'object' && atom !== null && refusals.has(atom)

let coreNames: string[] | null = null
/** What a procedure's VM is built from: pure core atoms, `atoms`, and a refusal for every other core atom. */
export function procedureVmAtoms(atoms: Atoms): Atoms {
  coreNames ??= Object.keys(new AgentVM({}).atoms)
  const refused: Atoms = {}
  for (const op of coreNames) if (!PURE_CORE_ATOMS.includes(op) && !(op in atoms)) refused[op] = refusalOf(op)
  return { ...refused, ...atoms }
}

export const sourceHash = (source: string): string => createHash('sha256').update(source).digest('hex').slice(0, 32)

/** The AST, or why the source does not compile. */
export function compileProcedure(source: string, kinds: string[]): { ast: Ast } | { error: string } {
  try {
    const { ast } = transpile(source, { maxSourceBytes: PROCEDURE_MAX_SOURCE_BYTES, atoms: atomSignatures(kinds) })
    return { ast: ast as unknown as Ast }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) }
  }
}

const compiled = new Map<string, Ast>()
/** Compile once per instance per source. Throws if it doesn't compile (it did at install). */
export function compiledProcedure(source: string, kinds: string[]): Ast {
  const key = `${sourceHash(source)}:${[...kinds].sort().join(',')}`
  let ast = compiled.get(key)
  if (!ast) {
    const out = compileProcedure(source, kinds)
    if ('error' in out) throw new Error(`an installed procedure no longer compiles: ${out.error}`)
    ast = out.ast
    if (compiled.size > 200) compiled.clear()
    compiled.set(key, ast)
  }
  return ast
}

export interface RunOutcome {
  result?: Record<string, unknown>
  error?: string
  fuelUsed: number
}

/** Run `ast` with `{ input, caller }` and only `atoms`. */
export async function runProcedure(
  ast: Ast,
  args: { input: unknown; caller: ProcedureCaller },
  atoms: Atoms,
  { fuel = PROCEDURE_DEFAULT_FUEL, timeoutMs = PROCEDURE_TIMEOUT_MS }: { fuel?: number; timeoutMs?: number } = {}
): Promise<RunOutcome> {
  const vm = new AgentVM(procedureVmAtoms(atoms))
  const run = await vm.run(ast as never, args, {
    fuel,
    timeoutMs,
    // No clock, random source, fetch or model: what a procedure can do is its atoms.
    capabilities: {},
    quotas: PROCEDURE_QUOTAS,
  })
  // A failed run's `result` is a truthy error object: check `error` first.
  if (run.error) return { error: run.error.message ?? String(run.error), fuelUsed: run.fuelUsed }
  const result = run.result
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return { error: 'a procedure returns an object', fuelUsed: run.fuelUsed }
  }
  return { result: result as Record<string, unknown>, fuelUsed: run.fuelUsed }
}

/** Deep equality over JSON values. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a as object).filter((k) => (a as Record<string, unknown>)[k] !== undefined)
  const kb = Object.keys(b as object).filter((k) => (b as Record<string, unknown>)[k] !== undefined)
  if (ka.length !== kb.length) return false
  return ka.every((k) => sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

const show = (v: unknown): string => {
  const text = JSON.stringify(v)
  return text === undefined ? 'undefined' : text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** Run one test; null when it passes, else why it failed. */
export async function runTest(ast: Ast, decl: ProcedureDeclaration, held: Held, test: ProcedureTest): Promise<string | null> {
  const calls: Record<string, unknown[]> = {}
  const mismatches: string[] = []
  const caller: ProcedureCaller = { uid: test.caller?.uid ?? null, roles: test.caller?.roles ?? [] }
  const out = await runProcedure(ast, { input: test.input, caller }, mockAtoms(held, test.given ?? {}, calls, mismatches, caller), {
    fuel: decl.fuel ?? PROCEDURE_DEFAULT_FUEL,
    timeoutMs: 5_000,
  })
  // A test whose facts don't fit the real atom is the test's mistake, whatever
  // it expects and whether or not the procedure caught the throw.
  if (mismatches.length) return mismatches[0]
  const e = test.expect
  if (out.error !== undefined) {
    if (e.error === undefined) return `failed: ${out.error}`
    if (!out.error.includes(e.error)) return `failed with "${out.error}", not "${e.error}"`
  } else {
    if (e.error !== undefined) return `returned ${show(out.result)}, expected an error containing "${e.error}"`
    if (e.result !== undefined && !sameJson(out.result, e.result)) return `returned ${show(out.result)}, expected ${show(e.result)}`
  }
  if (e.calls !== undefined) {
    for (const [atom, expected] of Object.entries(e.calls)) {
      const asked = calls[atom] ?? []
      if (!sameJson(asked, expected)) return `${atom} was asked ${show(asked)}, expected ${show(expected)}`
    }
  }
  return null
}

/** Compile and test a declaration. Problems, or none. */
export async function testProcedure(name: string, decl: ProcedureDeclaration, held: Held): Promise<string[]> {
  const kinds = Object.keys(held)
  const out = compileProcedure(decl.source, kinds)
  if ('error' in out) return [`procedures["${name}"].source: ${out.error}`]
  const problems: string[] = []
  for (const test of decl.tests) {
    let failure: string | null
    try {
      failure = await runTest(out.ast, decl, held, test)
    } catch (e) {
      failure = e instanceof MockMismatch ? e.message : `the test could not run: ${e instanceof Error ? e.message : String(e)}`
    }
    if (failure) problems.push(`procedures["${name}"] test "${test.name}": ${failure}`)
  }
  return problems
}
