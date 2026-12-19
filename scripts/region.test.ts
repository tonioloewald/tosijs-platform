/**
 * The scripts find a host in its region (#4844): HOST_REGION from the .env file
 * Firebase loads for it, written once by the provisioner. And nothing that runs
 * names us-central1 itself any more, so the next script can't quietly assume it.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { functionsBaseOf, hostEnvFile, hostRegion, withHostRegion } from './sandbox-lib.js'

const dir = mkdtempSync(join(tmpdir(), 'host-region-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('hostRegion', () => {
  test('the region in the .env file Firebase loads for the project, by id or by alias', () => {
    writeFileSync(join(dir, '.env.eu-proj-7'), 'RENDER_ON_STORE=true\nHOST_REGION=europe-west1\n')
    expect(hostRegion('eu-proj-7', { alias: 'eu', dir })).toBe('europe-west1')
    expect(functionsBaseOf('eu-proj-7', { alias: 'eu', dir })).toBe('https://europe-west1-eu-proj-7.cloudfunctions.net')
    writeFileSync(join(dir, '.env.plain'), 'HOST_REGION="asia-northeast1"\n')
    expect(hostRegion('plain-3', { alias: 'plain', dir })).toBe('asia-northeast1')
  })

  test('us-central1 for a host that names none', () => {
    expect(hostRegion('prod-1', { alias: 'default', dir })).toBe('us-central1')
  })
})

describe('withHostRegion (what the provisioner writes)', () => {
  test('adds HOST_REGION, keeping what the file had', () => {
    expect(withHostRegion('', 'europe-west1')).toContain('HOST_REGION=europe-west1\n')
    const next = withHostRegion('RENDER_ON_STORE=true', 'europe-west1')
    expect(next.startsWith('RENDER_ON_STORE=true\n')).toBe(true)
    expect(next).toMatch(/\nHOST_REGION=europe-west1\n$/)
  })

  test('is a no-op when the region is already there', () => {
    const text = 'A=1\nHOST_REGION=europe-west1\n'
    expect(withHostRegion(text, 'europe-west1')).toBe(text)
  })

  test('refuses to move a host that already names another region', () => {
    expect(() => withHostRegion('HOST_REGION=us-central1\n', 'europe-west1')).toThrow('already runs in us-central1')
  })

  test('refuses a malformed region', () => {
    expect(() => withHostRegion('', 'Europe')).toThrow('not a region')
  })
})

test('hostEnvFile: the file that exists, else one per alias, never a projectId file beside an alias file', () => {
  const rc2 = { projects: { byalias: 'some-id', solo: 'solo-id', first: 'two-id', second: 'two-id' } }
  writeFileSync(join(dir, '.env.byalias'), 'X=1\n')
  expect(hostEnvFile('some-id', 'byalias', { dir, rc: rc2 })).toBe(join(dir, '.env.byalias'))
  // Nothing yet: a new file named for the alias.
  expect(hostEnvFile('fresh-id', 'fresh', { dir, rc: rc2 })).toBe(join(dir, '.env.fresh'))
  // A projectId file that is this host's own (the only alias for the project).
  writeFileSync(join(dir, '.env.solo-id'), 'X=1\n')
  expect(hostEnvFile('solo-id', 'solo', { dir, rc: rc2 })).toBe(join(dir, '.env.solo-id'))
  // A second host in a project whose first keeps its settings in .env.<projectId>.
  writeFileSync(join(dir, '.env.two-id'), 'X=1\n')
  expect(() => hostEnvFile('two-id', 'second', { dir, rc: rc2 })).toThrow('one file per alias')
})

test('two hosts in one project: each by its alias, and nothing without one', () => {
  writeFileSync(join(dir, '.env.site'), 'HOST_REGION=us-east4\n')
  writeFileSync(join(dir, '.env.sync'), 'HOST_REGION=europe-west1\n')
  expect(hostRegion('pair-id', { alias: 'site', dir })).toBe('us-east4')
  expect(hostRegion('pair-id', { alias: 'sync', dir })).toBe('europe-west1')
  expect(() => hostRegion('pair-id', { dir })).toThrow('pass the alias')
})

test("both .env.<alias> and .env.<projectId> is refused, as the CLI refuses it", () => {
  writeFileSync(join(dir, '.env.dup'), 'HOST_REGION=us-east4\n')
  writeFileSync(join(dir, '.env.dup-id'), 'HOST_REGION=europe-west1\n')
  expect(() => hostRegion('dup-id', { alias: 'dup', dir })).toThrow('refuses that')
})

test('no running code names us-central1 except the one default', () => {
  const root = resolve(import.meta.dir, '..')
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'scripts', 'src', 'lib', 'extensions', 'functions/src', 'functions/shared'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\n')
    .filter((f) => /\.(ts|js)$/.test(f) && !/\.test\.ts$/.test(f) && !/(^|\/)firebase-config\./.test(f))
    .filter((f) => f !== 'functions/shared/region.ts')
  const hits: string[] = []
  for (const file of files) {
    readFileSync(join(root, file), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const code = line.trim()
        if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return
        if (code.includes('us-central1')) hits.push(`${file}:${i + 1}: ${code}`)
      })
  }
  expect(hits).toEqual([])
})
