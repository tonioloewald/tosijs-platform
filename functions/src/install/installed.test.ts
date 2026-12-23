/**
 * Installed collections reaching `/doc` and `/docs` (#5).
 *
 * Two questions, and they have opposite failure costs.
 *
 * **Does an installed collection work?** If not, virta is blocked — annoying,
 * loud, fixed in an afternoon.
 *
 * **Can an installed collection reach anything it should not?** If so, a
 * third-party manifest shadows `role` and rewrites the input to everyone's
 * authorization. Silent, and the blast radius is the whole host. So most of
 * this file is the second question.
 *
 * Run: cd functions && bun test src/install/installed.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'

import {
  configsFromInstalled,
  mergePlatformLast,
  collectionsFor,
  withPlatformHooks,
  InstalledConfigSource,
} from './installed'
import { MemoryStore } from '../collections/store'
import { setDataStoreProvider, type DataStoreProvider } from '../datastore'
import { EPOCH_DOC } from './install-store'
import { PLATFORM_HOOKS } from '../collections/hooks'
import { compileStored } from '../collections/registry'
import { COLLECTIONS } from '../collections'
import { ALL, getMethodAccess, type CollectionMap } from '../collections/access'
import { ROLES, type UserRoles, type RoleName } from '../collections/roles'
import type { Grant } from './apply'
import type { Manifest } from './manifest'
import '../collections/role'
import '../collections/config'

const who = (roles: string[]): UserRoles => ({
  name: 'x',
  contacts: [],
  roles: roles as RoleName[],
  principal: { uid: 'uid' },
})

const grant = (over: Partial<Grant> = {}): Grant => ({
  name: 'virta',
  activeVersion: '1.0.0',
  status: 'active',
  capabilities: [],
  ...over,
})

const manifest = (
  collections: Record<string, unknown>,
  name = 'virta'
): Manifest =>
  ({
    manifest: 1,
    name,
    version: '1.0.0',
    collections,
  }) as Manifest

const TASK = {
  schema: { type: 'object', properties: { title: { type: 'string' } } },
  access: [{ role: ROLES.admin, read: 'ALL', write: 'ALL', list: 'ALL' }],
}

describe('an installed manifest becomes usable config', () => {
  const configs = configsFromInstalled([
    { grant: grant(), manifest: manifest({ 'virta:task': TASK }) },
  ])

  test('it produces a namespaced, provenanced entry', () => {
    expect(configs).toHaveLength(1)
    expect(configs[0]).toMatchObject({
      name: 'virta:task',
      namespace: 'virta',
      version: '1.0.0',
    })
  })

  test('it compiles and grants what the manifest said', () => {
    const { collections, failed } = compileStored(configs)
    expect(failed).toEqual([])
    expect(getMethodAccess(collections, 'virta:task', 'GET', who([ROLES.admin])))
      .toBe(ALL)
    // …and nothing to anyone else, by deny-default.
    expect(
      getMethodAccess(collections, 'virta:task', 'GET', who([ROLES.author]))
    ).toBeUndefined()
  })
})

describe('what a planted manifest cannot do', () => {
  // These matter because the manifest document lives in the datastore, so the
  // install endpoint is not the only way one can arrive: a direct write, a
  // restored backup, or a record installed before the rule tightened.
  const planted = (collections: Record<string, unknown>, name = 'virta') =>
    configsFromInstalled([{ grant: grant({ name }), manifest: manifest(collections, name) }])

  test('it cannot declare a BARE name — that is the platform"s space', () => {
    for (const bare of ['role', 'post', 'config', 'module', 'anything']) {
      expect(planted({ [bare]: TASK })).toEqual([])
    }
  })

  test('it cannot declare ANOTHER library"s namespace', () => {
    expect(planted({ 'other:task': TASK })).toEqual([])
  })

  test('the refusal is per-collection, not per-manifest', () => {
    // One bad key must not take the whole library down, and must not smuggle
    // the rest of the library in either.
    const configs = planted({ role: TASK, 'virta:task': TASK })
    expect(configs.map((c) => c.name)).toEqual(['virta:task'])
  })

  test('a library named "system" cannot declare the platform"s system:* (M2)', () => {
    // system:claim, system:host and system:seq are safe only because nothing
    // registers them. A manifest that did would reopen the claim ceremony,
    // mark a consumer's host a sandbox, or rewind a sequence.
    for (const key of ['system:claim', 'system:host', 'system:seq', 'system:registry']) {
      expect(planted({ [key]: TASK }, 'system')).toEqual([])
    }
  })

  test('a planted system:* key is DROPPED from the merge, not just outranked', () => {
    // A batch merges the maps of every collection it touches, so a key that
    // survived here would ride along with any legitimate write.
    const merged = mergePlatformLast({
      'system:claim': { schema: {}, access: { public: { write: ALL } } } as never,
      'virta:task': { schema: {}, access: {} } as never,
    })
    expect('system:claim' in merged).toBe(false)
    expect(merged['virta:task']).toBeDefined()
  })

  test('and even if one slipped through, platform still wins the merge', () => {
    // Belt and braces. `refuseDeclaration` above is the real defence; this is
    // what happens if it ever has a hole.
    const hostile: CollectionMap = {
      role: { schema: {}, access: { public: { write: ALL } } } as never,
      'virta:task': { schema: {}, access: {} } as never,
    }
    const merged = mergePlatformLast(hostile)
    expect(merged.role).toBe(COLLECTIONS.role)
    expect(merged.role).not.toBe(hostile.role)
    // `role` is owner-only (D4) and stays that way.
    expect(getMethodAccess(merged, 'role', 'PUT', who([]))).toBeUndefined()
    // The library's own collection is untouched by the merge.
    expect(merged['virta:task']).toBe(hostile['virta:task'])
  })
})

describe('a broken install fails closed, and only for itself', () => {
  test('a grant whose manifest is missing contributes nothing', () => {
    const problems: string[] = []
    const configs = configsFromInstalled(
      [
        { grant: grant({ name: 'gone' }), manifest: null },
        { grant: grant(), manifest: manifest({ 'virta:task': TASK }) },
      ],
      (m) => problems.push(m)
    )
    expect(configs.map((c) => c.name)).toEqual(['virta:task'])
    expect(problems.join()).toContain('manifest is missing')
  })

  test('a PENDING grant stays live at its active version', () => {
    // A pending grant is a live install whose UPGRADE is parked waiting on a
    // human. Treating it as uninstalled means asking for one new capability
    // takes the library offline until somebody clicks approve — a safety
    // prompt that causes an outage teaches operators to approve without
    // reading. The query in `load()` is what enforces this; here we pin that
    // the shape carries no additional filter.
    const configs = configsFromInstalled([
      {
        grant: grant({ status: 'pending' }),
        manifest: manifest({ 'virta:task': TASK }),
      },
    ])
    expect(configs.map((c) => c.name)).toEqual(['virta:task'])
    expect(configs[0].version).toBe('1.0.0')
  })

  test('a grant with no active version contributes nothing', () => {
    // The shape a parked upgrade leaves behind on a first install that was
    // never approved: status is set, activeVersion is null.
    expect(
      configsFromInstalled([
        { grant: grant({ activeVersion: null }), manifest: manifest({ 'virta:task': TASK }) },
      ])
    ).toEqual([])
  })
})

/**
 * The registry load FAILS, on purpose: no datastore is installed, so every
 * read rejects (datastore.ts). These tests used to rely on "no Firebase here",
 * which held only while the SDK could not start under bun; installing NO
 * provider says what they mean. (Restores whatever was installed.)
 */
const failingLoad = () => {
  let previous: DataStoreProvider
  beforeAll(() => {
    previous = setDataStoreProvider(null)
  })
  afterAll(() => {
    setDataStoreProvider(previous)
  })
}

describe('the platform hot path is untouched (switch OFF)', () => {
  failingLoad()

  test('a bare name returns COLLECTIONS itself — same object, no read', async () => {
    // The whole safety argument for shipping this to a live blog. If this ever
    // returns a copy, every /doc request has started paying for a datastore
    // read and a compile, and D18's sequencing has silently been skipped.
    for (const name of ['post', 'page', 'role', 'config', 'post/comment']) {
      expect(await collectionsFor(name)).toBe(COLLECTIONS)
    }
  })

  test('a namespaced name does NOT return COLLECTIONS', async () => {
    // Guards against the short-circuit swallowing everything, which would make
    // the test above pass while installed collections silently never resolve.
    // (The registry load fails — `failingLoad` — and fails CLOSED, which is
    // itself the documented behaviour.)
    const map = await collectionsFor('virta:task')
    expect(map).not.toBe(COLLECTIONS)
    expect(map['virta:task']).toBeUndefined()
    // Platform collections survive a failed load, because they are compiled.
    expect(map.role).toBe(COLLECTIONS.role)
  })
})

describe('the switch ON: bare names come from the registry (D19)', () => {
  failingLoad()
  const withSwitch = async <T>(fn: () => Promise<T>): Promise<T> => {
    const before = process.env.PLATFORM_CONFIGS_FROM_REGISTRY
    process.env.PLATFORM_CONFIGS_FROM_REGISTRY = 'true'
    try {
      return await fn()
    } finally {
      if (before === undefined) delete process.env.PLATFORM_CONFIGS_FROM_REGISTRY
      else process.env.PLATFORM_CONFIGS_FROM_REGISTRY = before
    }
  }

  test('COLLECTIONS is no longer consulted — a failed load means NOTHING is served', async () => {
    // The owner's rule (2026-09-26): rules that do not load make their
    // collections inaccessible; there is no compiled fallback. The load fails
    // (`failingLoad`), and `role`, `post`, everything is absent.
    const map = await withSwitch(() => collectionsFor('post'))
    expect(map).not.toBe(COLLECTIONS)
    for (const name of ['post', 'page', 'role', 'config']) {
      expect(map[name]).toBeUndefined()
    }
  })

  test('a reserved path stays denied', async () => {
    const map = await withSwitch(() => collectionsFor('system:claim'))
    expect(map['system:claim']).toBeUndefined()
  })
})

describe('withPlatformHooks', () => {
  const noop = async () => undefined

  test('attaches a hook by EXACT name — never to a library that shares the name', () => {
    PLATFORM_HOOKS['zz-bench'] = { afterWrite: noop }
    try {
      const map = withPlatformHooks({
        'zz-bench': { access: {} },
        'lib:zz-bench': { access: {} },
      } as CollectionMap)
      expect(map['zz-bench'].afterWrite).toBe(noop)
      expect(map['lib:zz-bench'].afterWrite).toBeUndefined()
    } finally {
      delete PLATFORM_HOOKS['zz-bench']
    }
  })

  test('attaches to a namespaced name too: the blog\'s posts are blog:post (D28)', () => {
    PLATFORM_HOOKS['zz:posts'] = { afterWrite: noop }
    try {
      const map = withPlatformHooks({
        'zz:posts': { access: {} },
        'yy:posts': { access: {} },
        posts: { access: {} },
      } as CollectionMap)
      expect(map['zz:posts'].afterWrite).toBe(noop)
      expect(map['yy:posts'].afterWrite).toBeUndefined()
      expect(map.posts.afterWrite).toBeUndefined()
    } finally {
      delete PLATFORM_HOOKS['zz:posts']
    }
  })

  test('drops reserved keys, like the merge', () => {
    const map = withPlatformHooks({ 'system:claim': { access: {} } } as CollectionMap)
    expect('system:claim' in map).toBe(false)
  })

  test('memoised per snapshot — a request pays a lookup, not a copy', () => {
    const snapshot = { post: { access: {} } } as CollectionMap
    expect(withPlatformHooks(snapshot)).toBe(withPlatformHooks(snapshot))
  })
})

describe('InstalledConfigSource over the store port (SOVEREIGN-PLAN.md Phase 1)', () => {
  const load = (seed: Record<string, Record<string, unknown>>) => {
    const errors: string[] = []
    const source = new InstalledConfigSource({ store: new MemoryStore(seed), log: { error: (m) => errors.push(m) } })
    return { source, errors }
  }
  const g = (over: Partial<Grant>) => grant(over) as unknown as Record<string, unknown>
  const m = (name: string, cols: Record<string, unknown>) => manifest(cols, name) as unknown as Record<string, unknown>

  test('active AND pending grants contribute; a revoked tombstone does not', async () => {
    const { source, errors } = load({
      'grant/alpha': g({ name: 'alpha', status: 'active' }),
      'grant/beta': g({ name: 'beta', status: 'pending' }),
      'grant/gamma': g({ name: 'gamma', status: 'revoked' }),
      'manifest/alpha@1.0.0': m('alpha', { 'alpha:task': TASK }),
      'manifest/beta@1.0.0': m('beta', { 'beta:task': TASK }),
      'manifest/gamma@1.0.0': m('gamma', { 'gamma:task': TASK }),
    })
    expect((await source.load()).map((c) => c.name).sort()).toEqual(['alpha:task', 'beta:task'])
    expect(errors).toEqual([])
  })

  test('a grant whose manifest is missing contributes nothing, and does not break the others', async () => {
    const { source } = load({
      'grant/alpha': g({ name: 'alpha' }),
      'grant/delta': g({ name: 'delta' }),
      'manifest/alpha@1.0.0': m('alpha', { 'alpha:task': TASK }),
    })
    expect((await source.load()).map((c) => c.name)).toEqual(['alpha:task'])
  })

  test('the epoch is read from the document the install commit bumps; missing is 0', async () => {
    expect(await load({}).source.epoch()).toBe(0)
    expect(await load({ [EPOCH_DOC]: { value: 7 } }).source.epoch()).toBe(7)
  })
})
