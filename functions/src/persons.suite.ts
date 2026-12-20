/**
 * Persons on a real store (D34, #5031): the same suite runs on memory and
 * SQLite (persons.test.ts) and on the Firestore emulator
 * (adapters/firebase/firestore-store.integration.test.ts), so two racing first
 * writes making one person is shown on each store's own transactions.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import type { Store } from './collections/store'
import { PERSON_COLLECTION, SIGN_IN_COLLECTION, ensurePerson, forgetSignIn, personOf } from './persons'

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
  })
}
