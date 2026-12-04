#!/usr/bin/env bun
/*
  Shipped sizes, against the baseline recorded at the last release (dist-sizes.json).

    bun run sizes             build both, print sizes and the delta since the baseline
    bun run sizes --record    the same, then write dist-sizes.json (do it at the tag)

  Two things ship: the npm package (the files `npm pack` lists) and the site's
  JavaScript (what loewald.com visitors can download). The site's chunk names
  are hashed, so it is measured as a total plus the entry, index.js. The total
  counts only the chunks reachable from index.js: the build never cleans
  dist/, so every older build's chunks are still there, and counting dist/*.js
  put 0.4.0's site at 1359 KB gz when it was about half that.

  It always builds first, so it can never record a stale dist
  (practices releasing.md, "Track bundle size on every release").
*/
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { gzipSync } from 'zlib'
import { spawnSync } from 'child_process'

const root = join(import.meta.dir, '..')
const baselineFile = join(root, 'dist-sizes.json')

type Size = { bytes: number; gz: number }
type Sizes = { version: string; package: Size & { files: number }; site: Size & { entry: Size } }

function sh(cmd: string[]): string {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: root, encoding: 'utf8' })
  if (r.status !== 0) {
    process.stderr.write(r.stdout + r.stderr)
    throw new Error(`${cmd.join(' ')} exited ${r.status}`)
  }
  return r.stdout
}

function measure(path: string): Size {
  const buf = readFileSync(path)
  return { bytes: buf.length, gz: gzipSync(buf, { level: 9 }).length }
}

function add(a: Size, b: Size): Size {
  return { bytes: a.bytes + b.bytes, gz: a.gz + b.gz }
}

const ZERO: Size = { bytes: 0, gz: 0 }

export function measureAll(): Sizes {
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  const packed = JSON.parse(sh(['npm', 'pack', '--dry-run', '--json']))[0]
  const pkg = packed.files.reduce((sum: Size, f: { path: string }) => add(sum, measure(join(root, f.path))), ZERO)
  const dist = join(root, 'dist')
  const site = [...reachable(dist, 'index.js')].reduce((sum, name) => add(sum, measure(join(dist, name))), ZERO)
  return {
    version,
    package: { ...pkg, files: packed.files.length },
    site: { ...site, entry: measure(join(dist, 'index.js')) },
  }
}

/** The entry and every chunk it can load, statically or by import(). */
export function reachable(dist: string, entry: string): Set<string> {
  const seen = new Set<string>()
  const visit = (name: string) => {
    if (seen.has(name) || !existsSync(join(dist, name))) return
    seen.add(name)
    // Bun's output names sibling chunks as "./name.js", in static imports and import() alike.
    for (const [, next] of readFileSync(join(dist, name), 'utf8').matchAll(/["']\.\/([\w.-]+\.js)["']/g)) visit(next)
  }
  visit(entry)
  return seen
}

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`
function delta(now: number, then?: number): string {
  if (then === undefined) return ''
  const d = now - then
  return ` (${d >= 0 ? '+' : ''}${kb(d)})`
}

if (import.meta.main) {
  sh(['bun', 'run', 'build:lib'])
  sh(['bun', 'run', 'build'])
  const now = measureAll()
  const base: Sizes | undefined = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, 'utf8')) : undefined
  const since = base ? ` since ${base.version}` : ', no baseline'
  console.log(`shipped sizes at ${now.version}${since}:`)
  console.log(
    `  package   ${kb(now.package.gz)} gz${delta(now.package.gz, base?.package.gz)}, ` +
      `${kb(now.package.bytes)}${delta(now.package.bytes, base?.package.bytes)}, ${now.package.files} files`
  )
  console.log(`  site js   ${kb(now.site.gz)} gz${delta(now.site.gz, base?.site.gz)}`)
  console.log(`  index.js  ${kb(now.site.entry.gz)} gz${delta(now.site.entry.gz, base?.site.entry.gz)}`)
  if (process.argv.includes('--record')) {
    writeFileSync(baselineFile, JSON.stringify(now, null, 2) + '\n')
    console.log(`recorded dist-sizes.json at ${now.version}`)
  }
}
