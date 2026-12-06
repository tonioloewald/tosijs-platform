/**
 * storage.rules may grant reads ONLY inside the legacy folders — the same
 * allowlist /stored uses (functions/src/legacy-storage.ts). Storage areas
 * share the bucket and are served only by /blob (0.3.0 reviews: B2, re-review
 * G2, re-review 2 B1). The live proof is verify-blob.js; this fails in
 * `bun test` if the rules regress. A rules-emulator test would be stronger
 * (board #2485).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { readFileSync } from 'fs'
import { LEGACY_FOLDERS } from '../functions/src/legacy-storage'

const rules = readFileSync(new URL('../storage.rules', import.meta.url), 'utf-8')
  .split('\n')
  .filter((l) => !l.trim().startsWith('//'))
  .join('\n')

/** Every `match <path> { … allow <kind> … }`, by the path's first segment. */
function grants(kind: RegExp): string[] {
  const out: string[] = []
  const re = /match\s+(\/[^\s{]*(?:\{[^}]*\}[^\s{]*)*)\s*\{/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rules))) {
    const path = m[1]
    if (path.startsWith('/b/')) continue // the bucket wrapper
    const bodyStart = re.lastIndex
    const body = rules.slice(bodyStart, rules.indexOf('}', bodyStart))
    const allow = new RegExp(`allow\\s+[^:]*\\b(${kind.source})\\b`)
    if (allow.test(body)) out.push(path.split('/')[1])
  }
  return out
}
const readGrants = () => grants(/read|get|list/)
const writeGrants = () => grants(/write|create|update|delete/)

describe('storage.rules: reads are an allowlist of the legacy folders', () => {
  test('the rules parse into some read grants (the test is looking at something)', () => {
    expect(readGrants().length).toBeGreaterThan(0)
  })
  test('every read grant is inside a legacy folder — never a wildcard, never an area', () => {
    for (const first of readGrants()) {
      expect(LEGACY_FOLDERS as readonly string[]).toContain(first)
    }
  })
  test('direct writes are retired except the legacy public/ folder (board #2486)', () => {
    // blog/ was copied into blog:public (2026-10-05) and is read-only; new
    // files go through /blob. public/ is still the asset manager's second folder.
    expect(writeGrants()).toEqual(['public'])
    expect(readGrants()).toContain('blog')
  })
  test('no rule matches everything', () => {
    expect(rules).not.toMatch(/match\s+\/\{\w+=\*\*\}/)
    expect(rules).not.toMatch(/match\s+\/\{\w+\}\s*\/\s*\{\w+=\*\*\}/)
  })
})

describe('firebase.json: files served from the site origin are sandboxed by HOSTING', () => {
  // Hosting's site-wide CSP REPLACES a CSP the function sets, so the sandbox
  // for /blob and /stored must be a Hosting header rule placed AFTER the
  // site-wide one (0.3.0 re-review 2: found live, invisible via function URLs).
  const hosting = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf-8')).hosting
  const rules: Array<{ source: string; headers: Array<{ key: string; value: string }> }> = hosting.headers
  const csp = (r: { headers: Array<{ key: string; value: string }> }) =>
    r.headers.find((h) => h.key.toLowerCase() === 'content-security-policy')?.value ?? ''

  test('a rule covering /blob and /stored sets a sandbox CSP and nosniff', () => {
    const i = rules.findIndex((r) => r.source.includes('blob') && r.source.includes('stored'))
    expect(i).toBeGreaterThan(-1)
    expect(csp(rules[i])).toStartWith('sandbox;')
    expect(rules[i].headers.some((h) => h.key === 'X-Content-Type-Options' && h.value === 'nosniff')).toBe(true)
  })
  test('its CSP is exactly SANDBOX_CSP — one policy, not two drifting copies', async () => {
    const { SANDBOX_CSP } = await import('../functions/src/blob-handler')
    const i = rules.findIndex((r) => r.source.includes('blob') && r.source.includes('stored'))
    expect(csp(rules[i])).toBe(SANDBOX_CSP)
  })
  test('…and it comes after every site-wide CSP rule, so it wins', () => {
    const i = rules.findIndex((r) => r.source.includes('blob') && r.source.includes('stored'))
    const lastWide = rules.map((r, n) => (r.source === '**' && csp(r) ? n : -1)).reduce((a, b) => Math.max(a, b), -1)
    expect(i).toBeGreaterThan(lastWide)
  })
})

describe('firebase.json: the sign-in pages are served from the site domain', () => {
  // Google sign-in only works from a host's AUTHORIZED domains; a function's
  // cloudfunctions.net address is not one (found live 2026-10-05). So the
  // pages go through Hosting, which needs a rewrite per path and a header
  // rule carrying the pages' own CSP (Hosting replaces the function's).
  const hosting = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf-8')).hosting

  test('each page path is rewritten to its function, before the catch-all', async () => {
    const { PAGE_PATHS } = await import('../functions/src/page-csp')
    const sources = hosting.rewrites.map((r: { source: string }) => r.source)
    const catchAll = sources.indexOf('**')
    for (const name of PAGE_PATHS) {
      const i = sources.indexOf(`/${name}`)
      expect(i).toBeGreaterThan(-1)
      expect(i).toBeLessThan(catchAll)
      expect(hosting.rewrites[i].function).toBe(name)
    }
  })

  test('a header rule gives exactly those paths PAGE_CSP, after the site-wide rule', async () => {
    const { PAGE_CSP, PAGE_HEADERS, PAGE_PATHS } = await import('../functions/src/page-csp')
    const rules: Array<{ source: string; headers: Array<{ key: string; value: string }> }> = hosting.headers
    const i = rules.findIndex((r) => PAGE_PATHS.every((p: string) => r.source.includes(p)))
    expect(i).toBeGreaterThan(rules.findIndex((r) => r.source === '**'))
    expect(rules[i].headers.find((h) => h.key === 'Content-Security-Policy')?.value).toBe(PAGE_CSP)
    // Hosting REPLACES what the function sets, so every header the function
    // sends for these pages has to be in the rule too, with the same value.
    for (const [key, value] of Object.entries(PAGE_HEADERS)) {
      expect(rules[i].headers.find((h) => h.key === key)?.value).toBe(value)
    }
  })

  test('the pages cannot be framed: they grant authority on a click (0.4.0 review B2)', async () => {
    const { PAGE_CSP, PAGE_HEADERS } = await import('../functions/src/page-csp')
    expect(PAGE_CSP).toContain("frame-ancestors 'none'")
    expect(PAGE_HEADERS['X-Frame-Options']).toBe('DENY')
  })
})

describe("a /feed rewrite to outbound stays same-origin (0.7.0 review #4893)", () => {
  // outbound answers with no CORS header on purpose: only the host's own site
  // may read a feed. Hosting REPLACES a function's headers with its own, and the
  // site-wide rule grants Access-Control-Allow-Origin: *, so a /feed rewrite
  // (BETA §5c) would be readable from any site. A later rule for /feed sets an
  // origin no page has, which a browser refuses.
  const hosting = JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf-8')).hosting
  const rules: Array<{ source: string; headers: Array<{ key: string; value: string }> }> = hosting.headers
  test('a /feed rule comes after the site-wide one and grants no other origin', () => {
    const site = rules.findIndex((r) => r.source === '**')
    const feed = rules.findIndex((r) => r.source === '/feed')
    expect(site).toBeGreaterThanOrEqual(0)
    expect(feed).toBeGreaterThan(site)
    const acao = rules[feed].headers.find((h) => h.key === 'Access-Control-Allow-Origin')?.value
    expect(acao).toBe('https://same-origin-only.invalid')
    expect(acao).not.toBe('*')
    expect(acao).not.toBe('null')
  })
})
