import { describe, test, expect } from 'bun:test'
import { bodyReadFailure, cacheOrSkip, cachedAnswer, fetchFailure, simpleUrlHash, type CachedRecord } from './cached-query'
import { EgressRefused } from './egress'
import { DocumentTooLarge } from './collections/document-size'

const url = 'https://example.com/a.json'
const now = Date.parse('2026-12-05T12:00:00Z')
const record = (over: Partial<CachedRecord> = {}): CachedRecord => ({
  url,
  data: { ok: true },
  timestamp: new Date(now - 60_000).toISOString(),
  ...over,
})

describe('cachedQuery cache', () => {
  test('a fresh record answers the URL it was stored for', () => {
    expect(cachedAnswer(record(), url, now)?.data).toEqual({ ok: true })
  })

  test("a record stored for another URL under the same id is a miss, not that URL's data", () => {
    // What a hash collision would look like: the id matches, the URL does not.
    expect(cachedAnswer(record({ url: 'https://example.com/b.json' }), url, now)).toBeUndefined()
  })

  test('a day-old, unstamped or missing record is a miss', () => {
    expect(cachedAnswer(record({ timestamp: new Date(now - 24 * 3600 * 1000).toISOString() }), url, now)).toBeUndefined()
    expect(cachedAnswer(record({ timestamp: '' }), url, now)).toBeUndefined()
    expect(cachedAnswer(null, url, now)).toBeUndefined()
  })

  test('ids are SHA-256 of the URL, in base 36', () => {
    const expected = BigInt(`0x${new Bun.CryptoHasher('sha256').update(url).digest('hex')}`).toString(36)
    expect(simpleUrlHash(url)).toBe(expected)
  })
})

describe('cachedQuery storing (#5052)', () => {
  test('a response too big to cache is answered uncached, logging only the host', async () => {
    const lines: string[] = []
    const outcome = await cacheOrSkip(async () => {
 throw new DocumentTooLarge('cached-record/x', 2_000_000)
}, 'example.org', (l) => lines.push(l))
    expect(outcome).toBe('uncached')
    expect(lines).toEqual(['cachedQuery: a response from example.org is too large to cache; answered uncached'])
  })
  test('any other failure to store fails the request; a stored one is cached', async () => {
    expect(await cacheOrSkip(async () => {
 throw new Error('unavailable')
}, 'example.org', () => undefined)).toBe('failed')
    expect(await cacheOrSkip(async () => undefined, 'example.org', () => undefined)).toBe('cached')
  })
})

describe('cachedQuery answers (D35; 0.8.2 review m1)', () => {
  test('a body that fails to read answers a fixed message; the error goes to the log', () => {
    const lines: string[] = []
    const sentinel = 'internal: socket 10.1.2.3:443 reset by peer'
    const answer = bodyReadFailure(new Error(sentinel), 'example.org', (l) => lines.push(l))
    expect(answer).toBe('the response could not be read')
    expect(answer).not.toContain('10.1.2.3')
    expect(lines).toEqual([`cachedQuery: could not read the response from example.org (${sentinel})`])
  })

  test('a body over the limit says so, without the number', () => {
    const lines: string[] = []
    expect(bodyReadFailure(new EgressRefused('the response is larger than 1000000 bytes'), 'example.org', (l) => lines.push(l))).toBe('the response is too large')
    expect(lines).toEqual([])
  })

  // Exact bodies (#5070): the 0.8.2 wording can't drift back to the reasons.
  test('a refused URL answers 400 without the egress rule; the rule goes to the log', () => {
    const logs = { info: [] as string[], warn: [] as string[] }
    const rule = 'resolves to a private address (10.0.0.8)'
    const answer = fetchFailure(new EgressRefused(rule), 'intranet.example', { info: (l) => logs.info.push(l), warn: (l) => logs.warn.push(l) })
    expect(answer).toEqual({ status: 400, message: "that URL can't be fetched" })
    expect(logs).toEqual({ info: [`cachedQuery: refused intranet.example: ${rule}`], warn: [] })
  })

  test('a fetch that fails answers 503 without the error; the error goes to the log', () => {
    const logs = { info: [] as string[], warn: [] as string[] }
    const sentinel = 'getaddrinfo ENOTFOUND internal-dns.corp'
    const answer = fetchFailure(new Error(sentinel), 'example.org', { info: (l) => logs.info.push(l), warn: (l) => logs.warn.push(l) })
    expect(answer).toEqual({ status: 503, message: 'the URL could not be reached' })
    expect(logs).toEqual({ info: [], warn: [`cachedQuery: could not reach example.org (${sentinel})`] })
  })
})
