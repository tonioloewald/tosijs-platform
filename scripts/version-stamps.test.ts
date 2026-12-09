/**
 * The places that state the release must agree with package.json, and the
 * agents' orientation must not teach collections that no longer exist (0.4.0
 * review M6, M7: llms.txt said 0.2.1 and named `post` and `page` as platform
 * collections, the README banner said 0.3.0, and the stability heading that
 * ships in dist-lib's .d.ts said 0.3.x, while package.json said 0.4.0).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const root = join(import.meta.dir, '..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')
const { version } = JSON.parse(read('package.json')) as { version: string }
const minor = version.split('.').slice(0, 2).join('.')

describe(`every version stamp names ${version}`, () => {
  test('the README banner, the first screen on npm', () => {
    expect(read('README.md')).toMatch(new RegExp(`^> \\*\\*${version.replace(/\./g, '\\.')}[.,]`, 'm'))
  })

  test("llms.txt's status line", () => {
    expect(read('llms.txt')).toContain(`Status: **${version}**`)
  })

  test("lib/index.ts's stability heading, which IDEs show on hover", () => {
    const heading = /^ \* ## Stability \(([^)]*)\)/m.exec(read('lib/index.ts'))
    expect(heading?.[1]).toContain(`${minor}.x`)
  })
})

test('llms.txt names the blog collections by their manifest names (D28)', () => {
  const text = read('llms.txt')
  // `post` and `page` alone are the platform names they had until 0.4.0.
  expect(text.match(/`(post|page)`/g)).toBeNull()
  expect(text).toContain('blog:post')
})

// A release's CHANGELOG heading must survive the next release's edit: 0.8.2's
// first draft replaced `## 0.8.1` instead of adding above it, so 0.8.1's entry
// read as 0.8.2's (0.8.2 review B1). Tags are absent in a shallow checkout,
// and then this checks only the current version.
test('the CHANGELOG has a heading for this version and every release tag, newest first', () => {
  const headings = [...read('CHANGELOG.md').matchAll(/^## (\d+\.\d+\.\d+[^\s]*)/gm)].map((m) => m[1])
  expect(headings[0]).toBe(version)
  const listed = Bun.spawnSync(['git', 'tag', '-l', 'v*'], { cwd: root })
  const tags = listed.success ? listed.stdout.toString().split('\n').filter(Boolean).map((t) => t.slice(1)) : []
  for (const tag of tags) expect({ tag, inChangelog: headings.includes(tag) }).toEqual({ tag, inChangelog: true })
})

