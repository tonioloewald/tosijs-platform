/**
 * What every function loads at cold start (0.7.0 review M4).
 *
 * Every Cloud Function loads `index.ts` and everything it statically imports,
 * the catch-all `prefetch` that serves every page included. tjs-lang's VM and
 * Apple's App Store library are needed only by `/run` and the install gate,
 * so they are loaded on first use (`import()`), never on the static graph.
 * Loading them eagerly cost every cold start about a third more module load
 * time, plus a DEP0040 warning from Apple's node-fetch.
 */
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'

const ROOT = resolve(import.meta.dir, '..')
const HEAVY = [/^tjs-lang(\/|$)/, /^@apple\/app-store-server-library(\/|$)/]

/** The static (non-type) imports and re-exports of a source file. */
function staticImports(source: string): string[] {
  const out: string[] = []
  const re = /^\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm
  for (const m of source.matchAll(re)) out.push(m[1])
  return out
}

function resolveLocal(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec)
  for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) if (existsSync(candidate)) return candidate
  return null
}

/** Every bare package the static graph from `entry` reaches, with one path that reaches it. */
function reachedPackages(entry: string): Map<string, string[]> {
  const packages = new Map<string, string[]>()
  const seen = new Set<string>()
  const walk = (file: string, trail: string[]) => {
    if (seen.has(file)) return
    seen.add(file)
    for (const spec of staticImports(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('.')) {
        const next = resolveLocal(file, spec)
        if (next) walk(next, [...trail, next.slice(ROOT.length + 1)])
      } else if (!packages.has(spec)) packages.set(spec, trail)
    }
  }
  walk(entry, ['src/index.ts'])
  return packages
}

describe('cold start', () => {
  test("the functions' static import graph reaches neither tjs-lang nor Apple's library", () => {
    const reached = reachedPackages(join(ROOT, 'src/index.ts'))
    const heavy = [...reached].filter(([spec]) => HEAVY.some((h) => h.test(spec))).map(([spec, trail]) => `${spec} via ${trail.join(' → ')}`)
    expect(heavy).toEqual([])
  })

  test('the walker sees what it must (apparatus): firebase-admin is on the graph, and /run reaches both heavy packages', () => {
    expect([...reachedPackages(join(ROOT, 'src/index.ts')).keys()].some((s) => s.startsWith('firebase-'))).toBe(true)
    const run = [...reachedPackages(join(ROOT, 'src/procedures/run-endpoint.ts')).keys()]
    for (const h of HEAVY) expect(run.some((s) => h.test(s))).toBe(true)
  })
})
