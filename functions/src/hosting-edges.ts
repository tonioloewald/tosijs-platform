/**
 * Is this the address of a Firebase Hosting edge? (#3795, 0.5.0 review B1)
 *
 * A request through a Hosting rewrite carries `X-Forwarded-For: <client>,
 * <edge>` and `Via: 1.1 Firebase Hosting`, and a direct caller can send that
 * shape too. Only the edge's address, appended by Google, tells them apart.
 *
 * Measured 2026-12-05: Hosting reaches a function from Google's OWN addresses.
 * On loewald.com, 1873 requests on hosted routes (prefetch, blob, sitemap)
 * came from 653 addresses, every one in Google's published goog.json and none
 * in cloud.json, the ranges Google Cloud customers rent (or in Fastly's, which
 * serves Hosting's front). So an edge is an address in goog.json minus
 * cloud.json. What that still admits: a caller using a Google service that
 * sends requests from those ranges with headers of their choosing.
 *
 * The list is vendored (hosting-edges.data.ts, `bun scripts/refresh-hosting-edges.ts`)
 * and, on Firebase, refreshed from Google once a day, so a new edge range is
 * not counted as one shared client for long. A failed refresh keeps the list
 * it has.
 */
import { contains, rangeSet, rangeSetFromText, subtract, type RangeSet } from './ip-ranges'
import { HOSTING_EDGES } from './hosting-edges.data'
import { log } from './log'

export const GOOGLE_RANGES_URL = 'https://www.gstatic.com/ipranges/goog.json'
export const CLOUD_RANGES_URL = 'https://www.gstatic.com/ipranges/cloud.json'

type Published = { prefixes?: Array<{ ipv4Prefix?: string; ipv6Prefix?: string }> }
const prefixesOf = (doc: Published): string[] =>
  (doc.prefixes ?? []).flatMap((p) => [p.ipv4Prefix, p.ipv6Prefix].filter((x): x is string => typeof x === 'string'))

/** Google's own ranges less Google Cloud's: where a Hosting edge comes from. */
export function edgesFrom(goog: Published, cloud: Published): RangeSet {
  const own = prefixesOf(goog)
  const rented = prefixesOf(cloud)
  // Implausibly small lists are a broken download, not a new internet.
  if (own.length < 20 || rented.length < 200) throw new Error(`implausible range lists (${own.length}, ${rented.length})`)
  return subtract(rangeSet(own), rangeSet(rented))
}

let edges: RangeSet = rangeSetFromText(HOSTING_EDGES)
// Never, at first: each new instance refreshes on its first use, in the
// background, and the vendored list answers until then. Starting the clock at
// load meant a refresh only in an instance older than a day, which no
// instance lives to be between deploys (0.5.0 re-review M-1).
let refreshedAt = 0
let refreshing = false
const DAY_MS = 24 * 3600 * 1000

export function isHostingEdge(ip: string): boolean {
  // Only where Hosting can be in front: Cloud Run sets K_SERVICE.
  if (process.env.K_SERVICE && !refreshing && Date.now() - refreshedAt > DAY_MS) void refreshHostingEdges()
  return contains(edges, ip)
}

/** Fetch Google's lists and use them; on any failure keep the current set. Returns whether it changed. */
export async function refreshHostingEdges(fetchImpl: typeof fetch = fetch, timeoutMs = 5000): Promise<boolean> {
  refreshing = true
  try {
    const get = async (url: string) => {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) throw new Error(`${url}: ${res.status}`)
      return (await res.json()) as Published
    }
    const [goog, cloud] = await Promise.all([get(GOOGLE_RANGES_URL), get(CLOUD_RANGES_URL)])
    edges = edgesFrom(goog, cloud)
    return true
  } catch (e) {
    log.warn('hosting edges: refresh failed, keeping the list in use', e)
    return false
  } finally {
    refreshedAt = Date.now()
    refreshing = false
  }
}

/** For tests: put back the vendored list. */
export function resetHostingEdges(): void {
  edges = rangeSetFromText(HOSTING_EDGES)
  refreshedAt = Date.now()
}
