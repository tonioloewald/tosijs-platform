/**
 * Persons on a real store (D34, #5031): the same suite runs on memory and
 * SQLite (persons.test.ts) and on the Firestore emulator
 * (adapters/firebase/firestore-store.integration.test.ts), so two racing first
 * writes making one person is shown on each store's own transactions. So are
 * the ways a person comes to hold a role: accepting an invitation, and claiming
 * the host (#5032).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import type { Store } from './collections/store'
import { PERSON_COLLECTION, SIGN_IN_COLLECTION, addLinkedSignIn, addPairedSignIn, authoriseOnlySignIn, ensurePerson, forgetSignIn, personOf, setAuthorised, signInRecords, signInsOf } from './persons'
import { recordSessionsEnded } from './sessions-ended'
import { resolvePrincipal } from './collections/principal'
import { claimConfigurator } from './install/claim-ceremony'
import { CLAIM_PATH } from './install/claim'
import { compileManifest } from './install/compile'
import type { Manifest } from './install/manifest'
import { commitWrites } from './collections/commit'
import { ownPath } from './own-path'
import { accountTokenFor, personForAccountToken } from './account-token'
import { claimPath, purchaseClaims } from './procedures/purchase-claim'
import { entitlementPath, entitlementWriter } from './procedures/entitlement'
import { appsWithHoldings, deleteFromApp, holdsIn } from './account-delete'

export type PersonStore = Pick<Store, 'get' | 'set' | 'delete' | 'query' | 'transaction'>

export function personsConformance(name: string, make: () => Promise<PersonStore>, timeout = 5000): void {
  // Unique per run: the Firestore suite shares one emulator database.
  const run = `${name.replace(/\W+/g, '-')}-${Date.now().toString(36)}`
  const uid = (n: string) => `${run}-${n}`

  describe(`persons: ${name}`, () => {
    test(
      'a first write makes one person and its sign-in; the next finds the same one',
      async () => {
        const store = await make()
        expect(await personOf(store, uid('a'))).toBeNull()
        const person = await ensurePerson(store, uid('a'))
        expect(await ensurePerson(store, uid('a'))).toBe(person)
        expect(await personOf(store, uid('a'))).toBe(person)
        const signIn = await store.get(`${SIGN_IN_COLLECTION}/${uid('a')}`)
        expect(signIn.data.person).toBe(person)
      },
      timeout
    )

    test(
      'ten first writes that race make one person',
      async () => {
        const store = await make()
        const people = await Promise.all(Array.from({ length: 10 }, () => ensurePerson(store, uid('race'))))
        expect(new Set(people).size).toBe(1)
        const made = await store.query(PERSON_COLLECTION, { arrayContains: { field: 'signIns', value: uid('race') } })
        expect(made.map((d) => d.path)).toEqual([`${PERSON_COLLECTION}/${people[0]}`])
      },
      timeout
    )

    test(
      'two people linking one address at once: one has it, the other is told it is taken (#5035)',
      async () => {
        const store = await make()
        const [a, b] = [await ensurePerson(store, uid('link-a')), await ensurePerson(store, uid('link-b'))]
        const link = (from: string) => addLinkedSignIn(store, { from: uid(from), provenAt: Date.now(), uid: uid('shared') })
        const both = await Promise.all([link('link-a'), link('link-b')])
        expect(both.map((r) => r.status).sort()).toEqual(['added', 'taken'])
        const winner = both[0].status === 'added' ? a : b
        expect(await personOf(store, uid('shared'))).toBe(winner)
        expect(await signInsOf(store, winner)).toContain(uid('shared'))
        expect(await signInsOf(store, winner === a ? b : a)).toHaveLength(1)
      },
      timeout
    )

    test(
      'of two authorised sign-ins, withdrawing both at once leaves one (#5035)',
      async () => {
        const store = await make()
        const person = await ensurePerson(store, uid('auth-a'))
        await addLinkedSignIn(store, { from: uid('auth-a'), provenAt: Date.now(), uid: uid('auth-b') })
        for (const n of ['auth-a', 'auth-b']) expect(await setAuthorised(store, person, uid(n), true)).toBe(true)
        const done = await Promise.all(['auth-a', 'auth-b'].map((n) => setAuthorised(store, person, uid(n), false)))
        expect(done.sort()).toEqual([false, true])
        expect((await signInRecords(store, person)).filter((r) => r.authorised)).toHaveLength(1)
      },
      timeout
    )

    test(
      'the person record holds its sign-ins and when it was made, nothing else',
      async () => {
        const store = await make()
        const person = await ensurePerson(store, uid('plain'))
        const record = await store.get(`${PERSON_COLLECTION}/${person}`)
        expect(Object.keys(record.data).filter((k) => k !== '_seq').sort()).toEqual(['_created', 'signIns'])
        expect(record.data.signIns).toEqual([uid('plain')])
      },
      timeout
    )

    test(
      "forgetting a person's last sign-in removes both records; forgetting one of two keeps the person",
      async () => {
        const store = await make()
        const alone = await ensurePerson(store, uid('alone'))
        await forgetSignIn(store, uid('alone'))
        expect((await store.get(`${SIGN_IN_COLLECTION}/${uid('alone')}`)).exists).toBe(false)
        expect((await store.get(`${PERSON_COLLECTION}/${alone}`)).exists).toBe(false)

        // Two sign-ins on one person: adding one isn't built yet, so seed it.
        const shared = await ensurePerson(store, uid('one'))
        await store.set(`${PERSON_COLLECTION}/${shared}`, { signIns: [uid('one'), uid('two')], _created: new Date().toJSON() })
        await store.set(`${SIGN_IN_COLLECTION}/${uid('two')}`, { person: shared, _created: new Date().toJSON() })
        await forgetSignIn(store, uid('one'))
        expect((await store.get(`${SIGN_IN_COLLECTION}/${uid('one')}`)).exists).toBe(false)
        expect((await store.get(`${PERSON_COLLECTION}/${shared}`)).data.signIns).toEqual([uid('two')])
        expect(await personOf(store, uid('two'))).toBe(shared)
      },
      timeout
    )

    test(
      'forgetting a sign-in that has no person does nothing',
      async () => {
        const store = await make()
        await forgetSignIn(store, uid('never'))
        expect((await store.get(`${SIGN_IN_COLLECTION}/${uid('never')}`)).exists).toBe(false)
      },
      timeout
    )

    // --- roles are persons' (#5032) -------------------------------------------
    const google = (who: string, email: string) => ({ uid: uid(who), email, email_verified: true, firebase: { sign_in_provider: 'google.com' }, auth_time: 1_766_000_000 })
    const asking = (store: PersonStore, who: ReturnType<typeof google>) =>
      resolvePrincipal('Bearer t', { store, verify: async () => who, log: { warn: () => undefined, error: (m) => {
 throw new Error(m)
} } })
    const invite = (store: PersonStore, id: string, email: string) =>
      store.set(`role/${uid(id)}`, { name: uid(id), roles: ['author'], persons: [], contacts: [{ type: 'email', value: email }], _created: new Date().toJSON() })

    test(
      'an invitation binds to the first person who proves its address, and then the address grants nothing',
      async () => {
        const store = await make()
        const email = `${uid('invited')}@example.invalid`.toLowerCase()
        await invite(store, 'invited', email)
        const first = await asking(store, google('first', email))
        expect(first.roles).toEqual(['author'])
        const stored = (await store.get(`role/${uid('invited')}`)).data
        expect(stored.persons).toEqual([first.person])
        expect(typeof stored.accepted).toBe('string')
        // Found by person from now on.
        expect((await asking(store, google('first', email))).roles).toEqual(['author'])
        // Somebody else who takes the address over.
        const taker = await asking(store, google('taker', email))
        expect([taker.roles, taker.person]).toEqual([[], undefined])
      },
      timeout
    )

    test(
      'four sign-ins that prove one address at once: one of them has the role',
      async () => {
        const store = await make()
        const email = `${uid('raced')}@example.invalid`.toLowerCase()
        await invite(store, 'raced', email)
        const all = await Promise.all(['r1', 'r2', 'r3', 'r4'].map((who) => asking(store, google(who, email))))
        const holders = all.filter((r) => r.roles.length)
        expect(holders).toHaveLength(1)
        expect((await store.get(`role/${uid('raced')}`)).data.persons).toEqual([holders[0].person])
      },
      timeout
    )

    test(
      "claiming the host makes the claimer's person, and a second claim adds to the same role document",
      async () => {
        const store = await make()
        const claimer = google('claimer', `${uid('claimer')}@example.invalid`)
        const claim = async (n: number) => {
          await store.set(CLAIM_PATH, { nonce: `n${n}`, proof: `n${n}`, issuedAt: new Date().toJSON() })
          return claimConfigurator(store, claimer, { nonce: () => `next${n}`, newId: (c) => `${uid(c)}-${n}` })
        }
        expect((await claim(1)).status).toBe('granted')
        const me = await asking(store, claimer)
        expect(me.roles).toEqual(['configurator'])
        expect(me.person).toBe((await personOf(store, claimer.uid)) as string)
        expect((await claim(2)).status).toBe('granted')
        const held = await store.query('role', { arrayContains: { field: 'persons', value: me.person }, orderBy: '~' })
        expect(held.map((d) => d.path)).toEqual([`role/${uid('role')}-1`])
      },
      timeout
    )

    test(
      "devices paired at once each get a sign-in of their own on the approver's person (#5063); none does once the approver's sessions end",
      async () => {
        const store = await make()
        const approver = uid('approver')
        const device = (n: number) => uid(`device${n}`)
        // The approver has no person yet: the pairings that race make one.
        const people = await Promise.all([1, 2, 3].map((n) => addPairedSignIn(store, { approver, approvedAt: 1_000, uid: device(n) })))
        const person = await personOf(store, approver)
        expect(people).toEqual([person, person, person])
        expect((await signInsOf(store, person as string)).sort()).toEqual([approver, device(1), device(2), device(3)].sort())
        expect((await store.get(`${SIGN_IN_COLLECTION}/${device(1)}`)).data).toMatchObject({ person, by: 'pairing', approvedBy: approver })

        // An identity that is someone's already is never moved.
        await ensurePerson(store, uid('bystander'))
        expect(await addPairedSignIn(store, { approver, approvedAt: 1_000, uid: uid('bystander') })).toBeNull()
        // Approved at or before the end: refused. After it: let in.
        await recordSessionsEnded(store, approver, 2_000)
        expect(await addPairedSignIn(store, { approver, approvedAt: 2_000, uid: device(4) })).toBeNull()
        expect((await store.get(`${SIGN_IN_COLLECTION}/${device(4)}`)).exists).toBe(false)
        expect(await addPairedSignIn(store, { approver, approvedAt: 2_001, uid: device(5) })).toBe(person)
      },
      timeout
    )

    test(
      'the only way in is authorised for strong roles, once, however many requests ask; with two, neither is (#5037)',
      async () => {
        const store = await make()
        await ensurePerson(store, uid('sole'))
        expect(await Promise.all([1, 2, 3].map(() => authoriseOnlySignIn(store, uid('sole'))))).toEqual([true, true, true])
        const record = (await store.get(`${SIGN_IN_COLLECTION}/${uid('sole')}`)).data
        expect(typeof record.authorised).toBe('string')
        // Still theirs, and still the answer.
        expect(typeof record.person).toBe('string')
        expect(await authoriseOnlySignIn(store, uid('sole'))).toBe(true)

        const person = await ensurePerson(store, uid('one-of-two'))
        await store.set(`${PERSON_COLLECTION}/${person}`, { signIns: [uid('one-of-two'), uid('other')], _created: 'x' })
        await store.set(`${SIGN_IN_COLLECTION}/${uid('other')}`, { person, _created: 'x' })
        for (const who of ['one-of-two', 'other', 'nobody-at-all']) expect([who, await authoriseOnlySignIn(store, uid(who))]).toEqual([who, false])
      },
      timeout
    )

    // --- what a person holds in an app is theirs, not a sign-in's (#5033) -----
    test(
      "an app's whole path: a library at @me, a claim, an entitlement and an account token, found from another sign-in and gone when deleted",
      async () => {
        const store = await make()
        const mine = { visible: { all: [{ field: 'owner', op: 'eq', principal: 'person' }, { field: '_id', op: 'eq', principal: 'person' }] } }
        const app = `app${Date.now().toString(36)}`
        const [library, entitlement] = [`${app}:library`, `${app}:entitlement`]
        const manifest = {
          manifest: 1,
          name: app,
          version: '1.0.0',
          collections: { [library]: { schema: { type: 'object' }, account: 'owner', access: [{ role: 'public', read: mine, write: { ...mine, accept: { type: 'object' } } }] } },
          capabilities: { [`${app}:ent`]: { kind: 'entitlement', collection: entitlement, names: ['pro'] } },
        } as unknown as Manifest
        const collections = compileManifest(manifest)
        await store.set(`grant/${app}`, { name: app, activeVersion: '1.0.0', status: 'active', capabilities: manifest.capabilities as Record<string, unknown> })
        await store.set(`manifest/${app}@1.0.0`, manifest as unknown as Record<string, unknown>)

        const phone = await asking(store, google('phone', `${uid('phone')}@example.invalid`))
        expect(phone.person).toBeUndefined()
        const own = await ownPath(store, `${library}/@me`, collections[library], phone, { write: true })
        if (!own?.caller.person) throw new Error('a write at @me makes the person')
        const person = own.caller.person
        expect(own.path).toBe(`${library}/${person}`)
        const wrote = await commitWrites(store, [{ p: own.path, method: 'POST', data: { shows: 1 } }], collections, own.caller)
        expect(wrote.status).toBe('committed')
        expect((await store.get(own.path)).data).toMatchObject({ owner: person, shows: 1 })

        const token = await accountTokenFor(person, app, store)
        expect([await personForAccountToken(token, app, store), await personForAccountToken(token, 'another', store)]).toEqual([person, null])
        const at = claimPath('appstore', 'Production', uid('tx').replace(/-/g, '.')) as string
        expect(await purchaseClaims(store, app).claim(at, person, 'now')).toBe('claimed')
        const record = { person, entitlement: 'pro', source: 'appstore', environment: 'Production', productId: null, originalTransactionId: '1', transactionId: '1', expiresAt: null, revokedAt: null, asOf: '2026-12-23' }
        expect(await entitlementWriter(store)(entitlement, record, 'x', '2026-12-23')).toEqual({ applied: true })

        // Another way in: the same person, so the same document.
        await store.set(`${PERSON_COLLECTION}/${person}`, { signIns: [uid('phone'), uid('web')], _created: 'x' })
        await store.set(`${SIGN_IN_COLLECTION}/${uid('web')}`, { person, _created: 'x' })
        const web = await asking(store, google('web', `${uid('web')}@example.invalid`))
        expect((await ownPath(store, `${library}/@me`, collections[library], web, { write: false }))?.path).toBe(own.path)

        const mineHere = (await appsWithHoldings(store)).find((a) => a.app === app)
        if (!mineHere) throw new Error('the app keeps something for people')
        expect(await holdsIn(store, person, mineHere)).toBe(true)
        expect(await deleteFromApp(store, person, mineHere)).toBe(2)
        expect(await holdsIn(store, person, mineHere)).toBe(false)
        for (const gone of [own.path, entitlementPath(entitlement, person, 'pro'), `system:account-token/${token}`]) {
          expect([gone, (await store.get(gone)).exists]).toEqual([gone, false])
        }
        expect(await purchaseClaims(store, app).owner(at)).toBeNull()
      },
      timeout
    )
  })
}
