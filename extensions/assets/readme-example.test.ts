/**
 * The README's `service-compris/assets` example runs as written (0.4.0 review
 * D7): the code block is read from README.md, its import pointed at this
 * folder, and run in the test DOM against a stub host.
 */
import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as assets from './index'

const README = readFileSync(join(import.meta.dir, '../../README.md'), 'utf8')
const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  document.querySelectorAll('asset-manager').forEach((el) => el.remove())
})

test("the README's asset manager example runs, and lists the first area from the host", async () => {
  const block = [...README.matchAll(/```ts\n([\s\S]*?)```/g)]
    .map((m) => m[1])
    .find((code) => code.includes("from 'service-compris/assets'"))
  expect(block).toBeDefined()
  const importLine = /^import \{([^}]+)\} from 'service-compris\/assets'\n/m
  expect(block).toMatch(importLine)
  const body = (block as string).replace(importLine, 'const {$1} = assets\n')

  const sent: Array<{ url: string; auth: string | null }> = []
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    sent.push({ url: String(url), auth: new Headers(init.headers).get('Authorization') })
    return new Response(JSON.stringify([{ path: 'logo.png', contentType: 'image/png' }]), {
      headers: { 'Content-Type': 'application/json' },
    })
  }) as typeof fetch
  const user = { getIdToken: async (refresh: boolean) => (refresh ? 'fresh' : 'token') }

  new Function('assets', 'user', body)(assets, user)
  await new Promise((resolve) => setTimeout(resolve, 20))

  expect(document.querySelectorAll('asset-manager').length).toBe(1)
  expect(sent).toEqual([
    { url: 'https://example.com/docs?p=assets%3Apublic&c=2000&f=path%2CcontentType', auth: 'Bearer token' },
  ])
})
