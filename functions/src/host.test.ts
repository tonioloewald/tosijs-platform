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
import { rolesClaimSync } from './utilities'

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
    const files = execFileSync('git', ['ls-files', 'src', 'shared'], { cwd: root, encoding: 'utf8' })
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

  test('the doors to project-wide Auth: who may call it, and why', () => {
    // Auth is one user pool per project, shared by the app and every host in it.
    // DOORS lists each file allowed through each door, with the reason.
    const DOORS: Array<[RegExp, Record<string, string>]> = [
      [/\.auth\(\)/, { 'src/adapters/firebase/identity.ts': 'the identity port: verifying tokens and reading claims' }],
      [/setCustomClaims\(|setCustomUserClaims\(/, {
        'src/adapters/firebase/identity.ts': 'the port itself',
        'src/utilities.ts': 'the roles claim sync, which rolesClaimSync turns off on a shared host',
        'src/identity.ts': 'the port interface',
      }],
    ]
    const root = resolve(import.meta.dir, '..')
    const files = execFileSync('git', ['ls-files', 'src', 'shared'], { cwd: root, encoding: 'utf8' })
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
