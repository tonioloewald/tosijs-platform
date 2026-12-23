// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { runWritePipeline } from './write-pipeline'

/**
 * Universal-endpoint acceptance invariants — §9 of UNIVERSAL-ENDPOINT.md.
 *
 * "Invariants (for the implementer; each should be a test)." This file is the
 * executable form of that list. Most are still `test.todo`: the isWriteAllowed /
 * procedures machinery does not exist yet (see UNIVERSAL-ENDPOINT-GAP-ANALYSIS.md),
 * so those are acceptance criteria, not passing tests. 9.8 and 9.9 have SHIPPED
 * in the write pipeline and are real tests below.
 *
 * As the pieces land, convert each `test.todo(name)` to `test(name, () => …)`.
 * Where an invariant *preserves* current behavior, the existing oracle already
 * pins the starting point — reuse it:
 *   - validate/schema legs ............ collections/validate.test.ts
 *   - dispatch / field-strain ......... collections/access.test.ts
 *   - write path E2E (emulator) ....... collections/write-path.integration.test.ts
 *
 * Determinism note: because ajs is caps-only and clock-injected (§4.1), these
 * become pure unit tests — feed (body, existing, principal, cap-responses),
 * assert the tagged result. No emulator required for §9.1–9.10.
 */

describe('§9 universal-endpoint invariants (Phase-1 acceptance)', () => {
  // ── Trust boundary (§2) ────────────────────────────────────────────────
  describe('trust boundary', () => {
    // 1. A procedure cannot acquire any capability the caller does not hold.
    //    Build a principal with cap set C; run a procedure that reaches for a
    //    cap ∉ C; assert the VM denies it (no amplification). Vary C.
    //    FIXTURE: the toy capability (toy-capability.ts / toy-capability.test.ts,
    //    §2.6) — present ⇒ usable, absent ⇒ VM-denied — exercises the gate and the
    //    tiers (unauth⇒denied, non-admin⇒inert, admin⇒active) before any real cap.
    //    Baseline (no-cap) enforcement is token pass-through: a procedure's
    //    store cap is bound to the caller's token, so sub-requests re-enter the
    //    same getUserRoles + getMethodAccess check as the direct /doc path.
    test.todo('9.1 procedure cannot exceed the caller’s capability set')

    // 2. isWriteAllowed cannot write — attempting to obtain a write capability
    //    inside a rule is a VM error, NOT a runtime convention check. Assert the
    //    evaluator handed to isWriteAllowed has no write cap and that requesting
    //    one throws at the VM boundary.
    test.todo('9.2 isWriteAllowed has no write capability (VM-enforced)')

    // 3. isWriteAllowed returns a boolean; anything else (object, string,
    //    thrown error, non-bool) evaluates to false.
    test.todo('9.3 isWriteAllowed: non-boolean return → false')

    // 10. Rule installation requires a capability that procedures and transforms
    //     can never hold. Assert a procedure/beforeWrite cannot install or modify
    //     an isWriteAllowed rule. Same for the OTHER crown jewel — auth-affecting
    //     caps (changing a principal's roles/identity). Plus the layering (§2.6):
    //     because auth/rule records are documents, an op on them must pass BOTH
    //     the hardwired capability gate AND the collection's /doc RBAC (AND) —
    //     assert e.g. a users-collection read projection still hides another
    //     user's personal fields even when the caller holds an auth capability.
    test.todo('9.10 crown-jewel caps (rules + auth) need an unholdable cap; /doc RBAC composes on top')
  })

  // ── Write pipeline (§3, §4) ────────────────────────────────────────────
  describe('write pipeline', () => {
    // 4. isWriteAllowed is invoked once per transaction with every touched
    //    document's before/after state (NOT per-document in a loop). Assert a
    //    2-doc write calls the rule once, with both before/after pairs, so a
    //    cross-doc invariant (debit==credit) is expressible.
    test.todo('9.4 isWriteAllowed invoked once per transaction with full write set')

    // 5. beforeWrite runs before isWriteAllowed on EVERY write path, including
    //    procedure-originated writes (procedures get no shortcut, §3). Assert a
    //    procedure write is transformed by beforeWrite and then gated.
    test.todo('9.5 beforeWrite precedes isWriteAllowed on all write paths (incl. procedures)')

    // 6. beforeWrite cannot read or write any document other than the one
    //    proposed, and cannot see envelope fields. Assert its injected caps
    //    expose neither a privileged read nor the envelope.
    test.todo('9.6 beforeWrite is body-only: no other docs, no envelope')

    // 7. beforeWrite is idempotent over schema-valid input (§6.1 generated
    //    test): for schema-valid x, beforeWrite(beforeWrite(x)) == beforeWrite(x).
    //    Drive from the schema's value generator. UNLIKE 9.1–9.6/9.10, this tests
    //    AUTHOR code and may legitimately fail — a finding about someone's
    //    beforeWrite, not a runtime guarantee. The runtime does not enforce
    //    idempotence (§4.1); this generated test + the §6.3 fixed-point health
    //    check are the only feedback.
    test.todo('9.7 beforeWrite is idempotent (generated; author-code property, not enforced)')

    // 8. A write whose NORMALIZED body equals the stored body is a no-op: no
    //    commit, no stamp. Requires the canonical normalization (Decision #… in
    //    the gap analysis). Assert re-submitting a stored record stamps nothing.
    test('9.8 body-equal write is a no-op (no commit, no new stamp)', async () => {
      const out = await runWritePipeline(
        {
          method: 'PUT',
          body: { t: 'same' },
          existing: { t: 'same', _created: 'a', _modified: 'a', _by: { uid: 'x' } },
          config: {},
          userRoles: { name: 'n', contacts: [], roles: [], principal: { uid: 'u' }, person: 'p', persons: ['p'] },
        },
        { now: () => 'b', isUnique: async () => true }
      )
      expect(out.status).toBe('noop')
    })

    // 9. Envelope fields (savedAt, version, author, createdAt, seq) are written
    //    ONLY by the endpoint at commit — never by caller/beforeWrite/procedure.
    //    Precursor behavior today: doc.ts stamps _created/_modified server-side
    //    (write-path.integration.test.ts). Port that to the envelope and assert
    //    a caller-supplied envelope field is ignored/overwritten.
    test('9.9 envelope fields are server-written, never taken from the body', async () => {
      const out = (await runWritePipeline(
        {
          method: 'POST',
          body: {
            t: 'x',
            _id: 'forged',
            _path: 'other/doc',
            _created: '1999',
            _by: { uid: 'someone-else' },
          },
          existing: null,
          config: {},
          userRoles: { name: 'n', contacts: [], roles: [], principal: { uid: 'u' }, person: 'p', persons: ['p'] },
        },
        { now: () => 'NOW', isUnique: async () => true }
      )) as { status: string; data: Record<string, unknown> }
      expect(out.status).toBe('write')
      expect(out.data._id).toBeUndefined()
      expect(out.data._path).toBeUndefined()
      expect(out.data._created).toBe('NOW')
      expect(out.data._by).toEqual({ uid: 'u', name: 'n' })
    })
  })

  // ── Observability (§4.3, §7) ───────────────────────────────────────────
  describe('observability', () => {
    // 11. Every procedure invocation is logged with procedure name AND version
    //     (so legacy versions are visible and retired deliberately, §4.3).
    test.todo('9.11 every procedure invocation logged with name + version')

    // 12. Every query is logged with shape and cost (slowness discovered from
    //     logs, not a bill, §7).
    test.todo('9.12 every query logged with shape + cost')
  })
})
