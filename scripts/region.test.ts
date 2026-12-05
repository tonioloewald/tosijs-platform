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
const rc = { projects: { default: 'prod-1', eu: 'eu-proj-7', plain: 'plain-3' } }

describe('hostRegion', () => {
  test('the region in the .env file Firebase loads for the project, by id or by alias', () => {
    writeFileSync(join(dir, '.env.eu-proj-7'), 'RENDER_ON_STORE=true\nHOST_REGION=europe-west1\n')
    expect(hostRegion('eu-proj-7', { dir, rc })).toBe('europe-west1')
    expect(functionsBaseOf('eu-proj-7', { dir, rc })).toBe('https://europe-west1-eu-proj-7.cloudfunctions.net')
    writeFileSync(join(dir, '.env.plain'), 'HOST_REGION="asia-northeast1"\n')
    expect(hostRegion('plain-3', { dir, rc })).toBe('asia-northeast1')
  })

  test('us-central1 for a host that names none', () => {
    expect(hostRegion('prod-1', { dir, rc })).toBe('us-central1')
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

test('hostEnvFile writes to the file that exists, never a second one (the CLI refuses both)', () => {
  writeFileSync(join(dir, '.env.byalias'), 'X=1\n')
  expect(hostEnvFile('some-id', 'byalias', dir)).toBe(join(dir, '.env.byalias'))
  expect(hostEnvFile('some-id', 'noalias', dir)).toBe(join(dir, '.env.some-id'))
})

test('no running code names us-central1 except the one default', () => {
  const root = resolve(import.meta.dir, '..')
  const files = execFileSync('git', ['ls-files', 'scripts', 'src', 'lib', 'extensions', 'functions/src', 'functions/shared'], {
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
