/**
 * A host that shares an app's Firebase project owns only its own database,
 * bucket, codebase and site (#4845), and every adapter reaches the database and
 * the bucket through the one accessor that knows which.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { hostSettings } from '../shared/host'
import { hostBucket, hostFirestore } from './adapters/firebase/app'
import { identity, setIdentityProvider, type IdentityProvider } from './identity'
import { getUserRoles, rolesClaimSync, type AuthenticatedRequest } from './utilities'
import { setDataStoreProvider, type DataStoreProvider } from './datastore'

const SHARED = { HOST_DATABASE: 'podcast-sync', HOST_BUCKET: 'podcast-app-sync', HOST_CODEBASE: 'sync', HOST_SITE: 'none' }

describe('hostSettings', () => {
  test('a host on its own project names nothing and owns the defaults', () => {
    expect(hostSettings({})).toEqual({
      region: 'us-central1',
      database: '(default)',
      bucket: null,
      codebase: 'default',
      site: null,
      shared: false,
    })
  })

  test('a shared host names its own of each', () => {
    expect(hostSettings({ ...SHARED, HOST_REGION: 'europe-west1' })).toEqual({
      region: 'europe-west1',
      database: 'podcast-sync',
      bucket: 'podcast-app-sync',
      codebase: 'sync',
      site: 'none',
      shared: true,
    })
    expect(hostSettings({ ...SHARED, HOST_SITE: 'podcast-sync-site' }).site).toBe('podcast-sync-site')
  })

  test('HOST_SITE=none alone is a host that owns its project but not its Hosting, not a shared one (D31, #4905)', () => {
    expect(hostSettings({ HOST_SITE: 'none' })).toEqual({
      region: 'us-central1',
      database: '(default)',
      bucket: null,
      codebase: 'default',
      site: 'none',
      shared: false,
    })
    // Only `none`: a second site, or any other key alone, is still half-shared.
    expect(() => hostSettings({ HOST_SITE: 'app-site' })).toThrow('are missing')
    expect(() => hostSettings({ HOST_CODEBASE: 'sync' })).toThrow('are missing')
  })

  test('half-shared is refused, naming what is missing', () => {
    for (const key of Object.keys(SHARED)) {
      const env: Record<string, string> = { ...SHARED }
      delete env[key]
      expect(() => hostSettings(env)).toThrow(`${key} is missing`)
    }
    expect(() => hostSettings({ HOST_DATABASE: 'podcast-sync' })).toThrow('are missing')
  })

  test("the app's own codebase or database can't be named as the host's", () => {
    expect(() => hostSettings({ ...SHARED, HOST_CODEBASE: 'default' })).toThrow("delete the app's functions")
    expect(() => hostSettings({ ...SHARED, HOST_DATABASE: '(default)' })).toThrow('not a database id')
  })

  test('malformed names are refused', () => {
    expect(() => hostSettings({ ...SHARED, HOST_DATABASE: 'Sync' })).toThrow('not a database id')
    expect(() => hostSettings({ ...SHARED, HOST_DATABASE: 'ab' })).toThrow('not a database id')
    expect(() => hostSettings({ ...SHARED, HOST_BUCKET: 'Bad Bucket' })).toThrow('not a bucket name')
    expect(() => hostSettings({ ...SHARED, HOST_CODEBASE: 'Sync!' })).toThrow('not a codebase name')
    expect(() => hostSettings({ ...SHARED, HOST_SITE: 'No Site' })).toThrow('neither')
  })
})

describe('the adapters reach the host database and bucket', () => {
  afterEach(() => {
    for (const key of Object.keys(SHARED)) delete process.env[key]
  })

  test("a shared host's named database and bucket", () => {
    Object.assign(process.env, SHARED)
    expect((hostFirestore() as unknown as { databaseId: string }).databaseId).toBe('podcast-sync')
    expect(hostBucket().name).toBe('podcast-app-sync')
  })

  test('otherwise the default database, as before', () => {
    expect((hostFirestore() as unknown as { databaseId: string }).databaseId).toBe('(default)')
  })

  test('nothing but app.ts opens Firestore or Storage directly (that would be the default, the app\'s on a shared project)', () => {
    const root = resolve(import.meta.dir, '..')
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'shared'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.isolated.ts'))
      .filter((f) => f !== 'src/adapters/firebase/app.ts')
    const hits: string[] = []
    for (const file of files) {
      readFileSync(join(root, file), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const code = line.trim()
          if (code.startsWith('//') || code.startsWith('*')) return
          if (/\.(firestore|storage)\(\)|getFirestore\(|getStorage\(/.test(code)) hits.push(`${file}:${i + 1}: ${code}`)
        })
    }
    expect(hits).toEqual([])
  })
})

describe("what the firebase CLI finds in the source at deploy (#4855)", () => {
  // The CLI loads index.ts with the host's functions/.env.<alias> in the
  // environment, then reads each export's endpoint and every declared param;
  // a declared secret must exist in the project, whatever `--only` filters.
  // This does the same in a child process, so each run gets fresh modules.
  const root = resolve(import.meta.dir, '..')
  const sandboxLib = readFileSync(join(root, '..', 'scripts', 'sandbox-lib.js'), 'utf8')
  const listed = (name: string) =>
    [...(sandboxLib.match(new RegExp(`${name} = \\[([\\s\\S]*?)\\]`))?.[1] ?? '').matchAll(/'([\w-]+)'/g)].map((m) => m[1])
  const discover = (hostEnv: Record<string, string>) => {
    const env: Record<string, string | undefined> = { ...process.env, ...hostEnv }
    for (const key of Object.keys(env)) if (key.startsWith('HOST_') && !(key in hostEnv)) delete env[key]
    const script = `
      const index = await import('./src/index.ts')
      const { declaredParams } = await import('firebase-functions/params')
      const functions = {}
      for (const [name, value] of Object.entries(index)) {
        if (typeof value === 'function' && value.__endpoint) {
          functions[name] = (value.__endpoint.secretEnvironmentVariables ?? []).map((s) => s.key)
        }
      }
      console.log(JSON.stringify({ functions, params: declaredParams.map((p) => p.name) }))
      process.exit(0)
    `
    const out = execFileSync(process.execPath, ['--eval', script], { cwd: root, env, encoding: 'utf8', timeout: 60_000 })
    return JSON.parse(out.trim().split('\n').pop() ?? '{}') as { functions: Record<string, string[]>; params: string[] }
  }

  test("a shared host: only the platform's functions, and no secret to demand of the app's project", () => {
    const found = discover(SHARED)
    expect(Object.keys(found.functions).sort()).toEqual(listed('PLATFORM_FUNCTIONS').sort())
    expect(Object.values(found.functions).flat()).toEqual([])
    expect(found.params).toEqual([])
  }, 60_000)

  test("a host whose Hosting is an app's (HOST_SITE=none alone): only the platform's functions, and no secrets (#4905)", () => {
    const found = discover({ HOST_SITE: 'none' })
    expect(Object.keys(found.functions).sort()).toEqual(listed('PLATFORM_FUNCTIONS').sort())
    expect(found.params).toEqual([])
  }, 60_000)

  test("a host on its own project: every function, and exactly the secrets the provisioner makes placeholders for", () => {
    const found = discover({})
    expect(Object.keys(found.functions).sort()).toEqual([...listed('PLATFORM_FUNCTIONS'), ...listed('SITE_FUNCTIONS')].sort())
    expect([...found.params].sort()).toEqual(listed('PLACEHOLDER_SECRETS').sort())
    expect(found.functions.gen.sort()).toEqual(listed('PLACEHOLDER_SECRETS').sort())
  }, 60_000)
})

describe("a shared host never touches the project's Auth claims (0.6.0 review M4)", () => {
  afterEach(() => {
    for (const key of Object.keys(SHARED)) delete process.env[key]
  })

  test('no roles-to-claims sync on a shared host; the sync otherwise, as before', async () => {
    const saved = identity()
    const writes: string[] = []
    const stub = { ...saved, customClaims: async () => ({}), setCustomClaims: async (uid: string) => void writes.push(uid) } as IdentityProvider
    setIdentityProvider(stub)
    try {
      expect(rolesClaimSync(SHARED)).toBeNull()
      const sync = rolesClaimSync({})
      expect(sync).not.toBeNull()
      await sync?.('ada', ['admin'])
      expect(writes).toEqual(['ada'])
    } finally {
      setIdentityProvider(saved)
    }
  })

  test('getUserRoles itself never writes a claim on a shared host (the call site, 0.6.0 re-review MD)', async () => {
    // The real resolver, with a stub identity and a stub store: a signed-in
    // `ada` holding `admin`. Unshared, her roles reach the claim; shared, never.
    const savedIdentity = identity()
    const writes: string[] = []
    setIdentityProvider({
      ...savedIdentity,
      verifyIdToken: async () => ({ uid: 'ada', email: 'ada@example.test', email_verified: true, firebase: { sign_in_provider: 'google.com' } }) as never,
      customClaims: async () => ({}),
      setCustomClaims: async (uid: string) => void writes.push(uid),
    } as IdentityProvider)
    const role = { _id: 'r-ada', _path: 'role/r-ada', persons: ['p-ada'], roles: ['admin'] }
    const store = {
      // Nothing stored but ada's sign-in (its person) and the role naming it.
      get: async (path: string) =>
        path === 'system:sign-in/ada' ? { path, exists: true, data: { person: 'p-ada', authorised: 'x' } } : { path, exists: false, data: {} },
      set: async () => undefined,
      delete: async () => undefined,
      query: async (collection: string) => (collection === 'role' ? [{ path: role._path, exists: true, data: role }] : []),
      transaction: async () => undefined,
      async* scan() {
        // the role lookup never scans
      },
    }
    const previous = setDataStoreProvider({ store, storeFor: () => store, computedBackend: () => ({}) } as unknown as DataStoreProvider)
    const ask = () => getUserRoles({ headers: { authorization: 'Bearer test' } } as unknown as AuthenticatedRequest)
    try {
      Object.assign(process.env, SHARED)
      expect((await ask()).roles).toContain('admin')
      expect(writes).toEqual([])
      for (const key of Object.keys(SHARED)) delete process.env[key]
      await ask()
      expect(writes).toEqual(['ada'])
    } finally {
      setIdentityProvider(savedIdentity)
      setDataStoreProvider(previous)
    }
  })

  test('the doors to project-wide Auth: who may call it, and why', () => {
    // Auth is one user pool per project, shared by the app and every host in it.
    // DOORS lists each file allowed through each door, with the reason.
    const DOORS: Array<[RegExp, Record<string, string>]> = [
      [/\.auth\(\)/, { 'src/adapters/firebase/identity.ts': 'the identity port: verifying tokens and reading claims' }],
      [/getAuth\(|firebase-admin\/auth/, {
        'src/claim-page.ts': "the browser's own sign-in on the claim page (the client SDK, the user's session)",
        'src/install/proposal-page.ts': "the browser's own sign-in on the install consent page",
        'src/auth/consent-page.ts': "the browser's own sign-in on the agent consent page",
      }],
      [/createCustomToken\(|createUser\(|updateUser\(|revokeRefreshTokens\(|getUserByEmail\(/, {
        'src/adapters/firebase/identity.ts': 'email sign-in (#4840): finding or making the account and minting its token',
      }],
      [/setCustomClaims\(|setCustomUserClaims\(/, {
        'src/adapters/firebase/identity.ts': 'the port itself',
        'src/utilities.ts': 'the roles claim sync, which rolesClaimSync turns off on a shared host',
        'src/identity.ts': 'the port interface',
      }],
    ]
    const root = resolve(import.meta.dir, '..')
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'shared'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.isolated.ts'))
    const hits: string[] = []
    for (const file of files) {
      const text = readFileSync(join(root, file), 'utf8')
      for (const [door, allowed] of DOORS) if (door.test(text) && !(file in allowed)) hits.push(`${file} uses ${door}`)
    }
    expect(hits).toEqual([])
  })
})
