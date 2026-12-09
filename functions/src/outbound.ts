/**
 * `/outbound`: fetch one public URL for a caller an installed `outbound`
 * capability admits (#4841).
 *
 * `GET /outbound?capability=<ns:name>&url=<public URL>`. The capability is a
 * library's manifest declaration, as its grant approved it
 * (install/outbound-capability.ts). It says what may be answered (`accept`),
 * how much (`maxBytes`), how often each target host may be asked
 * (`perHostPerMinute`), and who may ask (`access`).
 *
 * What it guarantees:
 * - **Only public addresses** (egress.ts): ports 80 and 443, at most 5
 *   redirects, each checked again, and 10 s a hop.
 * - **Only what the capability accepts**, sniffed from the body's first 4 KB
 *   rather than taken from the Content-Type, since servers mislabel feeds.
 * - **An inert answer:** `text/plain`, nosniff, a sandboxing CSP, an
 *   attachment. A hostile body opened in a tab runs nothing. The charset is
 *   passed on.
 * - **Only the site reads it:** no CORS header, so another origin's page cannot
 *   read the answer. A host's site reaches it same-origin, through a Hosting
 *   rewrite.
 * - **No record of what was read, or for whom:** no stored copy, and this code
 *   logs no address. The platform's request log for this function is excluded
 *   at the project's `_Default` sink, which the deploy makes and checks
 *   (scripts/sandbox-lib.js `ensureRequestLogExclusion`).
 *
 * The per-host limit is counted in each instance's memory, not stored, so the
 * host's address is never written anywhere. A cold instance starts a fresh
 * count, so the limit holds per instance, not across them.
 */
import type { Handler, HttpResponse } from './http'
import { dataStore, type DataStore } from './datastore'
import { checkRateLimit, getUserRoles } from './utilities'
import { fail, noStore, notFound, oneAnswerIfUnsigned } from './errors'
import { EgressRefused, fetchPublic, HeadRefused, readCappedBytes, type FetchPublicOptions } from './egress'
import { isOutboundRead, outboundProblems, refusedUrl, type OutboundFormat, type OutboundRead } from './install/outbound-capability'
import { compileVisibility } from './install/compile'
import { parseCollection } from './collections/namespace'
import type { Grant } from './install/apply'
import type { UserRoles } from './collections/roles'
import { log } from './log'

export const OUTBOUND_PORTS = [80, 443] as const
export const OUTBOUND_MAX_REDIRECTS = 5
export const OUTBOUND_HOP_TIMEOUT_MS = 10_000
const SNIFF_BYTES = 4096

/** How long an instance trusts a grant it read; an install takes effect within this. */
const CAPABILITY_TTL_MS = 30_000

/**
 * Every response, refusals included: a body from somewhere else must never be
 * rendered or run, and must not tell the next site where the reader came from.
 */
export const OUTBOUND_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Referrer-Policy': 'no-referrer',
}

// --- the capability --------------------------------------------------------

type Cached = { at: number; cap: OutboundRead | null }
const capabilities = new Map<string, Cached>()

/** Forget every grant this instance read (tests; a new datastore). */
export const forgetOutboundCapabilities = (): void => capabilities.clear()

/**
 * The installed `outbound` capability called `name`, as its grant approved it,
 * or null. A grant that is revoked, or a declaration that would not pass the
 * install check today (a record written some other way, say), grants nothing.
 */
export async function installedOutbound(
  name: string,
  store: Pick<DataStore, 'get'>,
  now: number = Date.now()
): Promise<OutboundRead | null> {
  const parsed = parseCollection(name)
  if (parsed instanceof Error || !parsed.namespace) return null
  const cached = capabilities.get(name)
  if (cached && now - cached.at < CAPABILITY_TTL_MS) return cached.cap
  const doc = await store.get(`grant/${parsed.namespace}`)
  const grant = doc.exists ? (doc.data as unknown as Grant) : null
  const live = grant && (grant.status === 'active' || grant.status === 'pending')
  const declared = live ? grant.capabilities?.[name] : undefined
  const cap =
    isOutboundRead(declared) && outboundProblems(declared as unknown as Record<string, unknown>, name).length === 0
      ? declared
      : null
  capabilities.set(name, { at: now, cap })
  return cap
}

/**
 * Whether the capability's access rules admit this caller with these
 * arguments. `public` is everyone's. A rule's `use` is "ALL" or a `visible`
 * condition on the arguments; argument projection (`project`) is not enforced
 * here, so a rule that relies on it admits no one.
 */
export function admits(cap: OutboundRead, who: UserRoles | null, args: { url: string; host: string }): boolean {
  const held = new Set<string>(['public', ...(who?.roles ?? [])])
  return (cap.access ?? []).some(({ role, use }) => {
    if (!held.has(role)) return false
    if (use === 'ALL') return true
    if (!use || typeof use !== 'object' || use.project !== undefined || use.visible === undefined) return false
    return compileVisibility(use.visible)(args, who)
  })
}

// --- the per-host limit ----------------------------------------------------

const hostWindows = new Map<string, { start: number; count: number }>()

/** Counts one fetch of `host` for `capability`; true when that is over the minute's limit. */
export function hostOverLimit(capability: string, host: string, perMinute: number, now: number = Date.now()): boolean {
  if (hostWindows.size > 10_000) {
    for (const [key, w] of hostWindows) if (now - w.start >= 60_000) hostWindows.delete(key)
  }
  const key = `${capability}\n${host}`
  const window = hostWindows.get(key)
  if (!window || now - window.start >= 60_000) {
    hostWindows.set(key, { start: now, count: 1 })
    return false
  }
  window.count++
  return window.count > perMinute
}

export const forgetOutboundLimits = (): void => hostWindows.clear()

/** Why a redirect to `next` is refused under `cap`, or null. */
export function hopRefusal(capability: string, cap: OutboundRead, who: UserRoles | null, next: URL, at: number): string | null {
  const host = next.hostname.toLowerCase()
  if (cap.host && host !== cap.host) return `a redirect left ${cap.host}, the only host this capability reads`
  if (!admits(cap, who, { url: next.toString(), host })) return 'a redirect went where this capability does not admit you'
  const refused = refusedUrl(cap.refuse, next)
  if (refused) return refused
  if (hostOverLimit(capability, host, cap.perHostPerMinute, at)) return 'a redirect went to a host asked too often this minute'
  return null
}

// --- reading the body ------------------------------------------------------

/** The body's first bytes as text, decoded as its byte-order mark says. */
function headText(body: Buffer): string {
  const head = body.subarray(0, SNIFF_BYTES)
  if (head[0] === 0xff && head[1] === 0xfe) return head.subarray(2).toString('utf16le')
  if (head[0] === 0xfe && head[1] === 0xff) return Buffer.from(head.subarray(2)).swap16().toString('utf16le')
  const text = head.toString('latin1')
  return text.startsWith('ï»¿') ? text.slice(3) : text
}

/**
 * The feed format a body is, from its root element: `<rss>` or RSS 1.0's
 * `<rdf:RDF>` is rss, `<feed>` is atom. Declarations, processing
 * instructions, comments and a DOCTYPE may come first. Null for anything else,
 * including a root element that is not within the first 4 KB.
 */
export function sniffFeed(body: Buffer): OutboundFormat | null {
  let text = headText(body)
  for (;;) {
    text = text.replace(/^\s+/, '')
    let end = -1
    if (text.startsWith('<?')) end = text.indexOf('?>') + 2
    else if (text.startsWith('<!--')) end = text.indexOf('-->') + 3
    else if (/^<!DOCTYPE/i.test(text)) {
      const subset = text.indexOf('[')
      const close = text.indexOf('>')
      end = subset !== -1 && subset < close ? text.indexOf(']>', subset) + 2 : close + 1
    } else break
    if (end <= 1) return null
    text = text.slice(end)
  }
  const root = /^<(?:([A-Za-z_][\w.-]*):)?([A-Za-z_][\w.-]*)[\s/>]/.exec(text)
  if (!root) return null
  const [, prefix, local] = root
  if (local === 'rss' && !prefix) return 'rss'
  if (local === 'RDF' && prefix === 'rdf') return 'rss'
  if (local === 'feed') return 'atom'
  return null
}

const CHARSET = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,39}$/

/**
 * The body's charset, in the order RFC 7303 gives for XML: a byte-order mark,
 * then the Content-Type's charset, then the XML declaration's encoding. Null
 * when none says, or what one says is not a plain charset name.
 */
export function charsetOf(contentType: string | null, body: Buffer): string | null {
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return 'utf-8'
  if (body[0] === 0xff && body[1] === 0xfe) return 'utf-16le'
  if (body[0] === 0xfe && body[1] === 0xff) return 'utf-16be'
  const fromHeader = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType ?? '')?.[1]
  const fromDeclaration = /^\s*<\?xml[^>]*?\bencoding\s*=\s*["']([^"']+)["']/.exec(body.subarray(0, 200).toString('latin1'))?.[1]
  const charset = fromHeader ?? fromDeclaration ?? null
  return charset && CHARSET.test(charset) ? charset.toLowerCase() : null
}

// --- the endpoint ----------------------------------------------------------

export interface OutboundDeps {
  store: Pick<DataStore, 'get'>
  /** Tests point these at stubs; deployed, the system resolver and `fetch`. */
  fetchOptions?: Pick<FetchPublicOptions, 'lookup' | 'fetch'>
  /** Who is calling; deployed, the host's role resolution. */
  roles?: (req: Parameters<Handler>[0]) => Promise<UserRoles>
  now?: () => number
}

const timedOut = (e: unknown) => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')

export function outboundHandler(deps: OutboundDeps): Handler {
  const now = deps.now ?? Date.now
  return async (req, res: HttpResponse) => {
    noStore(res)
    res.set(OUTBOUND_HEADERS)
    if (req.method !== 'GET') {
      // The deploy check knows this function by this answer: it sends no CORS
      // header, which is how it tells every other endpoint's code from Google's.
      res.set('Allow', 'GET')
      fail(res, 405, 'refused', 'GET only')
      return
    }
    if (checkRateLimit(req, res)) return
    const who = await (deps.roles ?? getUserRoles)(req)
    // D35 (#5065): an unsigned caller's every failure below is the one 404,
    // whatever it was. A signed-in caller gets what it can act on.
    oneAnswerIfUnsigned(res, who)

    const { capability, url } = req.query
    if (typeof capability !== 'string' || typeof url !== 'string') {
      fail(res, 400, 'bad-request', 'one capability and one url')
      return
    }
    let target: URL
    try {
      target = new URL(url)
    } catch {
      fail(res, 400, 'bad-request', 'url is not a URL')
      return
    }
    const cap = await installedOutbound(capability, deps.store, now())
    // Missing and not-for-you look the same, so the answer doesn't say which
    // capabilities a host has.
    if (!cap) {
      notFound(res)
      return
    }
    const read = await readThroughCapability({ capability, cap, who, target, now, fetchOptions: deps.fetchOptions })
    if (!read.ok) {
      if (read.status === 404) {
        notFound(res)
        return
      }
      if (read.status === 429) res.set('Retry-After', '60')
      const told = outboundRefusal(read)
      if (told.message !== read.message) log.info(`outbound: a read through ${capability} was refused (${read.status} ${read.error})`)
      fail(res, told.status, told.error as never, told.message)
      return
    }
    const charset = charsetOf(read.contentType, read.body)
    res.set('Content-Type', `text/plain${charset ? `; charset=${charset}` : ''}`)
    res.set('Content-Disposition', 'attachment')
    // A CDN may keep it only when anyone at all could have had it; an answer
    // that took the caller's role stays in the caller's browser.
    res.set('Cache-Control', read.anyoneCould ? 'public, max-age=300, s-maxage=900' : 'private, max-age=300')
    res.status(200).send(read.body)
  }
}

/**
 * What /outbound tells a signed-in caller about a refused read (D35, #5065).
 * A 403 is a rule refusing (the capability's host pin, what its declaration
 * refuses, or the egress check), and a 413 carries the capability's limit:
 * their own words would say which rule it was, so each is one sentence.
 * The rest are about the feed or its server, which the caller can act on.
 * (Unsigned callers get the one 404 for all of them.)
 */
export function outboundRefusal(read: { status: number; error: string; message: string }): { status: number; error: string; message: string } {
  if (read.status === 403) return { status: 403, error: 'refused', message: "that URL can't be read here" }
  if (read.status === 413) return { status: 413, error: 'too-large', message: 'the feed is too large' }
  return read
}

// --- reading through a capability ------------------------------------------

/** What reading a URL through a capability came to: the body, or the refusal /outbound answers. */
export type CapabilityRead =
  | {
      ok: true
      body: Buffer
      format: OutboundFormat
      contentType: string | null
      /** Would the capability have admitted anyone at all? (Only then may a CDN keep it.) */
      anyoneCould: boolean
    }
  | { ok: false; status: 403 | 404 | 413 | 415 | 429 | 502 | 504; error: string; message: string }

/**
 * Read `target` through the capability `cap` (called `capability`) for `who`:
 * every check /outbound makes, in its order, and the body. /outbound answers
 * with it, and so does a procedure's `feedItem` (D32), so the two cannot
 * differ in what they will read.
 *
 * `maxBytes` lowers the capability's own limit, and the timeouts shorten its
 * hops, for a caller that must answer sooner; neither can raise them.
 */
export async function readThroughCapability(input: {
  capability: string
  cap: OutboundRead
  who: UserRoles | null
  target: URL
  now?: () => number
  fetchOptions?: Pick<FetchPublicOptions, 'lookup' | 'fetch'>
  maxBytes?: number
  hopTimeoutMs?: number
  timeoutMs?: number
}): Promise<CapabilityRead> {
  const { capability, cap, who, target } = input
  const now = input.now ?? Date.now
  const host = target.hostname.toLowerCase()
  // The parsed URL, as every later hop and the fetch itself see it (0.7.0 re-review m4).
  const href = target.href
  const refusal = (status: 403 | 404 | 413 | 415 | 429 | 502 | 504, error: string, message: string): CapabilityRead => ({ ok: false, status, error, message })
  if (!admits(cap, who, { url: href, host })) return refusal(404, 'not-found', 'not found')
  if (cap.host && host !== cap.host) return refusal(403, 'forbidden', `this capability reads only ${cap.host}`)
  // What the declaration says is never fetched (#4872), before the host is
  // asked anything; fetchPublic checks every redirect against it again.
  const refused = refusedUrl(cap.refuse, target)
  if (refused) return refusal(403, 'refused', refused)
  if (hostOverLimit(capability, host, cap.perHostPerMinute, now())) {
    return refusal(429, 'rate-limited', 'that host has been asked too often this minute; retry later')
  }

  const maxBytes = Math.min(cap.maxBytes, input.maxBytes ?? cap.maxBytes)
  const hopTimeoutMs = Math.min(OUTBOUND_HOP_TIMEOUT_MS, input.hopTimeoutMs ?? OUTBOUND_HOP_TIMEOUT_MS)
  const timeoutMs = Math.min((OUTBOUND_MAX_REDIRECTS + 1) * OUTBOUND_HOP_TIMEOUT_MS, input.timeoutMs ?? Infinity)
  let upstream: Response
  let body: Buffer
  try {
    upstream = await fetchPublic(href, {
      ...input.fetchOptions,
      ports: OUTBOUND_PORTS,
      // Every redirect answers to the same rules as the URL asked for: the
      // host pin, the access rules (with the hop's own url and host), what
      // the declaration refuses, and the per-host limit (0.7.0 review M2).
      // Hop 0 was checked above, with answers of its own.
      hopPolicy: (next, hop) => (hop === 0 ? null : hopRefusal(capability, cap, who, next, now())),
      maxRedirects: OUTBOUND_MAX_REDIRECTS,
      hopTimeoutMs,
      timeoutMs,
    })
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined)
      return refusal(502, 'refused', `the server answered ${upstream.status}`)
    }
    // Judged on its first 4 KB, before the rest is read (#4880).
    body = await readCappedBytes(upstream, maxBytes, {
      head: { bytes: SNIFF_BYTES, accept: (head) => cap.accept.includes(sniffFeed(head) as OutboundFormat) },
    })
  } catch (e) {
    if (e instanceof HeadRefused) return refusal(415, 'unsupported-type', `not ${cap.accept.join(' or ')}`)
    if (e instanceof EgressRefused) {
      const tooLarge = e.message.startsWith('the response is larger')
      return tooLarge ? refusal(413, 'too-large', e.message) : refusal(403, 'refused', e.message)
    }
    if (timedOut(e)) return refusal(504, 'refused', 'the server did not answer in time')
    // The error's message can carry the address, so only its kind is logged.
    log.error(`outbound: fetch failed (${e instanceof Error ? e.name : typeof e})`)
    return refusal(502, 'refused', 'the server could not be reached')
  }

  const format = sniffFeed(body)
  if (!format || !cap.accept.includes(format)) return refusal(415, 'unsupported-type', `not ${cap.accept.join(' or ')}`)
  return { ok: true, body, format, contentType: upstream.headers.get('content-type'), anyoneCould: admits(cap, null, { url: href, host }) }
}

export const handleOutbound: Handler = outboundHandler({ store: dataStore })
