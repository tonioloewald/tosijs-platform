/**
 * Every server-side request in the functions' source is a door, and only one
 * door may take a URL a caller chose: fetchPublic, through pinnedFetch
 * (egress.ts). A new `fetch(` or `http(s).request` must be added here with why
 * its destination is fixed, or go through fetchPublic (0.7.0 review, #4889).
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'

const ROOT = resolve(import.meta.dir, '..')

/** Each file allowed a direct request, and why its destination is not a caller's choice. */
const DOORS: Record<string, string> = {
  'src/egress.ts': "pinnedFetch: the one door for a caller's URL, after checkPublicUrl, connected to the checked address",
  'src/adapters/firebase/identity.ts': "the Firebase Management API, a fixed Google URL naming this host's own project",
  'src/gen.ts': 'the OpenAI API, a fixed URL',
}

/** Pages the platform serves: their `fetch(` calls are browser code inside a template, to the same origin. */
const PAGES = ['src/auth/consent-page.ts', 'src/claim-page.ts', 'src/install/proposal-page.ts']

const REQUEST =
  /\bfetch\(|from ['"]node-fetch['"]|require\(['"]node-fetch['"]\)|\bhttps?\.(request|get)\(|import\s*\{[^}]*\b(request|get)\b[^}]*\}\s*from ['"]https?['"]/

describe('server-side requests (#4889)', () => {
  test('only the listed files make one, each for a stated reason', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'shared'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.isolated.ts') && !f.endsWith('.suite.ts'))
    const found: string[] = []
    for (const file of files) {
      if (PAGES.includes(file)) continue
      readFileSync(join(ROOT, file), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const code = line.trim()
          if (code.startsWith('//') || code.startsWith('*')) return
          if (REQUEST.test(code) && !(file in DOORS)) found.push(`${file}:${i + 1}: ${code.slice(0, 100)}`)
        })
    }
    expect(found).toEqual([])
  })

  test('the apparatus sees what it must: every listed door still makes a request, and the pattern catches the shapes', () => {
    for (const file of Object.keys(DOORS)) expect([file, REQUEST.test(readFileSync(join(ROOT, file), 'utf8'))]).toEqual([file, true])
    for (const shape of ["await fetch(url)", "import fetch from 'node-fetch'", 'https.request(u)', "import { request } from 'https'", "import { get as g } from 'http'"]) {
      expect([shape, REQUEST.test(shape)]).toEqual([shape, true])
    }
    // A server, or types, is not a request.
    for (const shape of ["import { createServer, type Server } from 'http'", "import type { IncomingMessage } from 'http'"]) {
      expect([shape, REQUEST.test(shape)]).toEqual([shape, false])
    }
  })
})
