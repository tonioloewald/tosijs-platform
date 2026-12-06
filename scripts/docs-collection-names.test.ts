/**
 * The docs a consumer reads first name the blog's collections as they are
 * (0.4.0 review D3): `blog:post` and `blog:page` since the D28 cutover, not the
 * bare `post` and `page` they replaced. The reference/ pages predate the
 * cutover and say so at the top.
 */
import { test, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..')
const DOCS = ['README.md', 'BETA.md', 'llms.txt']

/** A path, a query, a COLLECTIONS key or a code-quoted name, never `blog:post`. */
const OLD_NAME = /(?<![\w:])(post|page)\/(path=|[a-z0-9{<])|[?&]p=(post|page)\b|COLLECTIONS\.(post|page)\b|`(post|page)`/g

test('the consumer docs use blog:post and blog:page', () => {
  const found = DOCS.flatMap((doc) =>
    readFileSync(join(ROOT, doc), 'utf8')
      .split('\n')
      .flatMap((line, i) => [...line.matchAll(OLD_NAME)].map((m) => `${doc}:${i + 1}: ${m[0]}`))
  )
  expect(found).toEqual([])
})

test('the pattern catches the old spellings, and passes the new', () => {
  const hits = (s: string) => [...s.matchAll(OLD_NAME)].map((m) => m[0])
  expect(hits('GET /doc?p=post/abc, post/path=x, COLLECTIONS.page, `post`')).toEqual(['?p=post', 'post/path=', 'COLLECTIONS.page', '`post`'])
  expect(hits('blog:post/abc ?p=blog:page `blog:post` a post about pages')).toEqual([])
})

test('the reference pages that still say post say when the names changed', () => {
  for (const page of ['reference/BLOG_COMPONENT.md', 'reference/FIRESTORE_API.md']) {
    expect(readFileSync(join(ROOT, page), 'utf8')).toContain('since 0.4.0 the blog\'s posts and pages are `blog:post`')
  }
})

// Stored ajs shipped in 0.7.0 as `procedures` (D30). The consumer docs said
// "declarative only … install v2" for a release after it landed (0.7.0 review M6).
test('the consumer docs no longer say stored ajs is a later version', () => {
  const STALE = /install v2|declarative only/i
  const found = DOCS.flatMap((doc) =>
    readFileSync(join(ROOT, doc), 'utf8')
      .split('\n')
      .flatMap((line, i) => (STALE.test(line) ? [`${doc}:${i + 1}: ${line.trim()}`] : []))
  )
  expect(found).toEqual([])
})
