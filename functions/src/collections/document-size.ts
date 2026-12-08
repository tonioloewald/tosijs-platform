/**
 * How big a document is, as Firestore counts it, and the 1 MiB ceiling every
 * store enforces (#5052).
 *
 * Firestore refuses a document over 1 MiB. Before this, nothing checked first:
 * the write reached Firestore, failed with INVALID_ARGUMENT and the caller saw
 * a 500, while SQLite and MemoryStore stored any size, so a test or a local
 * host passed what production refused. Now the write pipeline refuses an
 * oversized document with a 413 before any store sees it, and every store
 * throws `DocumentTooLarge` for one that slips past (a platform writer, a
 * merge), Firestore's own refusal included.
 *
 * The rules are Firestore's storage-size calculation
 * (https://firebase.google.com/docs/firestore/storage-size): a string is its
 * UTF-8 bytes plus one; a number, a date or a timestamp eight; a boolean or
 * null one; bytes their length; a geopoint sixteen; an array the sum of its
 * values; a map its field names plus their values; a reference its document
 * name. A document is its name, plus its fields, plus 32. A document name is
 * each collection and document id as a string, plus 16. And no one string or
 * bytes value may be over 1 MiB less 89 bytes (`MAX_VALUE_BYTES`).
 */
import { physicalPath } from './namespace.js'

/** Firestore's maximum document size: 1 MiB. */
export const MAX_DOCUMENT_BYTES = 1_048_576

/**
 * Firestore's maximum size of one value: 1 MiB less 89 bytes. It binds a
 * string's (or bytes') own length, at any depth, not a map or an array as a
 * whole: the emulator stores a 1,048,487-byte string and refuses one byte
 * more, nested or not, and stores a map of two half-megabyte strings.
 */
export const MAX_VALUE_BYTES = 1_048_487

const utf8 = new TextEncoder()

/** A string as Firestore counts it: its UTF-8 bytes plus one. */
export const stringBytes = (s: string): number => utf8.encode(s).length + 1

/** A document name: each collection and document id, plus 16 (the physical path, as stored). */
export function documentNameBytes(path: string): number {
  if (!path) return 16
  return physicalPath(path)
    .split('/')
    .reduce((sum, part) => sum + stringBytes(part), 16)
}

const isTimestampLike = (v: object): boolean =>
  typeof (v as { toMillis?: unknown }).toMillis === 'function' &&
  typeof (v as { seconds?: unknown }).seconds === 'number'

const isGeoPointLike = (v: object): boolean =>
  typeof (v as { latitude?: unknown }).latitude === 'number' &&
  typeof (v as { longitude?: unknown }).longitude === 'number' &&
  typeof (v as { isEqual?: unknown }).isEqual === 'function'

const isReferenceLike = (v: object): boolean =>
  typeof (v as { path?: unknown }).path === 'string' &&
  typeof (v as { firestore?: unknown }).firestore === 'object'

/** One value as Firestore counts it. `undefined` is dropped, so it counts nothing. */
export function valueBytes(v: unknown): number {
  if (v === undefined) return 0
  if (v === null || typeof v === 'boolean') return 1
  if (typeof v === 'number' || typeof v === 'bigint') return 8
  if (typeof v === 'string') return stringBytes(v)
  if (typeof v !== 'object') return 0
  if (v instanceof Date) return 8
  if (v instanceof Uint8Array) return v.byteLength
  if (Array.isArray(v)) return v.reduce((sum: number, item) => sum + valueBytes(item), 0)
  if (isTimestampLike(v)) return 8
  if (isGeoPointLike(v)) return 16
  if (isReferenceLike(v)) return documentNameBytes((v as { path: string }).path)
  return fieldsBytes(v as Record<string, unknown>)
}

/** A map's fields: each name as a string, plus its value. A field whose value is `undefined` is not stored. */
export function fieldsBytes(data: Record<string, unknown>): number {
  let sum = 0
  for (const [name, value] of Object.entries(data)) {
    if (value === undefined) continue
    sum += stringBytes(name) + valueBytes(value)
  }
  return sum
}

/** A whole document at `path`, as Firestore stores it. */
export function documentBytes(path: string, data: Record<string, unknown>): number {
  return documentNameBytes(path) + fieldsBytes(data) + 32
}

/** A document too big for the store. The write pipeline answers 413 for one; a store throws it. */
export class DocumentTooLarge extends Error {
  readonly code = 'document-too-large'
  constructor(
    readonly path: string,
    readonly bytes: number | null,
    readonly limit = MAX_DOCUMENT_BYTES,
    /** The field holding a value over `MAX_VALUE_BYTES`, when that is the problem. */
    readonly field?: string
  ) {
    super(
      field !== undefined
        ? `${path}: the value of "${field}" would be ${bytes} bytes, over the ${limit}-byte limit for one value`
        : bytes === null
          ? `${path} is over the ${limit}-byte document limit`
          : `${path} would be ${bytes} bytes, over the ${limit}-byte document limit`
    )
    this.name = 'DocumentTooLarge'
  }
}

const byteLength = (v: string | Uint8Array): number => (typeof v === 'string' ? utf8.encode(v).length : v.byteLength)

/** The first string or bytes value over `MAX_VALUE_BYTES`, at any depth, as [field path, bytes]. */
function oversizedValue(v: unknown, at: string): [string, number] | null {
  if (typeof v === 'string' || v instanceof Uint8Array) {
    // A string's UTF-8 length is at most 3 bytes a character: skip encoding the short ones.
    if (typeof v === 'string' && v.length * 3 <= MAX_VALUE_BYTES) return null
    const n = byteLength(v)
    return n > MAX_VALUE_BYTES ? [at, n] : null
  }
  if (v === null || typeof v !== 'object' || v instanceof Date) return null
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const found = oversizedValue(v[i], `${at}[${i}]`)
      if (found) return found
    }
    return null
  }
  for (const [name, inner] of Object.entries(v as Record<string, unknown>)) {
    const found = oversizedValue(inner, at ? `${at}.${name}` : name)
    if (found) return found
  }
  return null
}

/** The error for a value too big to store, at any depth, or null. A merge's own fields can be checked this way. */
export function valueTooLarge(path: string, data: Record<string, unknown>): DocumentTooLarge | null {
  const found = oversizedValue(data, '')
  return found ? new DocumentTooLarge(path, found[1], MAX_VALUE_BYTES, found[0]) : null
}

/**
 * The error for a document Firestore would refuse (over 1 MiB, or holding one
 * value over `MAX_VALUE_BYTES`), or null when it fits. `extraBytes` is what a
 * later step adds (a sequenced commit's `_seq`).
 */
export function tooLarge(path: string, data: Record<string, unknown>, extraBytes = 0): DocumentTooLarge | null {
  const tooBig = valueTooLarge(path, data)
  if (tooBig) return tooBig
  const bytes = documentBytes(path, data) + extraBytes
  return bytes > MAX_DOCUMENT_BYTES ? new DocumentTooLarge(path, bytes) : null
}

/** What a sequenced commit adds to a document after the pipeline: the `_seq` field's name and a number. */
export const SEQ_FIELD_BYTES = stringBytes('_seq') + 8

/** Throw `DocumentTooLarge` for a document Firestore would refuse. */
export function assertFits(path: string, data: Record<string, unknown>): void {
  const e = tooLarge(path, data)
  if (e) throw e
}

/** Throw `DocumentTooLarge` for a value too big to store (a merge's fields). */
export function assertValuesFit(path: string, data: Record<string, unknown>): void {
  const e = valueTooLarge(path, data)
  if (e) throw e
}

/**
 * Firestore's own refusal of an oversized document (INVALID_ARGUMENT, "exceeds
 * the maximum allowed size"), as `DocumentTooLarge`; anything else unchanged.
 * A merge write's final size is known only to Firestore, so its refusal is the
 * check there.
 */
export function asDocumentTooLarge(e: unknown, path = ''): unknown {
  if (e instanceof DocumentTooLarge) return e
  const err = e as { code?: unknown; message?: unknown } | null
  const message = typeof err?.message === 'string' ? err.message : ''
  const invalid = err?.code === 3 || err?.code === 'invalid-argument' || err?.code === 'INVALID_ARGUMENT'
  // Production's wording, and the emulator's ("maximum entity size is 1048576
  // bytes"; 'The value of property "p" is longer than 1048487 bytes').
  if (invalid && /maximum allowed size|maximum entity size|is longer than \d+ bytes|exceeds the maximum/i.test(message)) {
    return new DocumentTooLarge(path || 'a document', null)
  }
  return e
}

/** Is this a document-too-large error, from any store? */
export const isDocumentTooLarge = (e: unknown): e is DocumentTooLarge =>
  e instanceof DocumentTooLarge || (e as { code?: unknown } | null)?.code === 'document-too-large'
