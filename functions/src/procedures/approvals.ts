/**
 * What a configurator approves of a manifest's procedures, and which
 * capabilities a procedure holds (D30). Kept apart from install.ts, which runs
 * the tests on tjs-lang's VM: the install decision (apply.ts) needs only this,
 * so loading it never loads the VM or Apple's library (0.7.0 review M4).
 */
import type { CapabilityDeclaration } from '../install/manifest'
import { approvalName, approvalOf, type ProcedureApproval, type ProcedureDeclaration } from './declaration'
import { isAppStoreCapability, isEntitlementCapability } from './kinds'
import { isOutboundRead } from '../install/outbound-capability'
import type { Held } from './atoms'

/** The capabilities `names` grant, by kind. Names that aren't procedure kinds are skipped (validation refuses them). */
export function heldFor(names: readonly string[], capabilities: Record<string, CapabilityDeclaration>): Held {
  const held: Held = {}
  for (const name of names) {
    const cap = capabilities[name]
    if (isAppStoreCapability(cap)) held.appstore = { name, cap }
    else if (isEntitlementCapability(cap)) held.entitlement = { name, cap }
    else if (isOutboundRead(cap)) held.outbound = { name, cap }
  }
  return held
}

/** What approving a manifest's procedures means, keyed beside its capabilities. */
export function procedureApprovals(procedures: Record<string, ProcedureDeclaration> = {}): Record<string, ProcedureApproval> {
  return Object.fromEntries(Object.entries(procedures).map(([name, decl]) => [approvalName(name), approvalOf(decl)]))
}
