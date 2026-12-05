/**
 * Every package the deployed code loads is a production dependency. Cloud
 * Functions installs with NODE_ENV=production, which skips devDependencies, so
 * a package listed only there passes every local test and then fails at
 * startup ("Cannot find module"), and the new revision never serves. That
 * happened with `marked` (#4063): `npm i --save` kept it where it already was,
 * in devDependencies.
 *
 * A static scan of the non-test sources under src/ and shared/ (what tsc
 * compiles into lib/), for `import … from`, `import(…)` and `require(…)`.
 * The Bun host's own adapters are left out: they never deploy, and they
 * import what only Bun provides (`bun:sqlite`, its built-in `ws`).
 */
import { test, expect } from 'bun:test'
import { spawnSync } from 'child_process'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) return sources(p)
    return p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts') ? [p] : []
  })
}

/** `@scope/name/sub` → `@scope/name`; `name/sub` → `name`. */
const packageOf = (spec: string) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')

/** Only on the Bun host; nothing deployed imports them. */
const HOST_ONLY = [join(ROOT, 'src/adapters/bun'), join(ROOT, 'src/adapters/sqlite')]

/**
 * Node's own list, asked of Node, where the functions run (0.4.0 review B3).
 * Bun's `builtinModules` is a superset: it adds the packages Bun bundles (`ws`,
 * `undici`), its own `bun` and `bun:*` modules, and `node:sqlite`, which Node 22
 * keeps behind a flag. A denylist of the first two passed whatever Bun added
 * next.
 */
function nodeBuiltins(): Set<string> {
  const r = spawnSync('node', ['-p', 'JSON.stringify(require("module").builtinModules)'], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`this test asks Node for its builtin modules, and node failed: ${r.error ?? r.stderr}`)
  return new Set(JSON.parse(r.stdout) as string[])
}

test("Node's builtin list leaves out what only Bun provides", () => {
  const builtins = nodeBuiltins()
  expect(builtins.has('fs')).toBe(true)
  expect(builtins.has('crypto')).toBe(true)
  for (const bunOnly of ['ws', 'undici', 'bun', 'bun:sqlite']) expect(builtins.has(bunOnly)).toBe(false)
})

test('deployed code loads only production dependencies', () => {
  const builtins = nodeBuiltins()
  const loaded = new Map<string, string>()
  const deployed = [...sources(join(ROOT, 'src')), ...sources(join(ROOT, 'shared'))].filter(
    (file) => !HOST_ONLY.some((dir) => file.startsWith(dir + '/'))
  )
  for (const file of deployed) {
    const text = readFileSync(file, 'utf-8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    // Type-only imports are erased by tsc and load nothing.
    const specs = [
      ...text.matchAll(/^\s*import\s+(?!type\s)[^'"]*?from\s+['"]([^'"]+)['"]/gm),
      ...text.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
      ...text.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g),
      ...text.matchAll(/(?<!typeof\s)\bimport\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((m) => m[1])
    for (const spec of specs) {
      if (spec.startsWith('.')) continue
      // `node:sqlite` is no builtin on Node 22, so the prefix alone proves nothing.
      if (spec.startsWith('node:')) {
        if (builtins.has(spec.slice(5).split('/')[0])) continue
        loaded.set(spec, file.slice(ROOT.length + 1))
        continue
      }
      if (builtins.has(packageOf(spec))) continue
      if (spec.includes(':')) continue // bun:, or a URL inside a page template
      loaded.set(packageOf(spec), file.slice(ROOT.length + 1))
    }
  }
  expect(loaded.size).toBeGreaterThan(5) // the scan found the imports at all
  const missing = [...loaded].filter(([name]) => !pkg.dependencies?.[name]).map(([name, file]) => `${name} (${file})`)
  expect(missing).toEqual([])
})
