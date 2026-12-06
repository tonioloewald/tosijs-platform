/**
 * What verifies Apple's signatures is pinned, transitive dependencies included
 * (0.7.0 review, #4894). Cloud Functions installs with no lockfile, so a range
 * resolves afresh on every deploy; the library is pinned exactly, and the
 * packages it verifies with are pinned inside its tree by `overrides`.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { resolve } from 'path'

const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '..', 'package.json'), 'utf8'))
const exact = (v: unknown) => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v)

describe('the App Store verifier is pinned (#4894)', () => {
  test('the library exactly, and jsonwebtoken, jsrsasign and node-fetch inside it', () => {
    expect(exact(pkg.dependencies['@apple/app-store-server-library'])).toBe(true)
    const inside = pkg.overrides?.['@apple/app-store-server-library'] ?? {}
    for (const dep of ['jsonwebtoken', 'jsrsasign', 'node-fetch']) expect([dep, exact(inside[dep])]).toEqual([dep, true])
  })

  test('tjs-lang, which runs stored procedures, is pinned exactly too', () => {
    expect(exact(pkg.dependencies['tjs-lang'])).toBe(true)
  })
})
