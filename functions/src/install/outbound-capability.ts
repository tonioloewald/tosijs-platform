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

export interface OutboundRead {
  kind: 'outbound'
  accept: OutboundFormat[]
  maxBytes: number
  /** Fetches of one target host per minute, so the host can't be used to flood it. */
  perHostPerMinute: number
  /** Only this host (exactly), when given; otherwise any public one. */
  host?: string
  access?: CapabilityAccessRule[]
}

/** An outbound declaration the endpoint enforces: one that says what it reads. */
export const isOutboundRead = (cap: unknown): cap is OutboundRead =>
  !!cap && typeof cap === 'object' && (cap as { kind?: unknown }).kind === 'outbound' && (cap as { accept?: unknown }).accept !== undefined

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

const wholeIn = (value: unknown, min: number, max: number) =>
  Number.isInteger(value) && (value as number) >= min && (value as number) <= max

/** Why an outbound declaration can't be installed as written; [] when it can (or is inert). */
export function outboundProblems(cap: Record<string, unknown>, where: string): string[] {
  if (cap.accept === undefined) return []
  const problems: string[] = []
  const { accept, maxBytes, perHostPerMinute, host } = cap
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
  return problems
}
