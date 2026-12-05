/**
 * Address ranges as sorted intervals, for asking "is this address in that
 * set" cheaply (a binary search), and the per-client key a rate limit counts.
 *
 * Built on egress.ts's parsers. BigInt through `BigInt()`, not `0n` literals:
 * functions/ targets ES2017.
 */
import { isIP } from 'net'
import { ipv4ToInt, ipv6Groups } from './egress'

export type Family = 4 | 6
/** Inclusive [first, last] addresses of one family. */
export type Interval = [first: bigint, last: bigint]
export interface RangeSet {
  4: Interval[]
  6: Interval[]
}

const ZERO = BigInt(0)
const ONE = BigInt(1)
const WIDTH: Record<Family, number> = { 4: 32, 6: 128 }

/** An address as a number and its family, or null. IPv4-mapped IPv6 is IPv4. */
export function parseAddress(ip: string): { family: Family; value: bigint } | null {
  const text = ip.trim()
  // Decided before any parsing: this reads raw header text, and egress.ts's
  // IPv6 parser runs a regex that is slow on long digit runs (0.5.0 re-review).
  if (text.length > 64) return null
  const kind = isIP(text.split('%')[0])
  if (kind === 4) return { family: 4, value: BigInt(ipv4ToInt(text)) }
  if (kind !== 6) return null
  const groups = ipv6Groups(text)
  if (!groups) return null
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return { family: 4, value: BigInt(groups[6] * 65536 + groups[7]) }
  }
  return { family: 6, value: groups.reduce((n, g) => (n << BigInt(16)) | BigInt(g), ZERO) }
}

/** `a.b.c.d/n` or `x::/n` as an interval, or null. */
export function parsePrefix(cidr: string): { family: Family; interval: Interval } | null {
  const [base, bitsText] = cidr.split('/')
  const address = parseAddress(base)
  const bits = Number(bitsText)
  if (!address || !Number.isInteger(bits) || bits < 0 || bits > WIDTH[address.family]) return null
  const host = (ONE << BigInt(WIDTH[address.family] - bits)) - ONE
  const first = address.value & ~host
  return { family: address.family, interval: [first, first | host] }
}

/** Sorted, merged: overlapping and adjacent intervals become one. */
export function normalise(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const out: Interval[] = []
  for (const [first, last] of sorted) {
    const prev = out[out.length - 1]
    if (prev && first <= prev[1] + ONE) {
      if (last > prev[1]) prev[1] = last
    } else out.push([first, last])
  }
  return out
}

/** The prefixes as a RangeSet; a malformed one throws, since a set missing a range is wrong quietly. */
export function rangeSet(cidrs: string[]): RangeSet {
  const set: RangeSet = { 4: [], 6: [] }
  for (const cidr of cidrs) {
    const p = parsePrefix(cidr)
    if (!p) throw new Error(`not an address prefix: ${cidr}`)
    set[p.family].push(p.interval)
  }
  return { 4: normalise(set[4]), 6: normalise(set[6]) }
}

/** `from` with every address in `minus` removed. Both normalised. */
export function subtract(from: RangeSet, minus: RangeSet): RangeSet {
  const one = (keep: Interval[], cut: Interval[]): Interval[] => {
    const out: Interval[] = []
    for (const [first, last] of keep) {
      let start = first
      for (const [cf, cl] of cut) {
        if (cl < start || cf > last) continue
        if (cf > start) out.push([start, cf - ONE])
        start = cl + ONE
        if (start > last) break
      }
      if (start <= last) out.push([start, last])
    }
    return out
  }
  return { 4: one(from[4], minus[4]), 6: one(from[6], minus[6]) }
}

/** Whether `ip` falls in `set`. */
export function contains(set: RangeSet, ip: string): boolean {
  const address = parseAddress(ip)
  if (!address) return false
  const list = set[address.family]
  let lo = 0
  let hi = list.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const [first, last] = list[mid]
    if (address.value < first) hi = mid - 1
    else if (address.value > last) lo = mid + 1
    else return true
  }
  return false
}

/** An address as text: dotted for IPv4, eight full groups for IPv6. */
export function formatAddress(family: Family, value: bigint): string {
  if (family === 4) return [24, 16, 8, 0].map((s) => Number((value >> BigInt(s)) & BigInt(255))).join('.')
  const groups: string[] = []
  for (let i = 7; i >= 0; i--) groups.push(Number((value >> BigInt(i * 16)) & BigInt(0xffff)).toString(16))
  return groups.join(':')
}

/** A RangeSet as `first-last` strings, for a data file a person can read. */
export function rangeText(set: RangeSet): string[] {
  return ([4, 6] as const).flatMap((family) =>
    set[family].map(([first, last]) => `${formatAddress(family, first)}-${formatAddress(family, last)}`)
  )
}

/** The inverse of rangeText. */
export function rangeSetFromText(lines: string[]): RangeSet {
  const set: RangeSet = { 4: [], 6: [] }
  for (const line of lines) {
    const [a, b] = line.split('-').map(parseAddress)
    if (!a || !b || a.family !== b.family || a.value > b.value) throw new Error(`not an address range: ${line}`)
    set[a.family].push([a.value, b.value])
  }
  return { 4: normalise(set[4]), 6: normalise(set[6]) }
}

/**
 * The key a per-client limit counts: the address itself for IPv4, its /64 for
 * IPv6. One IPv6 subscriber holds a whole /64, so counting each address let
 * them rotate past the limit at will (0.5.0 review B1).
 */
export function clientKey(ip: string): string {
  const address = parseAddress(ip)
  if (!address) return ip
  if (address.family === 4) return formatAddress(4, address.value)
  const prefix = (address.value >> BigInt(64)) << BigInt(64)
  return `${formatAddress(6, prefix).replace(/(:0)+$/, '')}::/64`
}
