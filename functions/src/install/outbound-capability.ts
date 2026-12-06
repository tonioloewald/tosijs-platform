/**
 * The `outbound` capability's READ form (#4841): what an installed library may
 * have the host fetch for anyone it names, and under which limits.
 *
 * A web app reading podcast feeds needs a server: most feed hosts send no CORS
 * header. Its manifest declares
 *
 *   "longtime:feeds": {
 *     "kind": "outbound",
 *     "accept": ["rss", "atom"],
 *     "maxBytes": 15000000,
 *     "perHostPerMinute": 120,
 *     "access": [{ "role": "public", "use": "ALL" }]
 *   }
 *
 * and the `outbound` endpoint fetches one public URL per call for whoever the
 * access rules admit (outbound.ts). It answers only a body that IS one of the
 * accepted formats, sniffed rather than trusted, and keeps no copy.
 *
 * `refuse` (optional, #4872) names what must never be fetched, as data: a
 * member-feed host (or any subdomain of it), a query parameter whose name
 * contains a word (case-insensitive), or a path segment. A match is refused
 * before any fetch, and again on every redirect hop:
 *
 *   "refuse": { "hosts": ["patreon.com"], "queryNames": ["token", "key"], "pathSegments": ["private"] }
 *
 * A URL carrying a user name or password is refused whatever the declaration
 * says (egress.ts).
 *
 * `accept` is what makes a declaration enforceable. Manifests could declare an
 * `outbound` capability before anything enforced one (a webhook's `host`, say).
 * Such a declaration has no `accept` and stays inert: it is accepted, grants
 * nothing, and the install response lists it as unenforced.
 *
 * This module has no imports beyond types, so the manifest validator can use it.
 */
import type { CapabilityAccessRule } from './manifest'

/** What a body may be. Closed: each is a format the endpoint can sniff. */
export const OUTBOUND_FORMATS = ['rss', 'atom'] as const
export type OutboundFormat = (typeof OUTBOUND_FORMATS)[number]

/** Under the 32 MB a Cloud Functions response may carry, with room to spare. */
export const OUTBOUND_MAX_BYTES = 20_000_000
export const OUTBOUND_MAX_PER_HOST_PER_MINUTE = 600
/** At most this many entries in each `refuse` list, each at most this long. */
export const OUTBOUND_REFUSE_MAX_ENTRIES = 100
export const OUTBOUND_REFUSE_MAX_LENGTH = 64

export interface OutboundRefuse {
  /** A host, or any subdomain of it. */
  hosts?: string[]
  /** A query parameter whose name contains one of these, case-insensitive. */
  queryNames?: string[]
  /** A path segment equal to one of these, case-insensitive. */
  pathSegments?: string[]
}

export interface OutboundRead {
  kind: 'outbound'
  accept: OutboundFormat[]
  maxBytes: number
  /** Fetches of one target host per minute, so the host can't be used to flood it. */
  perHostPerMinute: number
  /** Only this host (exactly), when given; otherwise any public one. */
  host?: string
  /** What is never fetched, whoever asks (#4872). */
  refuse?: OutboundRefuse
  access?: CapabilityAccessRule[]
}

/** An outbound declaration the endpoint enforces: one that says what it reads. */
export const isOutboundRead = (cap: unknown): cap is OutboundRead =>
  !!cap && typeof cap === 'object' && (cap as { kind?: unknown }).kind === 'outbound' && (cap as { accept?: unknown }).accept !== undefined

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

const REFUSE_ENTRY: Record<keyof OutboundRefuse, { test: (s: string) => boolean; expect: string }> = {
  hosts: { test: (s) => HOSTNAME.test(s), expect: 'lowercase host names (patreon.com)' },
  queryNames: { test: (s) => /^[a-z0-9_.-]+$/.test(s), expect: 'lowercase words (letters, digits, _ . -)' },
  pathSegments: { test: (s) => /^[a-z0-9_.~-]+$/.test(s), expect: 'lowercase path segments, without slashes' },
}

function refuseProblems(refuse: unknown, where: string): string[] {
  if (refuse === null || typeof refuse !== 'object' || Array.isArray(refuse)) {
    return [`${where}.refuse: an object with hosts, queryNames and/or pathSegments`]
  }
  const problems: string[] = []
  for (const [key, list] of Object.entries(refuse as Record<string, unknown>)) {
    const spec = REFUSE_ENTRY[key as keyof OutboundRefuse]
    if (!spec) {
      problems.push(`${where}.refuse.${key}: not understood (hosts, queryNames, pathSegments)`)
      continue
    }
    if (
      !Array.isArray(list) ||
      list.length === 0 ||
      list.length > OUTBOUND_REFUSE_MAX_ENTRIES ||
      new Set(list).size !== list.length ||
      !list.every((s) => typeof s === 'string' && s.length <= OUTBOUND_REFUSE_MAX_LENGTH && spec.test(s))
    ) {
      problems.push(`${where}.refuse.${key}: 1 to ${OUTBOUND_REFUSE_MAX_ENTRIES} distinct ${spec.expect}, each at most ${OUTBOUND_REFUSE_MAX_LENGTH} characters`)
    }
  }
  return problems
}

/** Why `url` is refused by `refuse`, or null. Says what kind of rule matched, not the value. */
export function refusedUrl(refuse: OutboundRefuse | undefined, url: URL): string | null {
  if (!refuse) return null
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (refuse.hosts?.some((h) => host === h || host.endsWith(`.${h}`))) return 'this capability refuses that host (a member feed)'
  if (refuse.queryNames) {
    for (const name of url.searchParams.keys()) {
      const lower = name.toLowerCase()
      if (refuse.queryNames.some((word) => lower.includes(word))) return 'this capability refuses a URL whose query looks like a credential'
    }
  }
  if (refuse.pathSegments) {
    // Decoded first and split again, so an encoded slash can't hide a segment,
    // and each segment's ;parameters dropped (0.7.0 re-review n2).
    let path: string
    try {
      path = decodeURIComponent(url.pathname)
    } catch {
      path = url.pathname
    }
    const segments = path.split('/').map((s) => s.split(';')[0].toLowerCase())
    if (segments.some((s) => refuse.pathSegments?.includes(s))) return 'this capability refuses that path (a private feed)'
  }
  return null
}

const READ_KEYS = ['kind', 'accept', 'maxBytes', 'perHostPerMinute', 'host', 'refuse', 'access', 'description']

const wholeIn = (value: unknown, min: number, max: number) =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max

/** Why an outbound declaration can't be installed as written; [] when it can (or is inert). */
export function outboundProblems(cap: Record<string, unknown>, where: string): string[] {
  if (cap.accept === undefined) return []
  const problems: string[] = []
  // Closed once it says what it reads: a misspelt `host` or `refuse` would
  // otherwise install as no pin and no refusal (0.7.0 review).
  for (const key of Object.keys(cap)) {
    if (!READ_KEYS.includes(key)) problems.push(`${where}.${key}: not a field of an outbound read (${READ_KEYS.join(', ')})`)
  }
  const { accept, maxBytes, perHostPerMinute, host, refuse } = cap
  if (
    !Array.isArray(accept) ||
    accept.length === 0 ||
    !accept.every((f) => (OUTBOUND_FORMATS as readonly unknown[]).includes(f)) ||
    new Set(accept).size !== accept.length
  ) {
    problems.push(`${where}.accept: a non-empty list of distinct formats from ${OUTBOUND_FORMATS.join(', ')}`)
  }
  if (!wholeIn(maxBytes, 1, OUTBOUND_MAX_BYTES)) {
    problems.push(`${where}.maxBytes: required, a whole number from 1 to ${OUTBOUND_MAX_BYTES}`)
  }
  if (!wholeIn(perHostPerMinute, 1, OUTBOUND_MAX_PER_HOST_PER_MINUTE)) {
    problems.push(`${where}.perHostPerMinute: required, a whole number from 1 to ${OUTBOUND_MAX_PER_HOST_PER_MINUTE}`)
  }
  if (host !== undefined && (typeof host !== 'string' || !HOSTNAME.test(host))) {
    problems.push(`${where}.host: a lowercase host name (example.com), or absent for any public host`)
  }
  if (refuse !== undefined) problems.push(...refuseProblems(refuse, where))
  return problems
}
