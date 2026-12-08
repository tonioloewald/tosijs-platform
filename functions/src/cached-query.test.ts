import { describe, test, expect } from 'bun:test'
import { cacheOrSkip, cachedAnswer, simpleUrlHash, type CachedRecord } from './cached-query'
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
