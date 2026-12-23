/**
 * Compiling a manifest into a runnable collection (A3, #5).
 *
 * The claim being tested is the one the whole install story rests on: a
 * collection declared as JSON behaves the same as one written in TypeScript.
 * So these do not stop at "the config looks right" — they run the compiled
 * config through the REAL access engine (`getMethodAccess`) and the REAL write
 * pipeline against `MemoryStore`, and compare against what the shipped
 * hand-written configs do.
 *
 * Run: cd functions && bun test src/install/compile.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'

import {
  compileManifest,
  compileDerive,
  compileVisibility,
  compileGrant,
  compileCollection,
} from './compile'
import type { Manifest } from './manifest'
import { validateManifest } from './manifest'
import { unenforcedKeywords } from 'tosijs-schema'
import { ALL, getMethodAccess, getWriteAccess, type CollectionMap } from '../collections/access'
import { ROLES, type UserRoles, type RoleName } from '../collections/roles'
import { MemoryStore } from '../collections/store'
import { runWritePipeline } from '../collections/write-pipeline'

const who = (roles: string[]): UserRoles => ({
  name: 'x',
  contacts: [],
  roles: roles as RoleName[],
  principal: { uid: 'uid' },
})

const opts = {
  unenforced: (s: Record<string, unknown>) =>
    unenforcedKeywords(s as never) as string[],
  knownRoles: Object.values(ROLES),
}

/**
 * A manifest that mirrors the SHIPPED `post` config: public reads everything,
 * public lists only published, authors write.
 */
const blogish: Manifest = {
  manifest: 1,
  name: 'demo',
  version: '1.0.0',
  collections: {
    'demo:post': {
      schema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          date: { type: 'string' },
          secret: { type: 'string' },
        },
        required: ['title'],
      },
      unique: ['slug'],
      access: [
        {
          role: ROLES.public,
          read: 'ALL',
          // The real rule: a post is published iff it has a non-empty date.
          list: { visible: { field: 'date', op: 'nonEmpty' } },
        },
        { role: ROLES.author, write: 'ALL', list: 'ALL' },
      ],
    },
  },
}

describe('the fixture is a manifest the validator accepts', () => {
  test('no validation problems', () => {
    expect(validateManifest(blogish, opts)).toEqual([])
  })
})

describe('compiled collections run through the REAL access engine', () => {
  const collections = compileManifest(blogish) as CollectionMap

  test('public read is ALL', () => {
    expect(getMethodAccess(collections, 'demo:post', 'GET', who([]))).toBe(ALL)
  })

  test('public LIST hides an unpublished row and shows a published one', async () => {
    const access = getMethodAccess(collections, 'demo:post', 'LIST', who([]))
    expect(typeof access).toBe('function')
    const fn = access as (row: unknown) => Promise<unknown>
    expect(await fn({ title: 'draft', date: '' })).toBeInstanceOf(Error)
    expect(await fn({ title: 'live', date: '2026-01-01' })).toMatchObject({
      title: 'live',
    })
  })

  test('an author LISTS everything — the lattice joins, it does not override', async () => {
    // An author also holds the public grant. Most-permissive wins, so the
    // author's `list: ALL` absorbs the public predicate rather than being
    // decided by declaration order.
    expect(
      getMethodAccess(collections, 'demo:post', 'LIST', who([ROLES.author]))
    ).toBe(ALL)
  })

  test('declaration order does not matter', () => {
    const reversed = compileManifest({
      ...blogish,
      collections: {
        'demo:post': {
          ...blogish.collections['demo:post'],
          access: [...blogish.collections['demo:post'].access].reverse(),
        },
      },
    }) as CollectionMap
    expect(
      getMethodAccess(reversed, 'demo:post', 'LIST', who([ROLES.author]))
    ).toBe(ALL)
  })

  test('an unlisted role gets nothing', () => {
    expect(
      getMethodAccess(collections, 'demo:post', 'POST', who([ROLES.editor]))
    ).toBeUndefined()
  })
})

describe('a compiled collection actually writes, end to end', () => {
  test('the write pipeline honours the compiled schema and unique constraint', async () => {
    const collections = compileManifest(blogish) as CollectionMap
    const config = collections['demo:post']
    const store = new MemoryStore()
    const deps = {
      now: () => '2026-09-18T00:00:00.000Z',
      isUnique: (field: string, value: unknown) =>
        store.isUnique('demo:post', field, value, 'demo:post/a'),
    }

    // Schema rejection comes from the manifest's own schema.
    const bad = await runWritePipeline(
      {
        method: 'POST',
        body: { date: '2026-01-01', slug: 'a' },
        existing: {},
        exists: false,
        config,
        userRoles: who([ROLES.author]),
      },
      deps
    )
    expect(bad).toMatchObject({ status: 'rejected', reason: 'schema' })

    const good = await runWritePipeline(
      {
        method: 'POST',
        body: { title: 'ok', slug: 'a' },
        existing: {},
        exists: false,
        config,
        userRoles: who([ROLES.author]),
      },
      deps
    )
    expect(good.status).toBe('write')
  })
})

describe('visibility predicates', () => {
  const v = (spec: never) => compileVisibility(spec)

  test('nonEmpty treats absent, empty and whitespace alike', () => {
    const f = v({ field: 'date', op: 'nonEmpty' } as never)
    expect(f({})).toBe(false)
    expect(f({ date: '' })).toBe(false)
    expect(f({ date: '   ' })).toBe(false)
    expect(f({ date: '2026-01-01' })).toBe(true)
  })

  test('includes matches an array member, not a substring', () => {
    const f = v({ field: 'tags', op: 'includes', value: 'public' } as never)
    expect(f({ tags: ['public'] })).toBe(true)
    expect(f({ tags: ['publication'] })).toBe(false)
    expect(f({ tags: 'public' })).toBe(false)
  })

  test('all/any compose', () => {
    const f = v({
      all: [
        { field: 'tags', op: 'includes', value: 'public' },
        { field: 'date', op: 'nonEmpty' },
      ],
    } as never)
    expect(f({ tags: ['public'], date: '2026' })).toBe(true)
    expect(f({ tags: ['public'], date: '' })).toBe(false)
  })

  test('an unknown op DENIES rather than grants', () => {
    // Unreachable through the validator, but the direction matters: a predicate
    // nobody understands must never read as permission.
    expect(v({ field: 'x', op: 'bogus' } as never)({ x: 1 })).toBe(false)
  })
})

describe('a principal operand compares a row to the CALLER (#4449)', () => {
  /** A caller who is `person`, signed in as something else: rows name the person (D34, #5033). */
  const caller = (person?: string, extra: Partial<UserRoles> = {}): UserRoles => ({
    name: 'x',
    contacts: [],
    roles: [],
    ...(person !== undefined ? { principal: { uid: `uid-of-${person}` }, person } : {}),
    ...extra,
  })
  const own = compileVisibility({ field: 'owner', op: 'eq', principal: 'uid' } as never)
  const reader = compileVisibility({ field: 'readers', op: 'includes', principal: 'uid' } as never)

  test('eq matches the caller and nobody else', () => {
    expect(own({ owner: 'ada' }, caller('ada'))).toBe(true)
    expect(own({ owner: 'ada' }, caller('bob'))).toBe(false)
  })

  test('includes matches membership of an array, never a substring', () => {
    expect(reader({ readers: ['ada', 'bob'] }, caller('bob'))).toBe(true)
    expect(reader({ readers: ['ada'] }, caller('bob'))).toBe(false)
    expect(reader({ readers: 'bob' }, caller('bob'))).toBe(false)
    expect(reader({ readers: ['bobby'] }, caller('bob'))).toBe(false)
  })

  test('no caller, no match: anonymous never satisfies a rule about "you"', () => {
    expect(own({ owner: 'ada' }, caller())).toBe(false)
    expect(own({ owner: 'ada' }, null)).toBe(false)
    expect(own({ owner: 'ada' })).toBe(false)
    // An absent owner is not "equal" to an absent caller.
    expect(own({}, caller())).toBe(false)
    expect(own({ owner: '' }, caller(''))).toBe(false)
  })

  test('it is who is calling, never whom a role document names (#28)', () => {
    // A shared role document names someone else first.
    expect(own({ owner: 'ada' }, caller(undefined, { persons: ['ada'] }))).toBe(false)
    expect(own({ owner: 'ada' }, caller('bob', { persons: ['ada', 'bob'] }))).toBe(false)
  })

  test('`person` and `uid`, its older spelling, are one thing, and neither is the sign-in (D34, #5033)', () => {
    for (const principal of ['person', 'uid']) {
      const rule = compileVisibility({ field: 'owner', op: 'eq', principal } as never)
      expect([principal, rule({ owner: 'ada' }, caller('ada')), rule({ owner: 'uid-of-ada' }, caller('ada'))]).toEqual([principal, true, false])
      // Signed in, with no person yet: nothing is theirs, a row at their own uid included.
      expect(rule({ owner: 'uid-1' }, caller(undefined, { principal: { uid: 'uid-1' } }))).toBe(false)
    }
  })

  test('types never coerce: a numeric owner is not the string id', () => {
    expect(own({ owner: 7 }, caller('7'))).toBe(false)
  })

  test('it composes with constants under all/any', () => {
    const visible = compileVisibility({
      any: [
        { field: 'restricted', op: 'absent' },
        { field: 'readers', op: 'includes', principal: 'uid' },
      ],
    } as never)
    expect(visible({ title: 'open' }, caller())).toBe(true)
    expect(visible({ restricted: true, readers: ['ada'] }, caller('ada'))).toBe(true)
    expect(visible({ restricted: true, readers: ['ada'] }, caller('bob'))).toBe(false)
    expect(visible({ restricted: true, readers: ['ada'] }, caller())).toBe(false)
  })

  test('a compiled grant reads the caller from the CALL, so one compile serves everyone', async () => {
    const grant = compileGrant({ visible: { field: 'owner', op: 'eq', principal: 'uid' } } as never) as (
      row: unknown,
      who?: UserRoles
    ) => Promise<unknown>
    const row = { owner: 'ada', shows: [] }
    expect(await grant(row, caller('ada'))).toEqual(row)
    expect(await grant(row, caller('bob'))).toBeInstanceOf(Error)
  })

  test('through the REAL access engine: a public grant keeps each caller to their own rows', async () => {
    const [config] = Object.values(
      compileManifest({
        manifest: 1,
        name: 'll',
        version: '1.0.0',
        collections: {
          'll:library': {
            schema: { type: 'object' },
            access: [
              {
                role: ROLES.public,
                read: { visible: { field: 'owner', op: 'eq', principal: 'uid' } },
                list: { visible: { field: 'owner', op: 'eq', principal: 'uid' } },
              },
            ],
          },
        },
      } as Manifest)
    )
    const collections: CollectionMap = { 'll:library': config }
    const ada = caller('ada')
    const read = getMethodAccess(collections, 'll:library', 'GET', ada)
    expect(typeof read).toBe('function')
    const filter = read as (row: unknown, who: UserRoles) => Promise<unknown>
    expect(await filter({ owner: 'ada' }, ada)).toEqual({ owner: 'ada' })
    expect(await filter({ owner: 'bob' }, ada)).toBeInstanceOf(Error)
  })
})

describe('restricted writes compile to guards only the write pipeline reads (#4449)', () => {
  const own = { visible: { field: 'owner', op: 'eq', principal: 'uid' } }
  const accept = { type: 'object', properties: { owner: { type: 'string' } } }
  const configFor = (access: unknown[]) =>
    Object.values(
      compileManifest({
        manifest: 1,
        name: 'll',
        version: '1.0.0',
        collections: { 'll:shelf': { schema: { type: 'object' }, access } },
      } as Manifest)
    )[0]
  const caller = (person: string, roles: string[] = [], extra: Partial<UserRoles> = {}): UserRoles => ({
    name: 'x',
    contacts: [],
    roles: roles as RoleName[],
    principal: { uid: `uid-of-${person}` },
    person,
    ...extra,
  })

  test('getMethodAccess still REFUSES a guarded write, so callers that cannot enforce one stay closed', () => {
    const collections: CollectionMap = {
      'll:shelf': configFor([{ role: ROLES.public, write: { ...own, accept } }]),
    }
    expect(getMethodAccess(collections, 'll:shelf', 'PUT', caller('ada'))).toBeUndefined()
  })

  test('getWriteAccess hands the guard over, and it judges rows against the caller', () => {
    const collections: CollectionMap = {
      'll:shelf': configFor([{ role: ROLES.public, write: { ...own, accept } }]),
    }
    const ada = caller('ada')
    const guards = getWriteAccess(collections, 'll:shelf', 'PUT', ada)
    expect(Array.isArray(guards)).toBe(true)
    const [guard] = guards as Array<{ visible: (r: unknown, w: UserRoles) => boolean; accept: unknown }>
    expect(guard.visible({ owner: 'ada' }, ada)).toBe(true)
    expect(guard.visible({ owner: 'bob' }, ada)).toBe(false)
    expect(guard.accept).toEqual(accept)
  })

  test('ALL from any held role absorbs the guards', () => {
    const collections: CollectionMap = {
      'll:shelf': configFor([
        { role: ROLES.public, write: { ...own, accept } },
        { role: ROLES.editor, write: 'ALL' },
      ]),
    }
    expect(getWriteAccess(collections, 'll:shelf', 'PUT', caller('ed', [ROLES.editor]))).toBe(ALL)
    expect(Array.isArray(getWriteAccess(collections, 'll:shelf', 'PUT', caller('ada')))).toBe(true)
  })

  test('no write grant, no write access; and a read method is not a write', () => {
    const collections: CollectionMap = { 'll:shelf': configFor([{ role: ROLES.public, read: own }]) }
    expect(getWriteAccess(collections, 'll:shelf', 'PUT', caller('ada'))).toBeUndefined()
    const guarded: CollectionMap = { 'll:shelf': configFor([{ role: ROLES.public, write: { ...own, accept } }]) }
    expect(getWriteAccess(guarded, 'll:shelf', 'GET', caller('ada'))).toBeUndefined()
    expect(getWriteAccess(guarded, 'll:nope', 'PUT', caller('ada'))).toBeUndefined()
  })

  test("a token's caveats apply first, as for every grant", () => {
    const collections: CollectionMap = {
      'll:shelf': configFor([{ role: ROLES.public, write: { ...own, accept } }]),
    }
    const scoped = caller('ada', [], {
      token: { id: 't', label: 'agent', methods: ['GET', 'LIST'] } as never,
    })
    expect(getWriteAccess(collections, 'll:shelf', 'PUT', scoped)).toBeUndefined()
  })
})

describe('projections', () => {
  test('a projection strains to declared properties and keeps _path', async () => {
    const grant = compileGrant({
      project: { type: 'object', properties: { title: {} } },
    })
    const out = (await (grant as (r: unknown) => Promise<unknown>)({
      _path: 'demo:post/a',
      title: 'keep',
      secret: 'drop',
    })) as Record<string, unknown>
    expect(out).toEqual({ _path: 'demo:post/a', title: 'keep' })
  })

  test('a projection does NOT hide a row missing one of its fields', async () => {
    // `filter()` re-validates, so a projection with `required` would drop the
    // whole row instead of projecting it — turning a field restriction into a
    // row restriction. Compiling to a property list avoids that entirely.
    const grant = compileGrant({
      project: { type: 'object', properties: { title: {}, missing: {} }, required: ['missing'] },
    })
    const out = await (grant as (r: unknown) => Promise<unknown>)({ title: 'a' })
    expect(out).toEqual({ title: 'a' })
  })

  test('visibility applies before projection', async () => {
    const grant = compileGrant({
      visible: { field: 'date', op: 'nonEmpty' },
      project: { type: 'object', properties: { title: {} } },
    })
    const fn = grant as (r: unknown) => Promise<unknown>
    expect(await fn({ title: 'x', date: '' })).toBeInstanceOf(Error)
    expect(await fn({ title: 'x', date: '2026' })).toEqual({ title: 'x' })
  })
})

describe('lte/gte — added for capability ceilings (#11)', () => {
  const vis = (op: 'lte' | 'gte', value: unknown) =>
    compileVisibility({ field: 'bytes', op, value } as never)

  test('numbers compare numerically', () => {
    expect(vis('lte', 1000)({ bytes: 999 })).toBe(true)
    expect(vis('lte', 1000)({ bytes: 1000 })).toBe(true)
    expect(vis('lte', 1000)({ bytes: 1001 })).toBe(false)
    expect(vis('gte', 1000)({ bytes: 1001 })).toBe(true)
    expect(vis('gte', 1000)({ bytes: 999 })).toBe(false)
  })

  test('strings compare lexically — for date cutoffs', () => {
    const before = compileVisibility({
      field: 'date',
      op: 'lte',
      value: '2026-01-01',
    } as never)
    expect(before({ date: '2025-12-31' })).toBe(true)
    expect(before({ date: '2026-06-01' })).toBe(false)
  })

  test('MISMATCHED TYPES DENY — never coerce', () => {
    // `'10' <= 9` is a comparison nobody meant, and for a ceiling a surprising
    // `true` is granted excess. So a type mismatch is a denial, not a guess.
    expect(vis('lte', 1000)({ bytes: '999' })).toBe(false)
    expect(vis('lte', '1000')({ bytes: 999 })).toBe(false)
    expect(vis('gte', 0)({ bytes: true })).toBe(false)
    expect(vis('lte', 1000)({ bytes: null })).toBe(false)
  })

  test('an ABSENT field denies a ceiling', () => {
    // "no bytes declared" must not read as "within the limit".
    expect(vis('lte', 1000)({})).toBe(false)
  })

  test('an unknown op still denies', () => {
    expect(
      compileVisibility({ field: 'x', op: 'sorta-lte' } as never)({ x: 1 })
    ).toBe(false)
  })
})

describe('envelope.seq compiles to the commit-path flag (#14)', () => {
  test('declared true, it is set', () => {
    const c = compileCollection({
      schema: { type: 'object' },
      envelope: { seq: true },
      access: [{ role: 'author', read: 'ALL' }],
    } as never)
    expect(c.seq).toBe(true)
  })

  test('absent or false, it is not — a sequence is opt-IN', () => {
    // A total order serialises writes to the collection. Defaulting it on
    // would put every collection behind one counter document without anyone
    // choosing that.
    for (const envelope of [undefined, { seq: false }] as never[]) {
      const c = compileCollection({
        schema: { type: 'object' },
        envelope,
        access: [{ role: 'author', read: 'ALL' }],
      } as never)
      expect(c.seq).toBeUndefined()
    }
  })

  test('it composes with envelope.version rather than replacing it', () => {
    const c = compileCollection({
      schema: { type: 'object' },
      envelope: { seq: true, version: { bumpOn: ['source'] } },
      access: [{ role: 'author', read: 'ALL' }],
    } as never)
    expect(c.seq).toBe(true)
    expect(typeof c.validate).toBe('function')
  })
})

describe('derive: principal reads the REQUEST principal (#18)', () => {
  // It was compiled with `principal: {}` hardcoded, so it produced `''` for
  // everyone — a declared feature wired to nothing. A collection is compiled
  // once and cached across requests, so anything captured at compile time
  // would be whoever happened to trigger the compile.
  const config = compileCollection({
    schema: { type: 'object' },
    derive: [{ op: 'principal', to: 'author', field: 'uid' }],
    access: [{ role: 'author', write: 'ALL' }],
  } as never)

  const who = (over = {}) =>
    ({ name: 'Ada', principal: { uid: 'uid-9' }, person: 'p-9', persons: ['p-9'], _id: 'role-3', roles: [], contacts: [], ...over }) as never

  test('it fills from the caller', async () => {
    const out = await config.validate!({ t: 'x' }, who(), {})
    expect((out as Record<string, unknown>).author).toBe('p-9')
  })

  test('two callers get two answers — the whole point', async () => {
    const a = await config.validate!({ t: 'x' }, who(), {})
    const b = await config.validate!({ t: 'x' }, who({ principal: { uid: 'uid-2' }, person: 'p-2' }), {})
    expect((a as Record<string, unknown>).author).toBe('p-9')
    expect((b as Record<string, unknown>).author).toBe('p-2')
  })

  test('a value the caller SUPPLIED wins — a derive is a default', async () => {
    const out = await config.validate!({ t: 'x', author: 'chosen' }, who(), {})
    expect((out as Record<string, unknown>).author).toBe('chosen')
  })

  test('an unattributable caller leaves it ABSENT, not empty-string', async () => {
    // `author: ''` passes a `type: string` schema, means nothing, and then
    // blocks the default on every later write because the field is set.
    const out = await config.validate!({ t: 'x' }, { roles: [] } as never, {})
    expect('author' in (out as Record<string, unknown>)).toBe(false)
  })

  test('name and roleId resolve too', async () => {
    const byName = compileCollection({
      schema: { type: 'object' },
      derive: [
        { op: 'principal', to: 'who', field: 'name' },
        { op: 'principal', to: 'roleRef', field: 'roleId' },
      ],
      access: [{ role: 'author', write: 'ALL' }],
    } as never)
    const out = (await byName.validate!({ t: 'x' }, who(), {})) as Record<string, unknown>
    expect(out.who).toBe('Ada')
    expect(out.roleRef).toBe('role-3')
  })
})

describe('derive: a required principal field (a post names its author)', () => {
  // The editor sent `author: ''` when the signed-in name had not loaded, and a
  // post went out with no byline (2026-11-12). Now the server fills it, or
  // refuses the write.
  const config = compileCollection({
    schema: { type: 'object' },
    derive: [{ op: 'principal', to: 'author', field: 'name', required: true }],
    access: [{ role: 'author', write: 'ALL' }],
  } as never)
  const validate = config.validate as (d: unknown, r: unknown, e: unknown) => Promise<unknown>
  const ada = { name: 'Ada', roles: ['author'], contacts: [], principal: { uid: 'u', name: 'Ada' } } as never
  const nameless = { roles: ['author'], contacts: [], principal: { uid: 'u' } } as never

  test('an empty or blank author is the caller\'s name', async () => {
    for (const author of [undefined, '', '  ']) {
      const out = await validate({ t: 'x', author }, ada, {})
      expect((out as Record<string, unknown>).author).toBe('Ada')
    }
  })

  test('a supplied author is kept', async () => {
    const out = await validate({ t: 'x', author: 'Guest Writer' }, ada, {})
    expect((out as Record<string, unknown>).author).toBe('Guest Writer')
  })

  test('no author and no published name: refused', async () => {
    const out = await validate({ t: 'x', author: '' }, nameless, {})
    expect(out).toBeInstanceOf(Error)
    expect((out as Error).message).toContain('author')
  })

  test('a name that is an email is not published, so it is refused too', async () => {
    const emailOnly = { name: 'me@example.org', roles: ['author'], contacts: [], principal: { uid: 'u', name: 'me@example.org' } } as never
    expect(await validate({ t: 'x' }, emailOnly, {})).toBeInstanceOf(Error)
  })

  test('without required, the same caller writes with no author (as before)', async () => {
    const optional = compileCollection({
      schema: { type: 'object' },
      derive: [{ op: 'principal', to: 'author', field: 'name' }],
      access: [{ role: 'author', write: 'ALL' }],
    } as never)
    const validateOptional = optional.validate as (d: unknown, r: unknown, e: unknown) => Promise<unknown>
    expect(await validateOptional({ t: 'x' }, nameless, {})).not.toBeInstanceOf(Error)
  })
})

describe('immutable compiles to the pipeline flag (#25)', () => {
  const compile = (immutable?: boolean) =>
    compileCollection({
      schema: { type: 'object' },
      ...(immutable === undefined ? {} : { immutable }),
      access: [{ role: 'author', read: 'ALL' }],
    } as never)

  test('declared true, it is set', () => {
    // It was accepted by the validator and compiled to NOTHING before #25 — a
    // manifest could declare its log immutable and every writer could still
    // rewrite it. A declared guarantee wired to nothing is worse than none.
    expect(compile(true).immutable).toBe(true)
  })

  test('absent or false, it is not', () => {
    expect(compile().immutable).toBeUndefined()
    expect(compile(false).immutable).toBeUndefined()
  })
})

describe('derive: principal names who AUTHENTICATED (#28; 0.2.1 review, B1)', () => {
  // The derive context read the role document's first uid and the role document's name, so a
  // contact-matched writer on a document listing a service principal first
  // had a derived author field naming the service principal — while `_by`
  // named the writer. One document, two authors.
  const c = compileCollection({
    schema: { type: 'object' },
    derive: [
      { op: 'principal', to: 'author', field: 'uid' },
      { op: 'principal', to: 'authorName', field: 'name' },
    ],
    access: [{ role: 'author', write: 'ALL' }],
  } as never)
  const roles = {
    _id: 'shared-doc',
    name: 'Service Principal',
    contacts: [],
    roles: ['author'],
    principal: { uid: 'human-uid', name: 'Human Being' },
    person: 'human',
    persons: ['service', 'human'],
  }

  test('who and their name come from the caller, not the document', async () => {
    const validate = c.validate as (d: unknown, r: unknown, e: unknown) => Promise<Record<string, unknown>>
    const out = await validate({}, roles, {})
    expect(out.author).toBe('human')
    expect(out.authorName).toBe('Human Being')
  })

  test('without a principal, no sign-in is made up; the name is the document\'s', async () => {
    const validate = c.validate as (d: unknown, r: unknown, e: unknown) => Promise<Record<string, unknown>>
    const { principal: _p, person: _who, ...legacy } = roles
    void _p
    void _who
    const out = await validate({}, legacy, {})
    expect('author' in out).toBe(false)
    expect(out.authorName).toBe('Service Principal')
  })
})

describe('derive:principal never derives an email name (0.2.1 re-review)', () => {
  test('a sole owner of an email-named document with a display name → the display name', async () => {
    const c = compileCollection({
      schema: { type: 'object' },
      derive: [{ op: 'principal', to: 'authorName', field: 'name' }],
      access: [{ role: 'author', write: 'ALL' }],
    } as never)
    const validate = c.validate as (d: unknown, r: unknown, e: unknown) => Promise<Record<string, unknown>>
    const out = await validate(
      {},
      { name: 'owner@example.org', contacts: [], roles: ['author'], principal: { uid: 'me', name: 'Ada' } },
      {}
    )
    expect(out.authorName).toBe('Ada')
  })
})

describe('a storage area compiles with its limits and the metadata schema (#1136)', () => {
  test('blob passes through; schema defaults to BLOB_META_SCHEMA', async () => {
    const { BLOB_META_SCHEMA } = await import('../collections/blob')
    const c = compileCollection({
      blob: { maxBytes: 1000 },
      access: [{ role: 'author', read: 'ALL' }],
    } as never)
    expect(c.blob).toEqual({ maxBytes: 1000 })
    expect(c.schema).toBe(BLOB_META_SCHEMA as never)
  })
})

describe('a grant the validator would refuse compiles to one that admits nothing (0.5.0 review B2)', () => {
  // These reach the compiler from storage: installed before the validator
  // closed them, so nothing re-validated them. Each used to admit.
  const pub = { field: 'tags', op: 'includes', value: 'public' }
  const mine = { field: 'owner', op: 'eq', principal: 'uid' }
  const accept = { type: 'object' }
  const ada: UserRoles = { name: 'ada', contacts: [], roles: [], principal: { uid: 'uid-ada' }, person: 'ada' }
  const configFor = (access: unknown[]) =>
    Object.values(
      compileManifest({
        manifest: 1,
        name: 'zz',
        version: '1.0.0',
        collections: { 'zz:row': { schema: { type: 'object' }, access } },
      } as unknown as Manifest)
    )[0]
  const collections = (access: unknown[]): CollectionMap => ({ 'zz:row': configFor(access) })
  const ROWS = [{ owner: 'ada', tags: ['public'] }, { owner: 'bob', tags: ['public'] }, { owner: 'bob', secret: true }]

  const reads = async (grant: unknown) => {
    const read = getMethodAccess(collections([{ role: ROLES.public, read: grant }]), 'zz:row', 'GET', ada)
    if (read === ALL) return ROWS
    if (typeof read !== 'function') return []
    const out = []
    for (const row of ROWS) {
      const seen = await (read as (r: unknown, w: UserRoles) => Promise<unknown>)(row, ada)
      if (!(seen instanceof Error)) out.push(seen)
    }
    return out
  }
  const writableRows = (grant: unknown) => {
    const guards = getWriteAccess(collections([{ role: ROLES.public, write: grant }]), 'zz:row', 'PUT', ada)
    if (!Array.isArray(guards)) return guards === ALL ? ROWS : []
    return ROWS.filter((row) => guards.some((g) => g.visible(row, ada)))
  }

  test('a write grant with only accept sees no row: nothing replaced, nothing deleted', () => {
    expect(writableRows({ accept })).toEqual([])
  })

  test('a misspelled or misplaced grant key admits nothing, on read, list and write', async () => {
    for (const grant of [{ visble: mine }, { principal: 'uid' }, { visibility: mine }]) {
      expect(await reads(grant)).toEqual([])
      expect(writableRows({ ...grant, accept })).toEqual([])
    }
    const list = getMethodAccess(collections([{ role: ROLES.public, list: { visble: mine } }]), 'zz:row', 'LIST', ada)
    expect(await (list as (r: unknown, w: UserRoles) => Promise<unknown>)(ROWS[0], ada)).toBeInstanceOf(Error)
  })

  test('a schema arm, never evaluated, matches nothing', async () => {
    expect(await reads({ visible: { schema: { properties: { secret: { enum: [false] } } } } })).toEqual([])
    expect(compileVisibility({ schema: {} } as never)(ROWS[0], ada)).toBe(false)
  })

  test('a combinator with a second key matches nothing', async () => {
    for (const visible of [{ all: [pub], ...mine }, { all: [pub], any: [mine] }, { any: [pub], alll: [mine] }]) {
      expect(await reads({ visible })).toEqual([])
      expect(writableRows({ visible, accept })).toEqual([])
    }
  })

  test('well-formed grants still work', async () => {
    expect(await reads({ visible: pub })).toEqual([ROWS[0], ROWS[1]])
    expect(writableRows({ visible: mine, accept })).toEqual([ROWS[0]])
    expect(await reads({ visible: { any: [pub, mine] } })).toEqual([ROWS[0], ROWS[1]])
  })
})

describe('derive ops never write the envelope, and a malformed one refuses writes (0.5.0 re-review)', () => {
  const ctx = { now: () => '2026-12-06T00:00:00.000Z', random: () => 0.5 }
  test('a stored op aimed at a stamp, or malformed, compiles to refusing every write', () => {
    for (const ops of [
      [{ op: 'constant', to: '_by', value: 'someone' }],
      [{ op: 'now', to: '_created' }],
      [{ op: 'principal', to: 'author', field: 'name', requried: true }],
    ]) {
      const derive = compileDerive(ops as never, ctx as never)
      expect(derive({ title: 'x' })).toBeInstanceOf(Error)
    }
  })
  test('well-formed ops still derive', () => {
    const derive = compileDerive([{ op: 'constant', to: 'kind', value: 'note' }] as never, ctx as never)
    expect(derive({ title: 'x' })).toEqual({ title: 'x', kind: 'note' })
  })
})

describe('an id rule reads the address, never a stored field (#4790)', () => {
  const mine = compileVisibility({ field: '_id', op: 'eq', principal: 'uid' } as never)
  const ada = { roles: [], principal: { uid: 'uid-ada' }, person: 'ada' } as never
  test('the last segment of the endpoint-set _path', () => {
    expect(mine({ _path: 'll:home/ada' }, ada)).toBe(true)
    expect(mine({ _path: 'll:home/bob' }, ada)).toBe(false)
  })
  test('a stored _id is ignored; no address, no match', () => {
    expect(mine({ _id: 'ada', _path: 'll:home/bob' }, ada)).toBe(false)
    expect(mine({ _id: 'ada' }, ada)).toBe(false)
    expect(mine({ _path: 'ada' }, ada)).toBe(false)
    expect(mine({ _path: 'll:home/ada' }, null as never)).toBe(false)
  })
  test('a constant works too', () => {
    const settings = compileVisibility({ field: '_id', op: 'eq', value: 'settings' } as never)
    expect(settings({ _path: 'll:config/settings' })).toBe(true)
    expect(settings({ _path: 'll:config/other' })).toBe(false)
  })
  test('without an address every _id leaf denies, neq and absent included (#4888)', () => {
    for (const leaf of [
      { field: '_id', op: 'neq', value: 'private' },
      { field: '_id', op: 'absent' },
      { field: '_id', op: 'nonEmpty' },
      { field: '_id', op: 'eq', value: 'settings' },
    ]) {
      const rule = compileVisibility(leaf as never)
      expect([leaf.op, rule({ _id: 'public', path: 'x' })]).toEqual([leaf.op, false])
    }
    // With the address, neq still means what it says.
    expect(compileVisibility({ field: '_id', op: 'neq', value: 'private' } as never)({ _path: 'a:b/public' })).toBe(true)
    expect(compileVisibility({ field: '_id', op: 'neq', value: 'private' } as never)({ _path: 'a:b/private' })).toBe(false)
  })
})

describe("a schema may require what the derive fills (#4875, found live by the podcast app)", () => {
  const ada = { name: 'Ada', roles: ['author'], contacts: [], principal: { uid: 'uid-ada', name: 'Ada' }, person: 'person-ada' } as never
  const pipe = async (collection: Record<string, unknown>, body: Record<string, unknown>) => {
    const { runWritePipeline } = await import('../collections/write-pipeline')
    return runWritePipeline(
      { method: 'POST', body, existing: null, config: compileCollection(collection as never), userRoles: ada },
      { isUnique: async () => true, now: () => '2026-12-06T00:00:00.000Z' } as never
    )
  }
  const library = {
    schema: { type: 'object', properties: { library: { type: 'array' }, owner: { type: 'string' } }, required: ['library', 'owner'] },
    derive: [{ op: 'principal', to: 'owner', field: 'uid', required: true }],
    access: [{ role: 'author', write: 'ALL' }],
  }

  test('the caller leaves it to the derive: written, with it filled', async () => {
    const out = await pipe(library, { library: [] })
    expect(out.status).toBe('write')
    expect((out as { data: Record<string, unknown> }).data.owner).toBe('person-ada')
  })

  test('still required of what lands: a derive that fills the wrong type is refused after the transform', async () => {
    const stamped = {
      schema: { type: 'object', properties: { t: { type: 'string' }, at: { type: 'number' } }, required: ['t', 'at'] },
      derive: [{ op: 'now', to: 'at' }],
      access: [{ role: 'author', write: 'ALL' }],
    }
    expect(await pipe(stamped, { t: 'x' })).toMatchObject({ status: 'rejected', reason: 'schema', message: 'schema validation failed after the transform' })
  })

  test("the caller's own fields are still type-checked before the transform", async () => {
    expect(await pipe(library, { library: 'not an array' })).toMatchObject({ status: 'rejected', reason: 'schema', message: 'schema validation failed' })
    expect(await pipe(library, { library: [], owner: 42 })).toMatchObject({ status: 'rejected', reason: 'schema' })
  })

  test('a version bump the closed schema does not list is not judged after the transform', async () => {
    const versioned = {
      schema: { type: 'object', properties: { body: { type: 'string' }, owner: { type: 'string' } }, required: ['body', 'owner'], additionalProperties: false },
      derive: [{ op: 'principal', to: 'owner', field: 'uid' }],
      envelope: { version: { bumpOn: ['body'] } },
      access: [{ role: 'author', write: 'ALL' }],
    }
    expect((await pipe(versioned, { body: 'b' })).status).toBe('write')
  })

  test('without derive, nothing changes: a missing required field is refused before anything runs', async () => {
    const plain = { schema: library.schema, access: library.access }
    expect(await pipe(plain, { library: [] })).toMatchObject({ status: 'rejected', reason: 'schema', message: 'schema validation failed' })
  })
})
