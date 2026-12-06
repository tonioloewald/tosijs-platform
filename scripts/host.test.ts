/**
 * A host sharing an app's project deploys only what is its own (#4845): the
 * generated config names its codebase, database, bucket and site and nothing
 * of the app's, and the scripts reach its database, never `(default)`.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import {
  deployRefusal,
  functionTakeovers,
  HOST_STORAGE_TARGET,
  hostDatabaseOf,
  hostFirebaseConfig,
  hostSettingsOf,
  sharedHostEnv,
  withHostEnv,
  writeHostFirebaseConfig,
} from './sandbox-lib.js'

const ROOT = resolve(import.meta.dir, '..')
const FIREBASE_JSON = JSON.parse(readFileSync(join(ROOT, 'firebase.json'), 'utf8'))
const scratch = mkdtempSync(join(tmpdir(), 'shared-host-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const shared = {
  region: 'europe-west1',
  database: 'sync',
  bucket: 'podcast-app-sync',
  codebase: 'sync',
  site: 'none',
  shared: true,
}

describe('the config a shared host deploys with', () => {
  const config = hostFirebaseConfig(FIREBASE_JSON, shared)

  test("names only the host's codebase, database and bucket, and no Hosting", () => {
    expect(config.functions.map((f: { codebase: string }) => f.codebase)).toEqual(['sync'])
    expect(config.firestore).toEqual([
      { database: 'sync', rules: 'firestore.rules', indexes: 'firestore.indexes.json' },
    ])
    expect(config.storage).toEqual([{ target: HOST_STORAGE_TARGET, rules: 'storage.shared.rules' }])
    expect(config.hosting).toBeUndefined()
  })

  test('its storage rules trust no Auth claim and let clients reach nothing (0.6.0 review M4)', () => {
    const rules = readFileSync(join(ROOT, config.storage[0].rules), 'utf8')
    expect(rules).not.toContain('token.roles')
    expect(rules).not.toContain('request.auth')
    expect(rules).toContain('allow read, write: if false;')
  })

  test("nothing in it can reach the app's codebase, database, bucket or site", () => {
    const text = JSON.stringify(config)
    expect(text).not.toContain('(default)')
    expect(text).not.toContain('"codebase":"default"')
    expect(text).not.toContain('"hosting"')
  })

  test('a host given a second site gets Hosting on that site only', () => {
    const withSite = hostFirebaseConfig(FIREBASE_JSON, { ...shared, site: 'podcast-sync' })
    expect(withSite.hosting.site).toBe('podcast-sync')
    expect(withSite.hosting.rewrites).toEqual(FIREBASE_JSON.hosting.rewrites)
  })

  test('the functions keep their build steps and source', () => {
    const [fn] = config.functions
    expect(fn.source).toBe('functions')
    expect(fn.predeploy).toEqual(FIREBASE_JSON.functions[0].predeploy)
  })
})

describe('writeHostFirebaseConfig', () => {
  test('a host that owns its project deploys with firebase.json itself', () => {
    const root = mkdtempSync(join(scratch, 'own-'))
    writeFileSync(join(root, 'firebase.json'), JSON.stringify(FIREBASE_JSON))
    expect(writeHostFirebaseConfig('mine', 'p-1', { root, settings: { ...shared, shared: false } })).toBeNull()
    expect(existsSync(join(root, 'firebase.mine.json'))).toBe(false)
  })

  test("a shared host's config is written, and its bucket mapped to the storage target", () => {
    const root = mkdtempSync(join(scratch, 'shared-'))
    writeFileSync(join(root, 'firebase.json'), JSON.stringify(FIREBASE_JSON))
    writeFileSync(join(root, '.firebaserc'), JSON.stringify({ projects: { podcast: 'podcast-app' } }))
    const file = writeHostFirebaseConfig('podcast', 'podcast-app', { root, settings: shared })
    expect(file).toBe(join(root, 'firebase.podcast.json'))
    expect(JSON.parse(readFileSync(file as string, 'utf8')).firestore[0].database).toBe('sync')
    const rc = JSON.parse(readFileSync(join(root, '.firebaserc'), 'utf8'))
    expect(rc.projects).toEqual({ podcast: 'podcast-app' })
    expect(rc.targets['podcast-app'].storage[HOST_STORAGE_TARGET]).toEqual(['podcast-app-sync'])
  })
})

describe('what --shared records', () => {
  test('a database, a codebase and a bucket named after the host, and no Hosting', () => {
    expect(sharedHostEnv('podcast-app', 'sync')).toEqual({
      HOST_DATABASE: 'sync',
      HOST_BUCKET: 'podcast-app-sync',
      HOST_CODEBASE: 'sync',
      HOST_SITE: 'none',
    })
  })

  test('adds what is missing, is a no-op when all is there, and never re-points a live host', () => {
    const env = sharedHostEnv('podcast-app', 'sync')
    const once = withHostEnv('HOST_REGION=europe-west1\n', env)
    expect(once).toContain('HOST_REGION=europe-west1\n')
    expect(once).toContain('HOST_DATABASE=sync\n')
    expect(withHostEnv(once, env)).toBe(once)
    expect(() => withHostEnv(once, { ...env, HOST_DATABASE: 'other' })).toThrow('already has HOST_DATABASE=sync')
  })

  test('the scripts then read the shared settings back, and refuse a half-shared host', () => {
    const dir = mkdtempSync(join(scratch, 'env-'))
    writeFileSync(join(dir, '.env.podcast'), withHostEnv('', sharedHostEnv('podcast-app', 'sync')))
    expect(hostSettingsOf('podcast-app', { alias: 'podcast', dir })).toMatchObject({ database: 'sync', codebase: 'sync', shared: true })
    expect(hostDatabaseOf('podcast-app', { alias: 'podcast', dir })).toBe('sync')
    writeFileSync(join(dir, '.env.half'), 'HOST_DATABASE=sync\n')
    expect(() => hostSettingsOf('half-app', { alias: 'half', dir })).toThrow('missing')
  })
})

test('no script reaches the (default) database by name, except the two that must', () => {
  // The provisioner creates the default database for a host that owns its
  // project; the emulator seeder only ever runs against demo projects.
  const allowed = new Set(['scripts/provision-sandbox.js', 'scripts/seed-emulators.js'])
  const files = execFileSync('git', ['ls-files', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.test.ts') && !allowed.has(f))
  const hits = files.filter((f) => readFileSync(join(ROOT, f), 'utf8').includes('/databases/(default)'))
  expect(hits).toEqual([])
})

test('every script passes the alias it resolved to the host helpers (0.6.0 review M2)', () => {
  // A helper that re-derived the host picked a different one from the action,
  // and crashed on a project holding two hosts.
  const files = execFileSync('git', ['ls-files', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.test.ts'))
  const hits: string[] = []
  for (const file of files) {
    readFileSync(join(ROOT, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/^\s*(\*|\/\/)/.test(line) || /^export /.test(line.trim()) || line.includes('new Error(')) return
        const oneArg = /\b(hostDatabaseOf|functionsBaseOf|hostRegion|hostSettingsOf|hostEnv|readHostPurpose|assertProbeAllowed)\(\s*[\w.]+\s*\)/
        const unsigned = /\bgrantSelfSigning\((?![^)]*region)/
        if (oneArg.test(line) || unsigned.test(line)) hits.push(`${file}:${i + 1}: ${line.trim()}`)
      })
  }
  expect(hits).toEqual([])
})

test("no script reaches the project's default bucket, or runs a Firestore CLI command on (default), by accident (0.6.0 review M3)", () => {
  // Each file allowed a default-bucket name, and why.
  const DEFAULT_BUCKET_OK: Record<string, string> = {
    'scripts/sandbox-lib.js': 'the helpers that resolve a host\'s bucket, and the refusal of the default one as a shared host\'s',
    'scripts/provision-sandbox.js': 'creates the default bucket for a host that owns its project, and its client config',
    'scripts/seed-emulators.js': 'emulator demo projects only',
    'scripts/verify-blob.js': 'a probe of an own-project sandbox host (it refuses consumer hosts)',
  }
  const files = execFileSync('git', ['ls-files', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.test.ts'))
  const hits: string[] = []
  for (const file of files) {
    readFileSync(join(ROOT, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/^\s*(\*|\/\/)/.test(line)) return
        const at = `${file}:${i + 1}: ${line.trim()}`
        if (/firestore:(delete|indexes|databases|export|import)/.test(line) && !line.includes('--database')) hits.push(at)
        if (/defaultBucket\(|\.appspot\.com|\.firebasestorage\.app/.test(line) && !(file in DEFAULT_BUCKET_OK)) hits.push(at)
        if (/ensureSignedUrlCors\(/.test(line) && !/bucket/.test(line) && !/^export /.test(line.trim())) hits.push(at)
      })
  }
  expect(hits).toEqual([])
})

describe("a deploy never takes over another codebase's function (0.6.0 review B1)", () => {
  const PLATFORM = ['doc', 'docs', 'user', 'hello', 'claim', 'install', 'token', 'authorize', 'blob']
  const existing = [
    { id: 'doc', codebase: 'default' }, // the app's, or another host's
    { id: 'docs', codebase: 'sync' }, // this host's own, from an earlier deploy
    { id: 'feed', codebase: 'longtime-listener' }, // the app's, a name we never deploy
  ]

  test('names each same-named function another codebase owns', () => {
    expect(functionTakeovers(existing, PLATFORM, 'sync')).toEqual(['doc (owned by codebase default)'])
  })

  test("its own functions, and other names, are not takeovers", () => {
    expect(functionTakeovers([{ id: 'docs', codebase: 'sync' }, { id: 'feed', codebase: 'x' }], PLATFORM, 'sync')).toEqual([])
  })

  test('the default codebase is held to the same rule, and ids match regardless of case', () => {
    expect(functionTakeovers([{ id: 'Doc', codebase: 'sync' }], PLATFORM, 'default')).toEqual(['Doc (owned by codebase sync)'])
  })
})

describe('whether deploy.js may deploy to a host (0.6.0 review M1)', () => {
  const base = { projectId: 'p', productionId: 'prod', alias: 'sync', database: '(default)' }

  test("an unmarked database is refused, even under --i-own-this-host: it is what a shared host's missing .env looks like", () => {
    expect(deployRefusal({ ...base, marker: null, iOwnThisHost: false })).toContain('carries no host marker')
    expect(deployRefusal({ ...base, marker: null, iOwnThisHost: true })).toContain('carries no host marker')
  })

  test("another host's marker is refused, even under --i-own-this-host", () => {
    expect(deployRefusal({ ...base, marker: { purpose: 'platform-sandbox', alias: 'sandbox' }, iOwnThisHost: true })).toContain('belongs to host "sandbox"')
  })

  test('a consumer host needs --i-own-this-host; a platform sandbox and production need nothing', () => {
    expect(deployRefusal({ ...base, marker: { purpose: 'consumer', alias: 'sync' }, iOwnThisHost: false })).toContain('consumer')
    expect(deployRefusal({ ...base, marker: { purpose: 'consumer', alias: 'sync' }, iOwnThisHost: true })).toBeNull()
    expect(deployRefusal({ ...base, marker: { purpose: 'platform-sandbox', alias: 'sync' }, iOwnThisHost: false })).toBeNull()
    expect(deployRefusal({ ...base, projectId: 'prod', marker: null, iOwnThisHost: false })).toBeNull()
  })
})
