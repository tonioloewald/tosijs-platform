/**
 * Every HTTP endpoint must be deployed publicly invocable (endpoint-options.ts),
 * or a deploy can leave it answering Google's 401 before our code runs.
 * A static scan, so a NEW endpoint that forgets fails here, not in production.
 */
import { describe, test, expect } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'

const SRC = new URL('.', import.meta.url).pathname
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) return sources(p)
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : []
  })
}

describe('every HTTP endpoint is publicly invocable, declared in code', () => {
  const calls = sources(SRC).flatMap((file) => {
    const text = readFileSync(file, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    return [...text.matchAll(/\bonRequest\(\s*([^,)]*(?:\{[^}]*\})?)/g)].map((m) => ({ file: file.slice(SRC.length), opts: m[1] }))
  })
  const indexTs = readFileSync(join(SRC, 'index.ts'), 'utf-8')
  const BINDING = /^export const (\w+) = (firebaseEndpoint|siteEndpoint)\(ENDPOINTS\.(\w+)\)/gm
  const boundAs = [...indexTs.matchAll(BINDING)].map(([, name, binder, key]) => ({ name, binder, key }))
  const bound = boundAs.map((b) => b.name)
  const sandboxLib = readFileSync(join(SRC, '..', '..', 'scripts', 'sandbox-lib.js'), 'utf-8')
  const listOf = (which: string) =>
    [...(sandboxLib.match(new RegExp(`${which}_FUNCTIONS = \\[([\\s\\S]*?)\\]`))?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1])

  test('the scan finds the endpoints (it is looking at something)', () => {
    // The HTTP port (http.ts): endpoints are handlers, bound in index.ts.
    expect(bound.length).toBeGreaterThanOrEqual(15)
  })

  test('index.ts binds every endpoint in kernel.ts, each under its own name', () => {
    // The Bun server serves ENDPOINTS by name; Firebase deploys the same set, less HOST_ONLY_ENDPOINTS.
    const kernel = readFileSync(join(SRC, 'kernel.ts'), 'utf-8')
    const table = kernel.slice(kernel.indexOf('export const ENDPOINTS'))
    const names = [...table.matchAll(/^ {2}(\w+): \{ handler:/gm)].map((m) => m[1])
    expect(names.length).toBeGreaterThanOrEqual(15)
    const hostOnly = [...(kernel.match(/HOST_ONLY_ENDPOINTS = \[([^\]]*)\]/)?.[1] ?? '').matchAll(/'(\w+)'/g)].map((m) => m[1])
    expect(hostOnly.every((n) => names.includes(n))).toBe(true)
    expect(bound.sort()).toEqual(names.filter((n) => !hostOnly.includes(n)).sort())
    expect(boundAs.filter((b) => b.name !== b.key)).toEqual([])
  })

  test("the platform's functions are bound everywhere, the site's only off a shared host (#4855)", () => {
    // deploy.js deploys PLATFORM_FUNCTIONS to a shared host; its source must
    // bind nothing else, or the CLI demands the rest's secrets there.
    const by = (binder: string) => boundAs.filter((b) => b.binder === binder).map((b) => b.name).sort()
    expect(by('firebaseEndpoint')).toEqual(listOf('PLATFORM').sort())
    expect(by('siteEndpoint')).toEqual(listOf('SITE').sort())
  })

  test('onRequest is called only by the Firebase HTTP adapter', () => {
    expect([...new Set(calls.map((c) => c.file))].sort()).toEqual(['adapters/firebase/http.ts'])
  })

  test('each passes PUBLIC_ENDPOINT (directly or spread)', () => {
    const missing = calls.filter((c) => !/PUBLIC_ENDPOINT/.test(c.opts))
    expect(missing).toEqual([])
  })

  test('every function the deploy checks probes is exported from index.ts', () => {
    // A handler that is written but never bound does not deploy at all.
    const listed = [...listOf('PLATFORM'), ...listOf('SITE')]
    expect(listed.length).toBeGreaterThanOrEqual(15)
    const exported = new Set([...bound, ...[...indexTs.matchAll(/^export \{ (\w+) \}/gm)].map((m) => m[1])])
    expect(listed.filter((n) => !exported.has(n))).toEqual([])
  })
})
