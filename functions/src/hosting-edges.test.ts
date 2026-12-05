/**
 * The Hosting edge list refreshes where it runs (0.5.0 re-review M-1): each
 * new Cloud Run instance once, on first use, then once a day. It used to wait
 * for an instance a day old, which never exists between deploys.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect, afterEach } from 'bun:test'

const realFetch = globalThis.fetch
const realNow = Date.now
const realService = process.env.K_SERVICE

afterEach(() => {
  globalThis.fetch = realFetch
  Date.now = realNow
  if (realService === undefined) delete process.env.K_SERVICE
  else process.env.K_SERVICE = realService
})

test('a new instance refreshes once on first use, and again only after a day', async () => {
  const fetched: string[] = []
  globalThis.fetch = (async (url: string) => {
    fetched.push(String(url))
    return new Response('{"prefixes": []}') // implausible, so the vendored list stays
  }) as unknown as typeof fetch
  let now = Date.parse('2026-12-06T00:00:00Z')
  Date.now = () => now
  process.env.K_SERVICE = 'prefetch'
  // A fresh copy of the module, as a cold instance loads it.
  const { isHostingEdge } = await import(`./hosting-edges?instance=${Math.random()}`)
  isHostingEdge('192.0.2.1')
  isHostingEdge('192.0.2.2')
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(fetched.length).toBe(2) // goog.json and cloud.json, once
  now += 23 * 3600 * 1000
  isHostingEdge('192.0.2.3')
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(fetched.length).toBe(2)
  now += 2 * 3600 * 1000
  isHostingEdge('192.0.2.4')
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(fetched.length).toBe(4)
})

test('off Cloud Run it never fetches', async () => {
  let fetches = 0
  globalThis.fetch = (async () => (fetches++, new Response('{}'))) as unknown as typeof fetch
  delete process.env.K_SERVICE
  const { isHostingEdge } = await import(`./hosting-edges?instance=${Math.random()}`)
  isHostingEdge('192.0.2.1')
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(fetches).toBe(0)
})
