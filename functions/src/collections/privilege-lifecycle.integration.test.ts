/**
 * Privilege LIFECYCLE — grant, exercise, change, revoke, re-attempt.
 *
 * Asked for 2026-09-11: "does our test suite include coverage for a user with
 * sufficient privileges changing access to a collection, exercising the
 * privileges, changing them again, having their own privileges revoked and then
 * trying to change them?"
 *
 * It did not. Every access test in this repo was **static**: a literal
 * CollectionMap plus a literal UserRoles in, a decision out. That exercises
 * `getMethodAccess` — a pure function — and never exercises `getUserRoles`,
 * which is what actually decides *who you are*. Before this file, `getUserRoles`
 * appeared in the test suite exactly once, in a comment.
 *
 * Static tests cannot see a state machine. This file is the state machine: every
 * assertion happens AFTER a mutation, through the real endpoint, with a real
 * token.
 *
 * ## What "changing access" means today
 *
 * Collection access config (`COLLECTIONS`) is compiled TypeScript, so nobody can
 * change it at runtime — that is D6/D2 territory and not yet data. The
 * runtime-mutable half of authorization is the **`role` collection**: who holds
 * which roles. That is what these tests drive.
 *
 * REQUIRES EMULATORS. Skip-guarded, and the skip prints loudly — a skipped test
 * is not a passing one.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { emulatorFetch, ALL_ROLES } from './emulator-fetch.test'
import { acquireTarget, type IntegrationTarget } from './integration-target.test'

// The emulators or the in-process Bun host (integration-target.test.ts).
let target: IntegrationTarget | null = null
let FUNCTIONS_URL = ''

let emulatorsRunning = false
let ownerToken = ''
let subjectToken = ''
// The uid the platform sees is the emulator's generated localId, NOT the `sub`
// we mint with — an assumption worth pinning, since role documents key on it.
let subjectUid = ''

/** A token for a fresh identity, and the uid the platform will see. */
const idTokenFor = (sub: string, email: string) =>
  target ? target.idTokenFor(sub, email) : Promise.resolve({ token: '', uid: '' })

const doc = async (
  token: string,
  method: string,
  path: string,
  data?: Record<string, unknown>
) => {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  }
  let url = `${FUNCTIONS_URL}/doc`
  const init: RequestInit = { method, headers }
  if (method === 'GET' || method === 'DELETE') {
    url += `?p=${encodeURIComponent(path)}`
  } else {
    init.body = JSON.stringify({ p: path, data })
  }
  const res = await emulatorFetch(url, init)
  const text = await res.text()
  return { status: res.status, text }
}

const SUBJECT_EMAIL = 'lifecycle-subject@example.com'
const SUBJECT_SUB = 'lifecycle-subject'
const SUBJECT_ROLE = 'role/lifecycle-subject-role'

/**
 * Write the subject's role document as the owner — creating it if absent.
 *
 * THROWS on failure rather than returning a status the caller might ignore. A
 * setup step that silently fails turns every assertion after it into a vacuous
 * pass, which is the exact failure mode this file exists to close.
 */
const setSubjectRoles = async (
  roles: string[],
  contacts = true,
  persons?: string[]
) => {
  const body = {
    name: 'lifecycle-subject-role',
    roles,
    contacts: contacts ? [{ type: 'email', value: SUBJECT_EMAIL }] : [],
    persons: persons ?? [],
  }
  let r = await doc(ownerToken, 'PUT', SUBJECT_ROLE, body)
  if (r.status !== 200) {
    // PUT requires an existing document; POST creates one.
    r = await doc(ownerToken, 'POST', SUBJECT_ROLE, body)
  }
  if (r.status !== 200) {
    throw new Error(
      `setup failed: owner could not write ${SUBJECT_ROLE} — ${r.status} ${r.text.slice(0, 120)}`
    )
  }
  return r
}

/** What does the server currently believe about the subject? */
const whoAmI = async () => {
  const res = await emulatorFetch(`${FUNCTIONS_URL}/user`, {
    headers: { Authorization: `Bearer ${subjectToken}` },
  })
  if (!res.ok) return { roles: [] as string[], status: res.status }
  const body = (await res.json()) as { roles?: string[] }
  return { roles: body.roles ?? [], status: res.status }
}

beforeAll(async () => {
  target = await acquireTarget()
  emulatorsRunning = target !== null
  if (!target) return
  FUNCTIONS_URL = target.functionsUrl
  // A suite-owned owner: the seeded owner@gmail.com grant was claimable on
  // real hosts (#23) and the seed now grants nothing.
  const owner = await idTokenFor('lifecycle-owner', 'lifecycle-owner@example.invalid')
  if (owner.uid) {
    await target.grantRoles('lifecycle-owner', owner.uid, ALL_ROLES)
  }
  ownerToken = owner.token
  const subject = await idTokenFor(SUBJECT_SUB, SUBJECT_EMAIL)
  subjectToken = subject.token
  subjectUid = subject.uid
})
afterAll(() => target?.release())

const guard = (): boolean => {
  if (!emulatorsRunning || !ownerToken || !subjectToken) {
    console.log('   [SKIPPED] Emulators not running — privilege lifecycle NOT verified')
    return true
  }
  return false
}

describe('privilege lifecycle: grant → exercise → change → revoke → re-attempt', () => {
  test('0. baseline — an unknown principal holds no roles', async () => {
    if (guard()) return expect(true).toBe(true)
    await doc(ownerToken, 'DELETE', SUBJECT_ROLE)
    const me = await whoAmI()
    expect(me.roles).toEqual([])
  })

  test('1. owner GRANTS the subject a role, and it takes effect on the next request', async () => {
    if (guard()) return expect(true).toBe(true)
    await setSubjectRoles(['author'])
    const me = await whoAmI()
    expect(me.roles).toContain('author')
  })

  test('2. the subject can EXERCISE the granted privilege', async () => {
    if (guard()) return expect(true).toBe(true)
    // `author` holds list: ALL on post, so an author sees unpublished posts.
    const res = await emulatorFetch(`${FUNCTIONS_URL}/docs?p=blog:post&c=5`, {
      headers: { Authorization: `Bearer ${subjectToken}` },
    })
    expect(res.status).toBe(200)
  })

  test('3. owner CHANGES the roles, and the change takes effect immediately', async () => {
    if (guard()) return expect(true).toBe(true)
    await setSubjectRoles(['editor'])
    const me = await whoAmI()
    expect(me.roles).toContain('editor')
    expect(me.roles).not.toContain('author') // the OLD grant must be gone
  })

  test('4. REVOKE by emptying roles — the subject holds nothing', async () => {
    if (guard()) return expect(true).toBe(true)
    await setSubjectRoles([])
    const me = await whoAmI()
    expect(me.roles).toEqual([])
  })

  test('5. a revoked subject CANNOT grant themselves anything back', async () => {
    if (guard()) return expect(true).toBe(true)
    // The monotonicity property (D4): no write may increase the writer's own
    // authority. A principal with no roles must not be able to edit `role`.
    const attempt = await doc(subjectToken, 'PUT', SUBJECT_ROLE, {
      name: 'lifecycle-subject-role',
      roles: ['owner', 'developer', 'admin'],
      contacts: [{ type: 'email', value: SUBJECT_EMAIL }],
      persons: [],
    })
    expect([401, 403, 404]).toContain(attempt.status)

    const me = await whoAmI()
    expect(me.roles).toEqual([]) // and it did not take effect
  })

  test('6. a revoked subject cannot exercise the privilege they used to have', async () => {
    if (guard()) return expect(true).toBe(true)
    // They may still LIST posts (public can), but must not see unpublished ones.
    const res = await emulatorFetch(`${FUNCTIONS_URL}/docs?p=blog:post&c=50`, {
      headers: { Authorization: `Bearer ${subjectToken}` },
    })
    if (res.status !== 200) {
      expect([401, 403, 404]).toContain(res.status)
      return
    }
    const rows = (await res.json()) as Array<Record<string, unknown>>
    const unpublished = rows.filter(
      (r) => 'date' in r && !String(r.date ?? '').trim()
    )
    expect(unpublished.length).toBe(0)
  })
})

describe('a role belongs to a person; an address only invites one (D34, #5032)', () => {
  // getUserRoles once APPENDED the uid it matched by email back into the
  // document on every read, so removing one was not revocation: the next
  // request silently re-added it (#6, B1; fixed 2026-09-19). An invitation is
  // accepted by a write during a read too, so what matters here is that it
  // happens once. Only a stateful test can see any of this.
  type RoleDoc = { persons?: string[]; accepted?: string }
  const stored = async () => JSON.parse((await doc(ownerToken, 'GET', SUBJECT_ROLE)).text) as RoleDoc & Record<string, unknown>
  /** What the owner may send back: the document without what the endpoint stamps. */
  const patch = async (data: Record<string, unknown>) => {
    const r = await doc(ownerToken, 'PATCH', SUBJECT_ROLE, data)
    if (r.status !== 200) throw new Error(`setup failed: owner could not patch ${SUBJECT_ROLE} — ${r.status} ${r.text.slice(0, 120)}`)
  }

  test('7. inviting by email alone works, and the first request that proves it is recorded', async () => {
    if (guard()) return expect(true).toBe(true)
    await doc(ownerToken, 'DELETE', SUBJECT_ROLE)
    await setSubjectRoles(['author'])
    expect((await whoAmI()).roles).toContain('author')

    const role = await stored()
    expect(role.persons).toHaveLength(1)
    // A person, not the sign-in.
    expect(role.persons).not.toContain(subjectUid)
    expect(typeof role.accepted).toBe('string')
  })

  test('7b. a writer on a SHARED document is stamped as THEMSELVES (#28)', async () => {
    if (guard()) return expect(true).toBe(true)
    // The document names a DIFFERENT person first — the shape virta hit
    // (a human given a role through a service principal's document).
    const [person] = (await stored()).persons as string[]
    await patch({ persons: ['someone-else', person] })
    const id = `lifecycle-prov-${Date.now()}`
    const created = await doc(subjectToken, 'POST', `blog:post/${id}`, {
      title: `provenance ${id}`,
      content: 'x',
      // This principal has no published name, so an empty author is refused.
      author: 'Subject',
    })
    expect(created.status).toBe(200)
    const post = await doc(ownerToken, 'GET', `blog:post/${id}`)
    const by = (JSON.parse(post.text) as { _by?: { uid?: string } })._by
    expect(by?.uid).toBe(subjectUid)
    await doc(ownerToken, 'DELETE', `blog:post/${id}`)
  })

  test('8. removing the PERSON revokes, with the address still on the document', async () => {
    if (guard()) return expect(true).toBe(true)
    // The revocation an operator would reach for first.
    await patch({ persons: [] })
    expect((await whoAmI()).roles).toEqual([])
    // And it stays revoked: nothing puts the person back.
    expect((await whoAmI()).roles).toEqual([])
    expect((await stored()).persons).toEqual([])
  })

  test('8b. an owner who writes the invitation afresh invites them again', async () => {
    if (guard()) return expect(true).toBe(true)
    await setSubjectRoles(['author'])
    expect((await whoAmI()).roles).toContain('author')
  })

  test('8c. removing the CONTACT does not revoke: the role is the person\'s now', async () => {
    if (guard()) return expect(true).toBe(true)
    await patch({ contacts: [] })
    expect((await whoAmI()).roles).toContain('author')
  })

  test('9. a document naming nobody and inviting nobody grants nothing', async () => {
    if (guard()) return expect(true).toBe(true)
    await setSubjectRoles(['author'], false)
    expect((await whoAmI()).roles).toEqual([])
  })

  test('10. cleanup', async () => {
    if (guard()) return expect(true).toBe(true)
    await doc(ownerToken, 'DELETE', SUBJECT_ROLE)
    expect(true).toBe(true)
  })
})

describe('D4 escalation: can a privileged user raise their OWN authority?', () => {
  // The question's sharp end. `role.ts` currently grants ROLES.admin
  // `write: ALL` on the role collection, and getUserRoles reads that collection
  // to decide who you are — so an admin can edit the input to their own
  // authorization. D4 calls this the circularity; monotonicity ("no write may
  // increase the writer's own authority") is the fix and needs isWriteAllowed.
  //
  // These tests assert the CURRENT behaviour, including where it is wrong, so
  // the suite flips the day role.ts moves to owner-only.
  const ADMIN_ROLE = 'role/lifecycle-admin-role'
  const ADMIN_EMAIL = 'lifecycle-admin@example.com'
  let adminToken = ''

  test('11. setup: owner grants a second subject `admin`', async () => {
    if (guard()) return expect(true).toBe(true)
    const a = await idTokenFor('lifecycle-admin', ADMIN_EMAIL)
    adminToken = a.token
    await doc(ownerToken, 'DELETE', ADMIN_ROLE)
    const body = {
      name: 'lifecycle-admin-role',
      roles: ['admin'],
      contacts: [{ type: 'email', value: ADMIN_EMAIL }],
      persons: [],
    }
    let r = await doc(ownerToken, 'PUT', ADMIN_ROLE, body)
    if (r.status !== 200) r = await doc(ownerToken, 'POST', ADMIN_ROLE, body)
    expect(r.status).toBe(200)
  })

  test('12. FIXED (D4): an admin can no longer write the role collection', async () => {
    if (guard()) return expect(true).toBe(true)
    // Was a tripwire asserting the escalation worked; `role.ts` is now
    // owner-only and it flipped, exactly as designed. The denial is OPAQUE:
    // a 404 rather than a 403, since only a trusted caller is told (D35).
    const attempt = await doc(adminToken, 'PUT', ADMIN_ROLE, {
      name: 'lifecycle-admin-role',
      roles: ['admin', 'developer'], // self-elevation attempt
      contacts: [{ type: 'email', value: ADMIN_EMAIL }],
      persons: [],
    })
    expect([401, 403, 404]).toContain(attempt.status)
  })

  test('13. and the self-grant did NOT take effect', async () => {
    if (guard()) return expect(true).toBe(true)
    const res = await emulatorFetch(`${FUNCTIONS_URL}/user`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    expect(res.status).toBe(200)
    const me = (await res.json()) as { roles?: string[] }
    // The chain is severed at step one: no developer, so no /esm write, so no
    // arbitrary JS. This is the property D4 exists to protect.
    expect(me.roles ?? []).not.toContain('developer')
    expect(me.roles ?? []).toContain('admin') // unchanged, not escalated
  })

  test('13b. an admin can no longer READ the role collection either', async () => {
    if (guard()) return expect(true).toBe(true)
    // Deliberate consequence of the one-line fix: the entry granted read/write/
    // list together, so admin lost all three. Acceptable because production has
    // no admin and `role` holds contact PII; revisit if a role-manager UI ever
    // needs admin visibility (it would be a separate read-only entry).
    const r = await doc(adminToken, 'GET', ADMIN_ROLE)
    expect([401, 403, 404]).toContain(r.status)
  })

  test('14. cleanup', async () => {
    if (guard()) return expect(true).toBe(true)
    await doc(ownerToken, 'DELETE', ADMIN_ROLE)
    expect(true).toBe(true)
  })
})
