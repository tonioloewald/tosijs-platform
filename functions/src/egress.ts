/**
 * Outbound requests to a URL a caller chose: only to public addresses.
 *
 * An endpoint that fetches a caller's URL runs inside the host's network, so
 * without a check it is a way in: to loopback services, the private network,
 * and the cloud metadata server (169.254.169.254). That is server-side
 * request forgery. `/cachedQuery` was exactly that: anonymous, any `http(s)`
 * URL, redirects followed (0.4.0 review M2).
 *
 * The rule: every address the host name resolves to must be public, and each
 * redirect hop is checked again, since a public URL can redirect to a private
 * one. "Public" is an allowlist reading: IPv4 outside the special-purpose
 * ranges, IPv6 only in global unicast (2000::/3), with an embedded IPv4
 * (mapped, NAT64) judged as that IPv4.
 *
 * **The connection goes to the address that was checked** (#4881). `fetch`
 * resolves the name again to connect, so a name with a near-zero TTL that
 * answers public, then private (DNS rebinding), used to pass between the
 * check and the connection. `pinnedFetch` connects through Node's
 * `http(s).request` with a `lookup` that answers only the checked address,
 * keeping the host name for TLS (SNI and the certificate check) and the Host
 * header.
 */
import { lookup as dnsLookup } from 'dns/promises'
import { isIP } from 'net'
import { request as httpRequest, type IncomingMessage } from 'http'
import { request as httpsRequest } from 'https'
import { PassThrough, Readable, pipeline } from 'stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'zlib'

type Range = [base: number, bits: number]

export const ipv4ToInt = (ip: string): number =>
  ip.split('.').reduce((n, part) => n * 256 + Number(part), 0)

const cidr = (base: string, bits: number): Range => [ipv4ToInt(base), bits]

/** IANA's special-purpose IPv4 ranges: none of them is a public destination. */
const NON_PUBLIC_V4: Range[] = [
  cidr('0.0.0.0', 8), // "this network"
  cidr('10.0.0.0', 8), // private
  cidr('100.64.0.0', 10), // carrier-grade NAT
  cidr('127.0.0.0', 8), // loopback
  cidr('169.254.0.0', 16), // link-local, including the metadata server
  cidr('172.16.0.0', 12), // private
  cidr('192.0.0.0', 24), // IETF protocol assignments
  cidr('192.0.2.0', 24), // documentation
  cidr('192.88.99.0', 24), // 6to4 relay anycast
  cidr('192.168.0.0', 16), // private
  cidr('198.18.0.0', 15), // benchmarking
  cidr('198.51.100.0', 24), // documentation
  cidr('203.0.113.0', 24), // documentation
  cidr('224.0.0.0', 4), // multicast
  cidr('240.0.0.0', 4), // reserved, and the broadcast address
]

const inRange = (n: number, [base, bits]: Range) => {
  const size = 2 ** (32 - bits)
  return n >= base && n < base + size
}

function isPublicV4(ip: string): boolean {
  const parts = ip.split('.')
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return false
  const n = ipv4ToInt(ip)
  return !NON_PUBLIC_V4.some((r) => inRange(n, r))
}

/** The eight 16-bit groups of an IPv6 address, or null if it is not one. */
export function ipv6Groups(ip: string): number[] | null {
  let text = ip.split('%')[0].toLowerCase() // drop a zone id
  // A trailing dotted quad (::ffff:1.2.3.4) is the last two groups.
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(text)
  if (quad) {
    if (quad[1].split('.').some((p) => p.length > 3 || Number(p) > 255)) return null
    const n = ipv4ToInt(quad[1])
    text = text.slice(0, -quad[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] ? halves[0].split(':') : []
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.map((g) => parseInt(g, 16))
}

const embeddedV4 = (g: number[]) =>
  `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`

function isPublicV6(ip: string): boolean {
  const g = ipv6Groups(ip)
  if (!g) return false
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) reach an IPv4.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return isPublicV4(embeddedV4(g))
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPublicV4(embeddedV4(g))
  // Global unicast only (2000::/3), less documentation, Teredo and 6to4,
  // which tunnel to an address this check cannot see.
  if ((g[0] & 0xe000) !== 0x2000) return false
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return false
  if (g[0] === 0x2002) return false
  return true
}

/** Whether a resolved address is somewhere a caller's URL may send the host. */
export function isPublicAddress(ip: string): boolean {
  const version = isIP(ip.split('%')[0])
  if (version === 4) return isPublicV4(ip)
  if (version === 6) return isPublicV6(ip)
  return false
}

export type Lookup = (host: string) => Promise<string[]>

const systemLookup: Lookup = async (host) =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address)

/**
 * Why `url` may not be fetched, or null if it may: it must be http(s), and
 * every address its host resolves to must be public.
 */
export async function publicUrlProblem(
  url: string,
  lookup: Lookup = systemLookup,
  { ports }: { ports?: readonly number[] } = {}
): Promise<string | null> {
  const checked = await checkPublicUrl(url, lookup, { ports })
  return 'problem' in checked ? checked.problem : null
}

/** `publicUrlProblem`, and on success the checked address to connect to. */
export async function checkPublicUrl(
  url: string,
  lookup: Lookup = systemLookup,
  { ports }: { ports?: readonly number[] } = {}
): Promise<{ problem: string } | { address: string }> {
  const problem = (why: string) => ({ problem: why })
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return problem('not a URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return problem('only http and https URLs')
  if (parsed.username || parsed.password) return problem('no credentials in the URL')
  if (ports) {
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    if (!ports.includes(port)) return problem(`only ports ${ports.join(' and ')}`)
  }
  // The URL parser has already normalised numeric hosts (2130706433, 0x7f.1).
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  let addresses: string[]
  try {
    addresses = isIP(host) ? [host] : await lookup(host)
  } catch {
    return problem(`${host} does not resolve`)
  }
  if (!addresses.length) return problem(`${host} does not resolve`)
  if (!addresses.every(isPublicAddress)) return problem(`${host} is not a public address`)
  return { address: addresses[0] }
}

/** What a caller-chosen fetch is told about the address it must connect to. */
export type PinnedFetch = (url: string, init: { redirect: 'manual'; signal: AbortSignal }, address: string) => Promise<Response>

const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

/**
 * A response's body, decoded as its Content-Encoding says (gzip, deflate, br),
 * as a stream that FAILS when the response does (0.8.0 review F1).
 *
 * `.pipe()` passed on neither errors nor destruction: a body that reset or
 * stalled left the decoder open forever, so a read hung past every timeout,
 * and a cancelled read left the socket open. `pipeline` carries both, either
 * way. And when the request's signal fires (its timeout), the stream fails
 * with the signal's reason, not the socket's "aborted", so callers see a
 * timeout as a timeout.
 */
function decoded(res: IncomingMessage, signal: AbortSignal): Readable {
  const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase()
  const out =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? createGunzip()
      : encoding === 'deflate'
        ? createInflate()
        : encoding === 'br'
          ? createBrotliDecompress()
          : new PassThrough()
  const onAbort = () => out.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
  signal.addEventListener('abort', onAbort, { once: true })
  out.once('close', () => signal.removeEventListener('abort', onAbort))
  pipeline(res, out, () => undefined)
  return out
}

/**
 * GET `url`, connecting only to `address` (#4881): the request's own lookup
 * answers that address and nothing else, so the name is never resolved again
 * between the check and the connection. The URL's host name still names the
 * server for TLS and in the Host header. Redirects are not followed; the
 * caller decides each hop.
 */
export const pinnedFetch: PinnedFetch = (url, init, address) =>
  new Promise<Response>((resolve, reject) => {
    const u = new URL(url)
    const family = isIP(address) === 6 ? 6 : 4
    const request = u.protocol === 'https:' ? httpsRequest : httpRequest
    const req = request(
      u,
      {
        method: 'GET',
        signal: init.signal,
        headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate, br', 'user-agent': 'tosijs-platform' },
        lookup: (_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
          if (options?.all) callback(null, [{ address, family }])
          else callback(null, address, family)
        },
      } as never,
      (res) => {
        const headers = new Headers()
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue
          // The body is handed on decoded, so its length and encoding no longer apply.
          if (name === 'content-encoding' || (name === 'content-length' && res.headers['content-encoding'])) continue
          for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v)
        }
        const status = res.statusCode ?? 502
        if (NULL_BODY_STATUS.has(status)) {
          res.resume()
          resolve(new Response(null, { status, headers }))
          return
        }
        const body = Readable.toWeb(decoded(res, init.signal)) as unknown as ReadableStream<Uint8Array>
        resolve(new Response(body, { status, headers }))
      }
    )
    req.on('error', reject)
    req.end()
  })

export interface FetchPublicOptions {
  lookup?: Lookup
  /** Defaults to `pinnedFetch`: connects only to the address the check approved (#4881). */
  fetch?: PinnedFetch
  maxRedirects?: number
  /** For the whole call, every hop included. */
  timeoutMs?: number
  /** For each hop, its body included (a hop's body is read under its signal). */
  hopTimeoutMs?: number
  /** The only ports a URL or a redirect may name (default: any). */
  ports?: readonly number[]
  /**
   * The caller's own policy for each URL fetched: the first (`hop` 0) and
   * every redirect. Why it is refused, or null. Called after the public-address
   * check, before the fetch, so a refused hop is never asked.
   */
  hopPolicy?: (url: URL, hop: number) => string | null
}

export class EgressRefused extends Error {}

/**
 * `fetch(url)` for a caller-chosen URL: refused (`EgressRefused`) unless the
 * URL, and every redirect it leads to, is a public address.
 */
export async function fetchPublic(url: string, options: FetchPublicOptions = {}): Promise<Response> {
  const { lookup = systemLookup, fetch: fetchImpl = pinnedFetch, maxRedirects = 3, timeoutMs = 15_000, hopTimeoutMs, ports, hopPolicy } = options
  const total = AbortSignal.timeout(timeoutMs)
  let current = url
  for (let hop = 0; ; hop++) {
    const checked = await checkPublicUrl(current, lookup, { ports })
    if ('problem' in checked) throw new EgressRefused(checked.problem)
    const refused = hopPolicy?.(new URL(current), hop)
    if (refused) throw new EgressRefused(refused)
    const signal = hopTimeoutMs ? AbortSignal.any([total, AbortSignal.timeout(hopTimeoutMs)]) : total
    const response = await fetchImpl(current, { redirect: 'manual', signal }, checked.address)
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) return response
    if (hop >= maxRedirects) throw new EgressRefused(`more than ${maxRedirects} redirects`)
    current = new URL(location, current).toString()
  }
}

/**
 * A response's body, refused once it passes `maxBytes`, without reading the
 * rest into memory.
 */
export async function readCapped(response: Response, maxBytes: number): Promise<string> {
  return (await readCappedBytes(response, maxBytes)).toString('utf8')
}

/** `readCapped`, as bytes: for a body whose charset is not this module's to decide. */
export async function readCappedBytes(
  response: Response,
  maxBytes: number,
  { head }: { head?: { bytes: number; accept: (head: Buffer) => boolean } } = {}
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? 0)
  if (declared > maxBytes) throw new EgressRefused(`the response is larger than ${maxBytes} bytes`)
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let judged = !head
  // The head, judged as soon as it is in: a body that isn't wanted is
  // cancelled after its first bytes, not read to the cap first (#4880).
  const judge = async () => {
    judged = true
    if (head && !head.accept(Buffer.concat(chunks).subarray(0, head.bytes))) {
      await reader.cancel()
      throw new HeadRefused()
    }
  }
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new EgressRefused(`the response is larger than ${maxBytes} bytes`)
    }
    chunks.push(value)
    if (!judged && head && total >= head.bytes) await judge()
  }
  if (!judged) await judge()
  return Buffer.concat(chunks)
}

/** A body whose first bytes the caller did not accept; the rest was never read. */
export class HeadRefused extends EgressRefused {
  constructor() {
    super('the body is not what was asked for')
  }
}
