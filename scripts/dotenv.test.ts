/**
 * The .env grammar a shared-host check uses is the firebase CLI's (0.6.0 review
 * M1). VECTORS were produced by firebase-tools 15.28.2's own
 * lib/functions/env.js `parse`, on 2026-12-06; when firebase-tools is installed
 * globally the test also compares against it live.
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { existsSync } from 'fs'
import { createRequire } from 'module'
import { join } from 'path'
import { hostVariables, parseDotenv } from './dotenv.js'

const VECTORS: Array<{ input: string; envs: Record<string, string>; errors: string[] }> = [
  {
    "input": "HOST_REGION=europe-west1\n",
    "envs": {
      "HOST_REGION": "europe-west1"
    },
    "errors": []
  },
  {
    "input": "export HOST_DATABASE=sync\n",
    "envs": {
      "HOST_DATABASE": "sync"
    },
    "errors": []
  },
  {
    "input": "  export   HOST_CODEBASE = sync   # its own codebase\n",
    "envs": {
      "HOST_CODEBASE": "sync"
    },
    "errors": []
  },
  {
    "input": "HOST_BUCKET=\"app-sync\"\nHOST_SITE='none'\n",
    "envs": {
      "HOST_BUCKET": "app-sync",
      "HOST_SITE": "none"
    },
    "errors": []
  },
  {
    "input": "# a comment\nHOST_REGION=us-east4 # inline\nRENDER_ON_STORE=true\n",
    "envs": {
      "HOST_REGION": "us-east4",
      "RENDER_ON_STORE": "true"
    },
    "errors": []
  },
  {
    "input": "HOST_DATABASE=\"sy\\\"nc\"\n",
    "envs": {
      "HOST_DATABASE": "sy\"nc"
    },
    "errors": []
  },
  {
    "input": "HOST_DATABASE sync\nHOST_REGION=europe-west1\n",
    "envs": {
      "HOST_REGION": "europe-west1"
    },
    "errors": [
      "HOST_DATABASE sync"
    ]
  },
  {
    "input": "export HOST_DATABASE=sync\nexport HOST_BUCKET=app-sync\nexport HOST_CODEBASE=sync\nexport HOST_SITE=none\n",
    "envs": {
      "HOST_DATABASE": "sync",
      "HOST_BUCKET": "app-sync",
      "HOST_CODEBASE": "sync",
      "HOST_SITE": "none"
    },
    "errors": []
  }
]

describe('parseDotenv reads .env as the firebase CLI does', () => {
  test.each(VECTORS.map((v) => [JSON.stringify(v.input), v]))('%s', (_, v) => {
    expect(parseDotenv(v.input)).toEqual({ envs: v.envs, errors: v.errors })
  })

  test('and agrees with the installed firebase-tools, where there is one', () => {
    let root = ''
    try {
      root = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim()
    } catch {
      return // no npm: the recorded vectors above are the evidence
    }
    const file = join(root, 'firebase-tools', 'lib', 'functions', 'env.js')
    if (!existsSync(file)) return
    const { parse } = createRequire(import.meta.url)(file)
    for (const v of VECTORS) expect(parseDotenv(v.input)).toEqual(parse(v.input))
  })
})

describe('hostVariables', () => {
  test('`export` lines and inline comments count, as they do for the CLI', () => {
    expect(hostVariables('export HOST_DATABASE=sync # its own\nRENDER_ON_STORE=true\n')).toEqual({ HOST_DATABASE: 'sync' })
  })

  test("a HOST_ line the grammar can't read is refused, not skipped", () => {
    expect(() => hostVariables('HOST_DATABASE sync\n', '.env.x')).toThrow('.env.x: a HOST_ line does not parse')
  })
})
