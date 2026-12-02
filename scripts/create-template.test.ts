/**
 * The starter template (create-script/template.js) hands a new project nothing
 * that reads as ours: no logo of ours, no author or licence of ours in
 * package.json, no README about service-compris. It runs here on copies of
 * the real files, so a new logo or package field shows up as a failure.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect, beforeAll, afterAll } from 'bun:test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
// @ts-ignore - a .js module
import { makeItTheirs, REMOVED, PLACEHOLDERS } from '../create-script/template.js'

const root = join(import.meta.dir, '..')
const logoLicence = readFileSync(join(root, 'LICENSE-LOGOS'), 'utf8')
/** Every repo path LICENSE-LOGOS names (a token with a slash or an extension). */
const logoFiles = [...logoLicence.matchAll(/(?:^|[\s,(])((?:[\w.-]+\/)*[\w-]+\.(?:svg|png|webp|ico|sketch))\b/gm)]
  .map((m) => m[1])
  .filter((p) => existsSync(join(root, p)))

let project = ''
const COPIED = [
  'package.json',
  'README.md',
  'LICENSE',
  'LICENSE-CONTENT',
  'LICENSE-LOGOS',
  'initial_state/firestore/blog%3Apost.json',
  'create-script/placeholder',
  ...logoFiles,
]

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), 'create-template-'))
  for (const p of COPIED) {
    mkdirSync(dirname(join(project, p)), { recursive: true })
    cpSync(join(root, p), join(project, p), { recursive: true })
  }
  makeItTheirs(project, { projectName: 'my-site' })
})
afterAll(() => rmSync(project, { recursive: true, force: true }))

test('LICENSE-LOGOS names files, and the template removes or replaces each', () => {
  expect(logoFiles.length).toBeGreaterThan(5)
  const replaced = Object.values(PLACEHOLDERS)
  for (const p of logoFiles) expect([p, REMOVED.includes(p) || replaced.includes(p)]).toEqual([p, true])
})

test('no logo of ours is left: the site files are the placeholder', () => {
  for (const p of REMOVED) expect([p, existsSync(join(project, p))]).toEqual([p, false])
  for (const [from, to] of Object.entries(PLACEHOLDERS) as [string, string][]) {
    const placeholder = readFileSync(join(root, 'create-script/placeholder', from))
    expect([to, readFileSync(join(project, to)).equals(placeholder)]).toEqual([to, true])
  }
  const posts = readFileSync(join(project, 'initial_state/firestore/blog%3Apost.json'), 'utf8')
  expect(posts).not.toMatch(/tosi-favicon|react-tosijs/)
  expect(JSON.parse(posts).length).toBeGreaterThan(0)
})

test('package.json is a private site, not the library', () => {
  const pkg = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8'))
  expect(pkg.private).toBe(true)
  for (const field of ['author', 'license', 'repository', 'homepage', 'files', 'exports', 'releaseDoctor']) {
    expect([field, field in pkg]).toEqual([field, false])
  }
  expect(pkg.scripts.start).toBeTruthy()
})

test('the README is theirs, and the platform licence stays with its code under its own name', () => {
  const readme = readFileSync(join(project, 'README.md'), 'utf8')
  expect(readme).toStartWith('# my-site\n')
  expect(readme).not.toContain('service-compris')
  expect(existsSync(join(project, 'LICENSE'))).toBe(false)
  expect(readFileSync(join(project, 'LICENSE-tosijs-platform'), 'utf8')).toContain('Apache License')
  expect(existsSync(join(project, 'LICENSE-CONTENT'))).toBe(false)
})
