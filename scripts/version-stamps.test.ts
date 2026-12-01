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
