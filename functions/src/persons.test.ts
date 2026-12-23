/**
 * Persons (D34, #5031): the store suite on memory and SQLite, and who gets a
 * person made for them. The Firestore run is in the emulator suite.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { MemoryStore } from './collections/store'
import { SqliteStore } from './adapters/sqlite/store'
import { personsConformance } from './persons.suite'
import { PERSON_COLLECTION, SIGN_IN_COLLECTION, ensurePerson, personOf, withPerson } from './persons'
import { anonymousUser, type UserRoles } from './collections/roles'
import { NO_SIGN_IN } from './auth/sign-in-level'

personsConformance('memory', async () => new MemoryStore())
personsConformance('SQLite', async () => new SqliteStore(':memory:'))

const signedIn = (uid: string, level: 'none' | 'paired' | 'basic' | 'provider' = 'basic', more: Partial<UserRoles> = {}): UserRoles => ({
  ...anonymousUser,
  principal: { uid },
  signIn: level === 'none' ? NO_SIGN_IN : { level, at: 1 },
  ...more,
})

describe('who gets a person made for them', () => {
  test('a signed-in caller, at any level from paired up', async () => {
    const store = new MemoryStore()
    for (const level of ['paired', 'basic', 'provider'] as const) {
      const caller = await withPerson(store, signedIn(`u-${level}`, level))
      expect([level, typeof caller.person]).toEqual([level, 'string'])
      expect(await personOf(store, `u-${level}`)).toBe(caller.person as string)
    }
  })

  test("not an anonymous caller, nor a sign-in that proves nothing (Firebase's anonymous sign-in)", async () => {
    const store = new MemoryStore()
    expect(await withPerson(store, anonymousUser)).toBe(anonymousUser)
    const nobody = signedIn('anon-1', 'none')
    expect(await withPerson(store, nobody)).toBe(nobody)
    expect(store.paths()).toEqual([])
  })

  test("a capability token gets its owner's person", async () => {
    const store = new MemoryStore()
    const owner = await ensurePerson(store, 'owner-1')
    const agent = signedIn('owner-1', 'none', { token: { id: 't', label: 'm × r', methods: ['GET'] } })
    expect((await withPerson(store, agent)).person).toBe(owner)
  })

  test('a caller who has one keeps it, and nothing is read or written', async () => {
    const store = new MemoryStore()
    const caller = signedIn('u-has', 'basic', { person: 'p-1' })
    expect(await withPerson(store, caller)).toBe(caller)
    expect(store.paths()).toEqual([])
  })
})

describe('finding a person on every request', () => {
  test('a found person is cached 10 s; nobody-found is not cached, so a person made elsewhere is seen at once', async () => {
    const store = new MemoryStore()
    const t0 = 1_000_000
    expect(await personOf(store, 'u-c', t0)).toBeNull()
    // Made by another instance: written straight to the store.
    await store.set(`${SIGN_IN_COLLECTION}/u-c`, { person: 'p-c', _created: 'x' })
    expect(await personOf(store, 'u-c', t0 + 1)).toBe('p-c')
    // Gone from the store: still found from the cache until it lapses.
    await store.delete(`${SIGN_IN_COLLECTION}/u-c`)
    expect(await personOf(store, 'u-c', t0 + 9_000)).toBe('p-c')
    expect(await personOf(store, 'u-c', t0 + 11_000)).toBeNull()
  })

  test('each store has its own cache', async () => {
    const a = new MemoryStore()
    const b = new MemoryStore()
    const person = await ensurePerson(a, 'u-shared')
    expect(await personOf(a, 'u-shared')).toBe(person)
    expect(await personOf(b, 'u-shared')).toBeNull()
  })

  test('a sign-in record naming no person reads as none', async () => {
    const store = new MemoryStore({ [`${SIGN_IN_COLLECTION}/u-bad`]: { person: '' }, [`${SIGN_IN_COLLECTION}/u-worse`]: { person: 7 } })
    expect([await personOf(store, 'u-bad'), await personOf(store, 'u-worse')]).toEqual([null, null])
    expect(store.paths().some((p) => p.startsWith(PERSON_COLLECTION))).toBe(false)
  })
})

describe('a manifest that names the person (#5031)', () => {
  test("validates: a rule's principal and a derive's field may be person", async () => {
    const { validateVisibility } = await import('./install/manifest')
    expect(validateVisibility({ field: 'owner', op: 'eq', principal: 'person' }, 'v')).toEqual([])
    expect(validateVisibility({ field: 'owners', op: 'includes', principal: 'person' }, 'v')).toEqual([])
    expect(validateVisibility({ field: 'owner', op: 'eq', principal: 'household' }, 'v').length).toBe(1)
  })

  test('the compiled config needs a person only when the derive, a rule or `account` names one', async () => {
    const { namesPerson } = await import('./install/compile')
    const byPerson = { visible: { field: 'owner', op: 'eq', principal: 'person' } }
    expect(namesPerson({ derive: [{ op: 'principal', to: 'owner', field: 'person' }] })).toBe(true)
    expect(namesPerson({ access: [{ role: 'public', read: byPerson }] })).toBe(true)
    expect(namesPerson({ access: [{ role: 'public', write: { visible: { any: [{ field: 'a', op: 'eq', value: 1 }, byPerson.visible] }, accept: {} } }] })).toBe(true)
    expect(namesPerson({ account: 'owner' })).toBe(true)
    // `uid`, the spelling before 0.9.0, says the same (#5033).
    expect(namesPerson({ derive: [{ op: 'principal', to: 'owner', field: 'uid' }] })).toBe(true)
    expect(namesPerson({ access: [{ role: 'public', read: { visible: { field: 'owner', op: 'eq', principal: 'uid' } } }] })).toBe(true)
    expect(namesPerson({ derive: [{ op: 'principal', to: 'author', field: 'name' }], access: [{ role: 'public', read: { visible: { field: 'org', op: 'eq', principal: 'attr.org' } } }] })).toBe(false)
    expect(namesPerson({})).toBe(false)
  })

  test("a rule about the person compares the caller's person, and a caller with none matches nothing", async () => {
    const { compileVisibility } = await import('./install/compile')
    const rule = compileVisibility({ field: 'owner', op: 'eq', principal: 'person' } as never)
    const row = { owner: 'p-1' }
    expect(rule(row, signedIn('u1', 'basic', { person: 'p-1' }))).toBe(true)
    expect(rule(row, signedIn('u1', 'basic', { person: 'p-2' }))).toBe(false)
    // The uid isn't the person, even when it happens to be the row's value.
    expect(rule({ owner: 'u1' }, signedIn('u1'))).toBe(false)
    expect(rule(row, anonymousUser)).toBe(false)
  })
})

describe('no row is compared to a uid (D34, #5033)', () => {
  // A person signs in several ways, so a row keyed by one sign-in is lost to
  // the others: that gave one person two libraries. The sign-in's own records
  // (persons.ts, pairing.ts, sessions-ended.ts) are about sign-ins and keep it.
  const SRC = import.meta.dir
  const ABOUT_SIGN_INS = ['persons.ts', 'pairing.ts', 'sessions-ended.ts']
  const sources = [...new Bun.Glob('**/*.ts').scanSync(SRC)].filter((f) => !/\.(test|suite|isolated)\.ts$/.test(f))
  const read = (f: string) => Bun.file(`${SRC}/${f}`).text()

  test('no query looks rows up by a uid', async () => {
    expect(sources.length).toBeGreaterThan(80)
    const found: string[] = []
    for (const file of sources.filter((f) => !ABOUT_SIGN_INS.includes(f))) {
      for (const m of (await read(file)).matchAll(/(?:equals|arrayContains): \{ field: '(?:uid|userIds)'/g)) found.push(`${file}: ${m[0]}`)
    }
    expect(found).toEqual([])
  })

  test('the rule and derive compiler reads the person, never the uid, and so do the holdings', async () => {
    for (const file of ['install/compile.ts', 'procedures/entitlement.ts', 'procedures/purchase-claim.ts', 'account-token.ts']) {
      const code = (await read(file)).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
      expect([file, /principal\??\.uid|\buid\s*[:,}]/.test(code)]).toEqual([file, false])
    }
  })
})
