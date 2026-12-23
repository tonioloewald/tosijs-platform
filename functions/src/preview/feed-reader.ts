/**
 * The real `feedItem` (D32): read a feed through an outbound capability, with
 * every check /outbound makes (`readThroughCapability`), parse it (feed.ts),
 * and find the item.
 *
 * - **Refused before anything is asked** when the capability would refuse the
 *   URL for this caller (`feedRefusal`): a private feed on its refuse list is
 *   never fetched, and never served from the cache either.
 * - **Cached per instance**, parsed, for ten minutes, keyed by capability,
 *   URL and the caller (person and roles; a redirect is checked against the roles of
 *   whoever's read followed it, so no read is shared across different callers):
 *   a link shared into a busy channel is unfurled by several crawlers at once,
 *   and an episode's neighbours share its feed. A preview's caller is always
 *   the public one. Requests for a feed already being read wait for that read.
 * - **Bounded:** at most `maxBytes` (and never more than the capability
 *   allows), within `deadlineMs`. A slow or broken feed is an answer
 *   (`unreachable`), so a preview falls back to the plain page in time.
 * - **No record:** nothing here logs a URL or an id.
 */
import { charsetOf, readThroughCapability, type CapabilityRead } from '../outbound'
import type { FetchPublicOptions } from '../egress'
import { callerRoles, feedRefusal, type FeedItemAnswer, type FeedSource } from '../procedures/atoms'
import { decodeFeed, parseFeed, type ParsedFeed } from './feed'

/** A feed read for a preview, at most; podcast feeds run to a few MB. */
export const FEED_READ_MAX_BYTES = 12_000_000
const CACHE_TTL_MS = 10 * 60_000
const CACHE_MAX = 16

type Failure = Extract<FeedItemAnswer, { show: null }>
const failure = (reason: Failure['reason']): Failure => ({ show: null, item: null, reason })

const reasonFor = (status: Extract<CapabilityRead, { ok: false }>['status']): Failure['reason'] =>
  status === 403 || status === 404 ? 'refused' : status === 429 ? 'limited' : status === 413 ? 'too-large' : status === 415 ? 'not-a-feed' : 'unreachable'

export function feedReader(
  options: {
    fetchOptions?: Pick<FetchPublicOptions, 'lookup' | 'fetch'>
    now?: () => number
    deadlineMs?: number
    maxBytes?: number
  } = {}
): FeedSource {
  const now = options.now ?? Date.now
  const deadlineMs = options.deadlineMs ?? 8_000
  const cache = new Map<string, { at: number; feed: ParsedFeed }>()
  const reading = new Map<string, Promise<ParsedFeed | Failure>>()

  const read = async (capability: string, cap: Parameters<FeedSource>[0]['cap'], caller: Parameters<FeedSource>[0]['caller'], target: URL): Promise<ParsedFeed | Failure> => {
    const got = await readThroughCapability({
      capability,
      cap,
      who: callerRoles(caller),
      target,
      now,
      fetchOptions: options.fetchOptions,
      maxBytes: options.maxBytes ?? FEED_READ_MAX_BYTES,
      hopTimeoutMs: Math.min(4_000, deadlineMs),
      timeoutMs: deadlineMs,
    })
    if (!got.ok) return failure(reasonFor(got.status))
    return parseFeed(decodeFeed(got.body, charsetOf(got.contentType, got.body)), got.format) ?? failure('not-a-feed')
  }

  return async ({ capability, cap, caller, url, id }) => {
    if (feedRefusal(cap, caller, url)) return failure('refused')
    const target = new URL(url)
    // An access rule may compare the caller's person too, so it is part of who.
    const key = `${capability}\n${caller.person ?? ''}\n${[...new Set(caller.roles)].sort().join(',')}\n${target.href}`
    const at = now()
    let feed: ParsedFeed | Failure
    const cached = cache.get(key)
    if (cached && at - cached.at < CACHE_TTL_MS) feed = cached.feed
    else {
      let pending = reading.get(key)
      if (!pending) {
        pending = read(capability, cap, caller, target).finally(() => reading.delete(key))
        reading.set(key, pending)
      }
      feed = await pending
      if (!('reason' in feed)) {
        cache.delete(key)
        cache.set(key, { at, feed })
        while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string)
      }
    }
    if ('reason' in feed) return feed
    const item = feed.items.get(id.trim())
    return item ? { show: feed.show, item } : { show: feed.show, item: null, reason: 'no-such-item' }
  }
}
