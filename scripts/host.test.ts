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
  databaseFlag,
  deployRefusal,
  functionTakeovers,
  hostEnv,
  hostRefusal,
  listFunctions,
  ownProjectEvidence,
  ownProjectRefusal,
  conversionFrom,
  preDeployRefusals,
  resetCommand,
  HOST_STORAGE_TARGET,
  hostDatabaseOf,
  hostFirebaseConfig,
  hostSettingsOf,
  sharedHostEnv,
  withHostEnv,
  writeHostFirebaseConfig,
  answeredByUs,
  ensureRequestLogExclusion,
  requestLogExclusionFilter,
  PLATFORM_FUNCTIONS,
  UNLOGGED_FUNCTIONS,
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

test('a person is sent to the site, or to the functions on a host whose Hosting is an app\'s (#4848)', async () => {
  const { personBaseOf, signInDomainNote } = await import('./sandbox-lib.js')
  const dir = mkdtempSync(join(scratch, 'env-person-'))
  writeFileSync(join(dir, '.env.appsite'), 'HOST_REGION=europe-west1\nHOST_SITE=none\n')
  writeFileSync(join(dir, '.env.own'), 'HOST_REGION=europe-west1\n')
  const functions = personBaseOf('app-proj', { alias: 'appsite', dir })
  expect(functions).toBe('https://europe-west1-app-proj.cloudfunctions.net')
  expect(signInDomainNote(functions)).toContain('europe-west1-app-proj.cloudfunctions.net in the project')
  expect(personBaseOf('own-proj', { alias: 'own', dir })).toBe('https://own-proj.web.app')
  expect(signInDomainNote('https://own-proj.web.app')).toBe('')
})

test('claim.js and install-manifest.js send people through personBaseOf, never siteBase directly', () => {
  for (const f of ['claim.js', 'install-manifest.js']) {
    const src = readFileSync(join(ROOT, 'scripts', f), 'utf8')
    expect(src).toContain('lib.personBaseOf(')
    expect(src).not.toContain('lib.siteBase(')
  }
})

test('no script reaches the (default) database by name, except the two that must', () => {
  // The provisioner creates the default database for a host that owns its
  // project; the emulator seeder only ever runs against demo projects.
  // sandbox-lib: ownProjectEvidence reads (default) to tell whether an own-project host may take it.
  const allowed = new Set(['scripts/provision-sandbox.js', 'scripts/seed-emulators.js', 'scripts/sandbox-lib.js'])
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.test.ts') && !allowed.has(f))
  const hits = files.filter((f) => readFileSync(join(ROOT, f), 'utf8').includes('/databases/(default)'))
  expect(hits).toEqual([])
})

test('every script passes the alias it resolved to the host helpers (0.6.0 review M2)', () => {
  // A helper that re-derived the host picked a different one from the action,
  // and crashed on a project holding two hosts.
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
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
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.test.ts'))
  const hits: string[] = []
  for (const file of files) {
    readFileSync(join(ROOT, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (/^\s*(\*|\/\/)/.test(line)) return
        const at = `${file}:${i + 1}: ${line.trim()}`
        if (/firestore:(delete|indexes|databases|export|import)/.test(line) && !/--database|databaseFlag\(/.test(line)) hits.push(at)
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
    { id: 'feed', codebase: 'consumer-app' }, // the app's, a name we never deploy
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

describe('the reset command runs in a shell (0.6.0 re-review MA)', () => {
  test.each(['(default)', 'sctest'])('--database %s passes sh -n', (database) => {
    const command = resetCommand({ database, alias: 'sandbox' })
    expect(command).toContain(`--database '${database}'`)
    // sh -n parses without running: an unquoted (default) is a syntax error.
    execFileSync('sh', ['-n', '-c', command])
  })

  test('a database id that is not one is refused before it reaches a shell', () => {
    expect(() => databaseFlag("x'; rm -rf ~")).toThrow('not a database id')
  })
})

describe('the one host rule (0.6.0 re-review MB)', () => {
  const base = { projectId: 'p', productionId: 'prod', alias: 'sync', database: '(default)' }
  const mine = { purpose: 'consumer', alias: 'sync' }

  test("a missing .env resolves to (default), which carries another host's marker: a reset is refused, whatever the flags", () => {
    expect(hostRefusal({ ...base, marker: { purpose: 'platform-sandbox', alias: 'sandbox' }, need: 'platform-sandbox', iOwnThisHost: true })).toContain('belongs to host "sandbox"')
  })

  test('no marker, a marker naming no alias, or another alias: refused even with --i-own-this-host', () => {
    expect(hostRefusal({ ...base, marker: null, iOwnThisHost: true })).toContain('no host marker')
    expect(hostRefusal({ ...base, marker: { purpose: 'consumer', alias: null }, iOwnThisHost: true })).toContain('names no alias')
    expect(hostRefusal({ ...base, marker: { purpose: 'consumer', alias: 'other' }, iOwnThisHost: true })).toContain('belongs to host "other"')
  })

  test('the flag overrides a consumer marker for ordinary work, never for a wipe', () => {
    expect(hostRefusal({ ...base, marker: mine, iOwnThisHost: true })).toBeNull()
    expect(hostRefusal({ ...base, marker: mine, iOwnThisHost: false })).toContain('consumer')
    expect(hostRefusal({ ...base, marker: mine, iOwnThisHost: true, need: 'platform-sandbox' })).toContain('not platform-sandbox')
  })

  test('production: exempt from the marker rule, never wiped', () => {
    expect(hostRefusal({ ...base, projectId: 'prod', marker: null })).toBeNull()
    expect(hostRefusal({ ...base, projectId: 'prod', marker: null, need: 'platform-sandbox' })).toContain('production')
  })

  // Scripts that write to a host, and those allowed not to call the guard, with why.
  const NO_GUARD: Record<string, string> = {
    'scripts/sandbox-lib.js': 'the library that holds the guard',
    'scripts/provision-sandbox.js': 'makes the host: ownProjectRefusal and preDeployRefusals instead (pinned below)',
    'scripts/seed-emulators.js': 'emulator demo projects only',
    'scripts/audit-host.js': 'reads only (accounts:query is a POST that reads)',
    'scripts/backup-firestore.js': 'reads the host; writes only local files',
    'scripts/backup-storage.js': 'reads the host; writes only local files',
    'scripts/cli-login.js': "talks to the host's own API as a signed-in user; the host's RBAC decides",
    'scripts/restore-firestore.js': "writes through the host's own API as a signed-in user; the host's RBAC decides",
    'scripts/compare-render.js': 'reads only',
    'scripts/deploy-rooms-host.ts': 'the rooms host, not a Firebase project',
    'scripts/kill-ports.js': 'local processes only',
    'scripts/module-graph.js': 'reads a deployed site',
    'scripts/verify-rooms.ts': 'the rooms host, not a Firebase project',
    'scripts/firestore-rest.js': 'a client for scripts that call the guard themselves: calling its commit( is a write here',
    'scripts/persons-lib.js': 'plans writes (its .delete is a field and .set a Map); reads through the client it is given',
  }
  const WRITES = /resetCommand\(|firestore:delete|'(PATCH|POST|DELETE)'|method: '(PATCH|POST|DELETE)'|\.(set|update|delete|create|commit)\(|setCustomUserClaims|:commit|:batchWrite|deploy -P|fsq\(/
  const GUARD = /assertHost\(|assertProbeAllowed\(|preDeployRefusals\(/
  const scripts = () =>
    execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.test.ts'))

  test('every script that writes to a host calls the guard, or is listed with a reason', () => {
    const unguarded = scripts().filter((f) => {
      const src = readFileSync(join(ROOT, f), 'utf8')
      return WRITES.test(src) && !GUARD.test(src) && !(f in NO_GUARD)
    })
    expect(unguarded).toEqual([])
  })

  test('no script lets --i-own-this-host skip the marker read; the flag only reaches the guard', () => {
    const hits: string[] = []
    for (const f of scripts()) {
      readFileSync(join(ROOT, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (/^\s*(\*|\/\/)/.test(line)) return
          if (/if\s*\(\s*!?\s*(has\(\s*'i-own-this-host'\s*\)|[\w.]+\.includes\(\s*'--i-own-this-host'\s*\))/.test(line)) hits.push(`${f}:${i + 1}: ${line.trim()}`)
        })
    }
    expect(hits).toEqual([])
  })
})

describe('an own-project provisioning needs a project that is ours or empty (0.6.0 re-review MC)', () => {
  const empty = { marker: { found: false }, data: { found: false }, functions: { found: false }, hosting: { found: false }, bucket: { found: false } }

  test('ours, or provably empty: proceed', () => {
    expect(ownProjectRefusal({ ...empty, marker: { found: true, alias: 'sandbox' } }, 'sandbox')).toBeNull()
    expect(ownProjectRefusal(empty, 'fresh')).toBeNull()
  })

  test("this host converting from shared mode: its marker in its old database, data there alone, (default) and the default bucket empty (#4905)", () => {
    const converting = {
      ...empty,
      data: { found: true, where: 'cloud: grant, role', databases: ['cloud'] },
      functions: { found: true, where: 'europe-west1/functions/doc' },
      hosting: { found: true },
      sharedMarkers: { markers: [{ database: 'cloud', alias: 'longtime' }] },
    }
    expect(ownProjectRefusal(converting, 'longtime')).toBeNull()
    expect(conversionFrom(converting, 'longtime')).toBe('cloud')
    // Another alias's marker is not ours to convert.
    expect(ownProjectRefusal(converting, 'other')).toContain('not empty')
    // Data anywhere else, (default) included, or objects already in the default bucket: refused.
    expect(ownProjectRefusal({ ...converting, data: { found: true, where: '', databases: ['cloud', '(default)'] } }, 'longtime')).toContain('other databases hold data: (default)')
    expect(ownProjectRefusal({ ...converting, bucket: { found: true, where: 'b' } }, 'longtime')).toContain('default bucket already holds')
    expect(ownProjectRefusal({ ...converting, data: { unknown: '500' }, sharedMarkers: { markers: [{ database: 'cloud', alias: 'longtime' }] } }, 'longtime')).toContain('could not check')
  })

  test("another host's marker, or anything already there, or anything unknown: refused", () => {
    expect(ownProjectRefusal({ ...empty, marker: { found: true, alias: 'sandbox' } }, 'other')).toContain('host "sandbox"')
    expect(ownProjectRefusal({ ...empty, functions: { found: true, where: 'europe-west1/functions/feed' } }, 'x')).toContain('feed')
    expect(ownProjectRefusal({ ...empty, hosting: { found: true } }, 'x')).toContain('Hosting release')
    expect(ownProjectRefusal({ ...empty, bucket: { unknown: '500' } }, 'x')).toContain('could not check')
    expect(ownProjectRefusal({ ...empty, marker: { unknown: '403' } }, 'x')).toContain('cannot tell')
  })

  test('the evidence: an API never enabled is an absence; any other failure is unknown', async () => {
    const disabled = { ok: false, status: 403, json: { error: { details: [{ reason: 'SERVICE_DISABLED' }] } } }
    const apiFn = async (_m: string, url: string) =>
      url.includes('cloudfunctions') ? { ok: false, status: 500, json: {} } : disabled
    const e = await ownProjectEvidence('p', { apiFn })
    expect(e.marker.found).toBe(false)
    expect(e.data.found).toBe(false)
    expect(e.functions.unknown).toContain('500')
    expect(ownProjectRefusal(e, 'x')).toContain('could not check functions')
  })
})

describe('the deploy checks, as both scripts call them (0.6.0 re-review MD)', () => {
  test('listFunctions: a function with no codebase label is default\'s, and every page is read', async () => {
    const pages: Record<string, unknown> = {
      '': { functions: [{ name: 'projects/p/locations/r/functions/doc' }], nextPageToken: 't2' },
      t2: { functions: [{ name: 'projects/p/locations/r/functions/feed', labels: { 'firebase-functions-codebase': 'app' } }] },
    }
    const apiFn = async (_m: string, url: string) => ({ ok: true, status: 200, json: pages[new URL(url).searchParams.get('pageToken') ?? ''] })
    expect(await listFunctions('p', 'r', { apiFn })).toEqual([
      { id: 'doc', codebase: 'default' },
      { id: 'feed', codebase: 'app' },
    ])
  })

  test('listFunctions waits, when asked, for an API that was just enabled, and only for that (#4855)', async () => {
    const disabled = { ok: false, status: 403, json: { error: { message: 'Cloud Functions API has not been used in project p before or it is disabled.' } } }
    const answers = [disabled, disabled, { ok: true, status: 200, json: { functions: [] } }]
    const slept: number[] = []
    const sleep = async (ms: number) => void slept.push(ms)
    let calls = 0
    const apiFn = async () => answers[Math.min(calls++, answers.length - 1)]
    expect(await listFunctions('p', 'r', { apiFn, sleep, waitSeconds: 180 })).toEqual([])
    expect(slept).toEqual([15_000, 15_000])
    // Without waitSeconds (the check made before [2] enables anything), at once.
    calls = 0
    await expect(listFunctions('p', 'r', { apiFn, sleep })).rejects.toThrow('403')
    // Another 403 is not waited on.
    const denied = async () => ({ ok: false, status: 403, json: { error: { message: 'Permission denied on resource project p.' } } })
    slept.length = 0
    await expect(listFunctions('p', 'r', { apiFn: denied, sleep, waitSeconds: 180 })).rejects.toThrow('403')
    expect(slept).toEqual([])
    // And the wait ends.
    slept.length = 0
    await expect(listFunctions('p', 'r', { apiFn: async () => disabled, sleep, waitSeconds: 60 })).rejects.toThrow('403')
    expect(slept).toHaveLength(4)
  })

  test('preDeployRefusals: the host rule and the takeover check together', () => {
    const args = { projectId: 'p', productionId: 'prod', alias: 'sync', iOwnThisHost: true, database: 'sync', ids: ['doc'], codebase: 'sync', region: 'r' }
    expect(preDeployRefusals({ ...args, marker: { purpose: 'consumer', alias: 'sync' }, listing: [] })).toEqual([])
    expect(preDeployRefusals({ ...args, marker: null, listing: [{ id: 'doc', codebase: 'default' }] })).toHaveLength(2)
  })

  test('deploy.js and the provisioner call them before any firebase deploy', () => {
    for (const [file, guards] of [
      ['scripts/deploy.js', ['preDeployRefusals(', 'ensureRequestLogExclusion(']],
      ['scripts/provision-sandbox.js', ['ownProjectRefusal(', 'preDeployRefusals(', 'ensureRequestLogExclusion(']],
    ] as const) {
      const src = readFileSync(join(ROOT, file), 'utf8')
      const firstDeploy = src.indexOf('deploy -P')
      expect(firstDeploy).toBeGreaterThan(-1)
      for (const guard of guards) {
        expect([file, guard, src.indexOf(guard) > -1 && src.indexOf(guard) < firstDeploy]).toEqual([file, guard, true])
      }
    }
  })

  test('the request-log exclusion: made when missing, kept when present, refused when it cannot be (#4841)', async () => {
    const filter = requestLogExclusionFilter('outbound')
    const sinkWith = (exclusions: unknown[]) => ({ name: 'projects/p/sinks/_Default', filter: 'NOT LOG_ID("x")', exclusions })
    const stub = (initial: unknown[], { failPut = false, ignorePut = false } = {}) => {
      let exclusions = initial
      const calls: Array<{ method: string; url: string; body?: { exclusions?: unknown[] } }> = []
      const apiFn = async (method: string, url: string, body?: { exclusions?: unknown[] }) => {
        calls.push({ method, url, body })
        if (method === 'PUT') {
          if (failPut) return { ok: false, status: 403, json: { error: { message: 'denied' } } }
          if (!ignorePut) exclusions = body?.exclusions ?? []
          return { ok: true, status: 200, json: {} }
        }
        return { ok: true, status: 200, json: sinkWith(exclusions) }
      }
      return { apiFn, calls }
    }
    const theirs = { name: 'theirs', filter: 'severity<WARNING' }

    const present = stub([theirs, { name: 'any-name', filter: `  ${filter.replace(/ AND /g, '\n AND ')} ` }])
    expect(await ensureRequestLogExclusion('p', ['outbound'], { apiFn: present.apiFn })).toEqual({ present: ['outbound'], added: [] })
    expect(present.calls.map((c) => c.method)).toEqual(['GET'])

    const missing = stub([theirs, { name: 'old', filter, disabled: true }])
    expect(await ensureRequestLogExclusion('p', ['outbound'], { apiFn: missing.apiFn })).toEqual({ present: [], added: ['outbound'] })
    const put = missing.calls.find((c) => c.method === 'PUT')
    expect(put?.url).toContain('/sinks/_Default?updateMask=exclusions')
    // The project's own exclusions stay; ours is added.
    expect(put?.body?.exclusions).toEqual([theirs, { name: 'old', filter, disabled: true }, expect.objectContaining({ name: 'no-request-log-outbound', filter })])

    const dry = stub([])
    expect(await ensureRequestLogExclusion('p', ['outbound'], { apiFn: dry.apiFn, dryRun: true })).toEqual({ present: [], added: ['outbound'] })
    expect(dry.calls.map((c) => c.method)).toEqual(['GET'])

    await expect(ensureRequestLogExclusion('p', ['outbound'], { apiFn: stub([], { failPut: true }).apiFn })).rejects.toThrow('cannot add')
    await expect(ensureRequestLogExclusion('p', ['outbound'], { apiFn: stub([], { ignorePut: true }).apiFn })).rejects.toThrow('after writing it')
    await expect(ensureRequestLogExclusion('p', ['outbound'], { apiFn: async () => ({ ok: false, status: 403, json: {} }) })).rejects.toThrow('cannot read')
  })

  test('the deploy check knows outbound by Allow: GET, every other function by its CORS header', () => {
    const h = (o: Record<string, string>) => new Headers(o)
    expect(answeredByUs('outbound', h({ allow: 'GET' }))).toBe(true)
    expect(answeredByUs('outbound', h({ 'access-control-allow-origin': '*' }))).toBe(false)
    expect(answeredByUs('doc', h({ 'access-control-allow-origin': '*' }))).toBe(true)
    expect(answeredByUs('doc', h({ allow: 'GET' }))).toBe(false)
    expect(UNLOGGED_FUNCTIONS.every((f) => PLATFORM_FUNCTIONS.includes(f))).toBe(true)
  })

  test('and act on what they say: a refusal ends the run', () => {
    // Calling the check and ignoring its answer was a mutation no test saw.
    expect(readFileSync(join(ROOT, 'scripts/deploy.js'), 'utf8')).toMatch(
      /const refusals = lib\.preDeployRefusals\(\{[\s\S]*?\}\)\s*\n\s*if \(refusals\.length\) \{\s*\n[^\n]*\n\s*process\.exit\(1\)/
    )
    expect(readFileSync(join(ROOT, 'scripts/deploy.js'), 'utf8')).toMatch(
      /try \{\s*\n\s*const \{ present, added \} = await lib\.ensureRequestLogExclusion\([\s\S]*?\} catch \(e\) \{\s*\n[^\n]*\n\s*process\.exit\(1\)/
    )
    const provision = readFileSync(join(ROOT, 'scripts/provision-sandbox.js'), 'utf8')
    expect(provision).toMatch(/const refusals = preDeployRefusals\(\{[\s\S]*?\}\)\s*\n\s*if \(refusals\.length\) throw new Error/)
    expect(provision).toMatch(/const evidence = await ownProjectEvidence\(projectId\)\s*\n\s*const refusal = ownProjectRefusal\(evidence, ALIAS\)\s*\n\s*if \(refusal\) throw new Error/)
  })

  test('hostEnv reads export lines and inline comments as the CLI does', () => {
    const dir = mkdtempSync(join(scratch, 'env-export-'))
    writeFileSync(
      join(dir, '.env.exp'),
      'export HOST_DATABASE=sync # its own\nexport HOST_BUCKET=app-sync\n  export HOST_CODEBASE = sync\nHOST_SITE="none"\n'
    )
    expect(hostEnv('exp-proj', { alias: 'exp', dir })).toEqual({ HOST_DATABASE: 'sync', HOST_BUCKET: 'app-sync', HOST_CODEBASE: 'sync', HOST_SITE: 'none' })
  })
})

test('a shared host with its own site is refused until its rewrites are designed (0.6.0 re-review)', () => {
  const dir = mkdtempSync(join(scratch, 'env-site-'))
  writeFileSync(join(dir, '.env.sited'), withHostEnv('', sharedHostEnv('sited-app', 'sync', { site: 'sync-site' })))
  expect(() => hostSettingsOf('sited-app', { alias: 'sited', dir })).toThrow('not supported yet')
})

describe('every functions deploy makes the outbound log exclusion, or refuses (0.7.0 review M5)', () => {
  test('firebase.json runs the hook in the functions predeploy, and a shared host inherits it', async () => {
    const base = JSON.parse(readFileSync(resolve(import.meta.dir, '..', 'firebase.json'), 'utf8'))
    const fns = Array.isArray(base.functions) ? base.functions : [base.functions]
    for (const f of fns) expect(f.predeploy).toContain('bun scripts/ensure-log-exclusion.js')
    const { hostFirebaseConfig } = await import('./sandbox-lib.js')
    const shared = hostFirebaseConfig(base, { codebase: 'sync', database: 'sync-db', bucket: 'b', site: 'none', shared: true })
    for (const f of shared.functions) expect(f.predeploy).toContain('bun scripts/ensure-log-exclusion.js')
  })

  test('the hook: exits 1 without a target or when the sink cannot be made right, 0 when it is', async () => {
    const { run } = await import('./ensure-log-exclusion.js')
    const quiet = { say: () => undefined, warn: () => undefined }
    expect(await run({ env: {}, ...quiet })).toBe(1)
    expect(await run({ env: { GCLOUD_PROJECT: 'p' }, ensure: async () => { throw new Error('cannot read _Default: 403') }, ...quiet })).toBe(1)
    const asked = []
    expect(await run({ env: { GCLOUD_PROJECT: 'p' }, ensure: async (id, fns) => { asked.push([id, fns]); return { present: [], added: fns } }, ...quiet })).toBe(0)
    expect(asked).toEqual([['p', ['outbound', 'preview']]])
  })

  test('a deploy by alias (-P <alias>) asks about the project the alias names, not projects/<alias> (#5116)', async () => {
    const { run } = await import('./ensure-log-exclusion.js')
    const quiet = { say: () => undefined, warn: () => undefined }
    const rc = { projects: { default: 'prod-123', sandbox: 'sandbox-456' } }
    const asked: string[] = []
    const ensure = async (id: string, fns: string[]) => {
      asked.push(id)
      return { present: [], added: fns }
    }
    for (const target of ['sandbox', 'sandbox-456', 'default', 'unlisted-789']) {
      expect(await run({ env: { GCLOUD_PROJECT: target }, rc, ensure, ...quiet })).toBe(0)
    }
    expect(asked).toEqual(['sandbox-456', 'sandbox-456', 'prod-123', 'unlisted-789'])
  })
})

describe('every predeploy hook reads its target through deployTargetId (#5116)', () => {
  test('an alias becomes its project id; an id, or a name .firebaserc lacks, stays as it is', async () => {
    const { deployTargetId } = await import('./sandbox-lib.js')
    const rc = { projects: { default: 'prod-123', sandbox: 'sandbox-456' } }
    expect(deployTargetId('sandbox', rc)).toBe('sandbox-456')
    expect(deployTargetId('default', rc)).toBe('prod-123')
    expect(deployTargetId('sandbox-456', rc)).toBe('sandbox-456')
    expect(deployTargetId('other', rc)).toBe('other')
    expect(deployTargetId(undefined, rc)).toBeUndefined()
    expect(deployTargetId('sandbox', {})).toBe('sandbox')
  })

  test('a script that reads GCLOUD_PROJECT for a deploy resolves it, or says why not', () => {
    const NOT_A_HOOK: Record<string, string> = {}
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'scripts'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter((f) => /\.(js|ts)$/.test(f) && !f.endsWith('.test.ts') && f !== 'scripts/sandbox-lib.js')
    const raw = files.filter((f) => {
      const src = readFileSync(join(ROOT, f), 'utf8')
      return /env\.GCLOUD_PROJECT/.test(src) && !/deployTargetId\(/.test(src) && !(f in NOT_A_HOOK)
    })
    expect(raw).toEqual([])
  })
})

describe('the default bucket sits with its database (#4905: it was hard-coded to US)', () => {
  test('Storage locations for Firestore locations', async () => {
    const { storageLocationFor } = await import('./sandbox-lib.js')
    expect(storageLocationFor('nam5')).toBe('US')
    expect(storageLocationFor('nam7')).toBe('US')
    expect(storageLocationFor('eur3')).toBe('EU')
    expect(storageLocationFor('europe-west1')).toBe('EUROPE-WEST1')
    expect(storageLocationFor('us-central1')).toBe('US-CENTRAL1')
    expect(storageLocationFor('mars1')).toBeNull()
    expect(storageLocationFor(undefined)).toBeNull()
  })
})

describe('a script refuses flags it does not know', () => {
  test('values are skipped, switches known, anything else reported', async () => {
    const { unknownFlags } = await import('./sandbox-lib.js')
    const spec = { values: ['alias', 'site'], switches: ['apply', 'help'] }
    expect(unknownFlags(['bun', 's.js', '--alias', 'x', '--site', 'none', '--apply'], spec)).toEqual([])
    expect(unknownFlags(['bun', 's.js', '--alias', 'x', '--aply'], spec)).toEqual(['--aply'])
    expect(unknownFlags(['bun', 's.js', '--alias', '--apply'], spec)).toEqual([])
  })

  test('the provisioner: --help prints usage, an unknown flag exits 2 before anything runs', () => {
    const run = (...args: string[]) => {
      try {
        return { code: 0, out: execFileSync(process.execPath, [resolve(import.meta.dir, 'provision-sandbox.js'), ...args], { encoding: 'utf8', stdio: 'pipe' }) }
      } catch (e) {
        const err = e as { status: number; stderr: string }
        return { code: err.status, out: err.stderr }
      }
    }
    expect(run('--help')).toMatchObject({ code: 0 })
    expect(run('--help').out).toContain('usage: bun scripts/provision-sandbox.js')
    const bad = run('--alias', 'sandbox', '--bucket-locaton', 'EU')
    expect(bad.code).toBe(2)
    expect(bad.out).toContain('unknown flag: --bucket-locaton')
  })
})

describe("the provisioner never changes a platform host's sign-in settings unasked (#4905)", () => {
  test('password sign-in only for the full profile, or with --test-password-signin; the PATCH sits behind that', () => {
    const provision = readFileSync(resolve(import.meta.dir, 'provision-sandbox.js'), 'utf8')
    expect(provision).toMatch(/const passwordSignIn = !SETTINGS\.shared && \(!PLATFORM_ONLY \|\| has\('test-password-signin'\)\)/)
    const patch = provision.indexOf('?updateMask=signIn.email')
    const gate = provision.lastIndexOf('if (!dry && passwordSignIn) {', patch)
    expect(gate).toBeGreaterThan(0)
    expect(provision.slice(gate, patch)).not.toContain('}\n  //')
  })
})

test('a refused test sign-up names the remedy when the host has no password sign-in (0.8.0 review F7)', async () => {
  const { passwordSignInRemedy } = await import('./sandbox-lib.js')
  for (const reason of ['OPERATION_NOT_ALLOWED', 'PASSWORD_LOGIN_DISABLED : Password login is disabled']) {
    expect(passwordSignInRemedy(reason)).toContain('--test-password-signin')
  }
  expect(passwordSignInRemedy('WEAK_PASSWORD')).toBeNull()
  // ...and sandbox-token prints it.
  expect(readFileSync(join(ROOT, 'scripts', 'sandbox-token.js'), 'utf8')).toContain('passwordSignInRemedy(reason)')
})
