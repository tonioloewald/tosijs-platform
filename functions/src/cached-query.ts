/*#
# /cachedQuery?url=...

Using the service proxy:

```
await fb.service.cachedQuery.get({url: 'https://itunes.apple.com/search?term=jack+johnson'})
```

This returns JSON from the url provided. Queries are cached for 24h. This both solves issues with content-security-policies and CORS and allows easy access to rate-limited services.

The caller must hold a role beyond `public` (403 otherwise, cached answers
included): anonymous, it was a free proxy for anyone (0.4.0 review S6).

Only public addresses are fetched: a URL whose host resolves to loopback, a
private network, link-local (the cloud metadata server) or another
special-purpose range is refused, and so is a redirect to one (`egress.ts`).
Responses over 1 MB are refused (a cached record is one document).
*/

import type { Handler } from './http'
import compression from 'compression'
import crypto from 'crypto'
import { EgressRefused, fetchPublic, readCapped } from './egress'
import { fail } from './errors'
import { log } from './log'
import { isDocumentTooLarge } from './collections/document-size'
import {
  optionsResponse,
  getUserRoles,
  getRecord,
  setRecord,
  timestamp,
  FirestoreDoc,
} from './utilities'

const CACHE_DURATION_MS = 24 * 3600 * 1000
const SIMPLE_URL_CHECK = /^https?:\/\/[^\s]+$/
/** A cached record is one document (Firestore's limit is 1 MiB). */
const MAX_RESPONSE_BYTES = 1_000_000

/**
 * What a caller is told when a fetched body can't be read: a size it can
 * work with, or a fixed message. The error itself (a stream reset, a zlib
 * failure) is internal and goes to the log (D35; 0.8.2 review m1).
 */
export function bodyReadFailure(e: unknown, host: string, warn: (line: string) => void): string {
  if (e instanceof EgressRefused) return 'the response is too large'
  warn(`cachedQuery: could not read the response from ${host} (${e instanceof Error ? e.message : typeof e})`)
  return 'the response could not be read'
}

/**
 * What a caller is told when the fetch itself fails. Why goes to the log,
 * never the answer: the egress rules are security rules, and a fetch error is
 * internal (D35, #5061; exact bodies pinned for #5070).
 */
export function fetchFailure(
  e: unknown,
  host: string,
  logs: { info: (line: string) => void; warn: (line: string) => void }
): { status: 400; message: string } | { status: 503; message: string } {
  if (e instanceof EgressRefused) {
    logs.info(`cachedQuery: refused ${host}: ${e.message}`)
    return { status: 400, message: "that URL can't be fetched" }
  }
  logs.warn(`cachedQuery: could not reach ${host} (${e instanceof Error ? e.message : typeof e})`)
  return { status: 503, message: 'the URL could not be reached' }
}

/** A URL's host for the log (never its path or query), or a placeholder. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host
  } catch {
    return 'an unparseable URL'
  }
}

/**
 * Store a fetched response, or decide to answer it uncached. Under 1 MB of
 * JSON can still be over 1 MiB as a document (a short number is 8 bytes
 * stored), so a response too big to cache is answered uncached rather than
 * refused (#5052); any other failure to store fails the request. Only the
 * URL's host is logged.
 */
export async function cacheOrSkip(
  save: () => Promise<unknown>,
  host: string,
  warn: (line: string) => void = (line) => log.warn(line)
): Promise<'cached' | 'uncached' | 'failed'> {
  try {
    await save()
    return 'cached'
  } catch (e) {
    if (!isDocumentTooLarge(e)) return 'failed'
    warn(`cachedQuery: a response from ${host} is too large to cache; answered uncached`)
    return 'uncached'
  }
}

export interface CachedRecord extends FirestoreDoc {
  url: string
  data: unknown
  timestamp: string
}

/**
 * The record's id. SHA-256 since 2026-12 (SHA-1 before, whose collisions can be
 * made to order); records keyed the old way are simply never read again.
 */
export function simpleUrlHash(url: string, algorithm = 'sha256') {
  const hexHash = crypto.createHash(algorithm).update(url).digest('hex')

  const hashAsBigInt = BigInt(`0x${hexHash}`)

  return hashAsBigInt.toString(36)
}

/**
 * The record, if it may answer for `url`: only for the URL it was stored for,
 * so two URLs that share an id never get each other's data, and only for a day.
 */
export function cachedAnswer(
  record: CachedRecord | null | undefined,
  url: string,
  now = Date.now()
): CachedRecord | undefined {
  if (!record?.timestamp || record.url !== url) return undefined
  return now - new Date(record.timestamp).valueOf() < CACHE_DURATION_MS ? record : undefined
}

const compressResponse = compression()

export const handleCachedQuery: Handler = async (req, res) => {
  if (optionsResponse(req, res)) {
    return
  }

  const { roles } = await getUserRoles(req)
  if (!roles.some((role) => role !== 'public')) {
    fail(res, 403, 'forbidden', "this sign-in can't use cachedQuery")
    return
  }

  const { query } = req

  const url = decodeURIComponent(String(query.url))

  if (!url || !SIMPLE_URL_CHECK.test(url)) {
    res
      .status(400)
      .json({ message: 'Invalid or missing URL parameter.', url: url || null })
    return
  }

  const docId = simpleUrlHash(url)
  const cached = cachedAnswer(await getRecord<CachedRecord>('cached-record', docId), url)
  if (cached) {
    compressResponse(req, res, () => {
      res.json(cached.data)
    })
    return
  }

  let fetchResponse: Response
  try {
    fetchResponse = await fetchPublic(url)
  } catch (error) {
    const failed = fetchFailure(error, hostOf(url), log)
    // A refused URL is the caller's to change (400); not reaching it is 503.
    if (failed.status === 400) fail(res, 400, 'bad-request', failed.message)
    else res.status(503).json({ message: failed.message })
    return
  }

  if (!fetchResponse.ok) {
    res.status(502).json({
      status: fetchResponse.status,
      message: 'the server did not respond successfully',
    })
    return
  }

  const doc: CachedRecord = { url, data: null, timestamp: '' }
  let text: string
  try {
    text = await readCapped(fetchResponse, MAX_RESPONSE_BYTES)
  } catch (e) {
    res.status(502).json({ message: bodyReadFailure(e, hostOf(url), log.warn) })
    return
  }
  try {
    doc.data = JSON.parse(text)
  } catch (e) {
    res.status(502).json({
      message:
        'Successfully fetched resource, but response body was not valid JSON.',
    })
    return
  }
  doc.timestamp = timestamp()
  const stored = await cacheOrSkip(() => setRecord<CachedRecord>('cached-record', doc, docId), new URL(url).host)
  if (stored === 'failed') {
    res.status(502).json({ message: 'Fetched the resource, but could not cache it.' })
    return
  }

  compressResponse(req, res, () => {
    res.json(doc.data)
  })
}
