/**
 * Procedures at install (D30, D12): the self-test gate.
 *
 * The gate compiles each procedure and runs its tests on the platform's
 * mocks, before anything is decided, so a procedure whose tests fail is never
 * recorded. It loads tjs-lang's VM, so its callers import it on first use
 * (approvals.ts holds what the install decision needs).
 */
import type { Manifest } from '../install/manifest'
import { heldFor } from './approvals'
import { testProcedure } from './vm'

export { heldFor, procedureApprovals } from './approvals'

/** Compile and test every procedure in a (valid) manifest; the problems, or none. */
export async function procedureGate(manifest: Manifest): Promise<string[]> {
  const problems: string[] = []
  for (const [name, decl] of Object.entries(manifest.procedures ?? {})) {
    problems.push(...(await testProcedure(name, decl, heldFor(decl.capabilities, manifest.capabilities ?? {}))))
  }
  return problems
}
