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
import { PERSON_COLLECTION, SIGN_IN_COLLECTION, ensurePerson, forgetSignIn, personOf } from './persons'
import { resolvePrincipal } from './collections/principal'
import { claimConfigurator } from './install/claim-ceremony'
import { CLAIM_PATH } from './install/claim'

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
  })
}
