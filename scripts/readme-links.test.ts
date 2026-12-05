/**
 * Every relative link in the README resolves inside the npm tarball (0.4.0
 * review D6). The README ships in the package; a relative link to a file the
 * package leaves out is dead for anyone reading it in node_modules. Docs that
 * stay out of the package are linked absolutely: the doc site, or GitHub.
 */
import { test, expect } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..')
const files: string[] = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).files

const inTarball = (target: string) => files.some((f) => target === f || target.startsWith(`${f.replace(/\/$/, '')}/`))

test('relative README links point into the package', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const relative = [...readme.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)]
    .map((m) => m[1])
    .filter((target) => !/^[a-z]+:/i.test(target))
  expect(relative.length).toBeGreaterThan(0) // the licences, at least
  expect(relative.filter((target) => !inTarball(target) || !existsSync(join(ROOT, target)))).toEqual([])
})
