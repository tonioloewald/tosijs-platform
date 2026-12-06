/**
 * Procedures at install (D30, D12): the self-test gate, and what a
 * configurator approves.
 *
 * The gate compiles each procedure and runs its tests on the platform's
 * mocks, before anything is decided, so a procedure whose tests fail is never
 * recorded. Approval works as it does for capabilities (apply.ts): a first
 * install approves everything; on an upgrade, a new or changed procedure is
 * outstanding until approved by content.
 */
import type { CapabilityDeclaration, Manifest } from '../install/manifest'
import { approvalName, approvalOf, type ProcedureApproval, type ProcedureDeclaration } from './declaration'
import { isAppStoreCapability, isEntitlementCapability } from './kinds'
import type { Held } from './atoms'
import { testProcedure } from './vm'

/** The capabilities `names` grant, by kind. Names that aren't procedure kinds are skipped (validation refuses them). */
export function heldFor(names: readonly string[], capabilities: Record<string, CapabilityDeclaration>): Held {
  const held: Held = {}
  for (const name of names) {
    const cap = capabilities[name]
    if (isAppStoreCapability(cap)) held.appstore = { name, cap }
    else if (isEntitlementCapability(cap)) held.entitlement = { name, cap }
  }
  return held
}

/** Compile and test every procedure in a (valid) manifest; the problems, or none. */
export async function procedureGate(manifest: Manifest): Promise<string[]> {
  const problems: string[] = []
  for (const [name, decl] of Object.entries(manifest.procedures ?? {})) {
    problems.push(...(await testProcedure(name, decl, heldFor(decl.capabilities, manifest.capabilities ?? {}))))
  }
  return problems
}

/** What approving a manifest's procedures means, keyed beside its capabilities. */
export function procedureApprovals(procedures: Record<string, ProcedureDeclaration> = {}): Record<string, ProcedureApproval> {
  return Object.fromEntries(Object.entries(procedures).map(([name, decl]) => [approvalName(name), approvalOf(decl)]))
}
