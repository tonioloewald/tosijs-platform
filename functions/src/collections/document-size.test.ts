/**
 * Firestore's storage-size rules, and the 1 MiB ceiling (#5052).
 *
 * Run: cd functions && bun test src/collections/document-size.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import {
  asDocumentTooLarge,
  documentBytes,
  documentNameBytes,
  DocumentTooLarge,
  isDocumentTooLarge,
  MAX_DOCUMENT_BYTES,
  MAX_VALUE_BYTES,
  refusalMessage,
  stringBytes,
  tooLarge,
  valueBytes,
} from './document-size'
import { GeoPoint, Timestamp } from 'firebase-admin/firestore'

/** A document at `path` that is exactly `bytes` as Firestore counts it, in two fields (no one value over its own limit). */
function documentOf(path: string, bytes: number): Record<string, unknown> {
  const base = { a: 'a'.repeat(600_000) }
  const overhead = documentBytes(path, { ...base, pad: '' })
  return { ...base, pad: 'x'.repeat(bytes - overhead) }
}

describe('documentBytes: Firestore storage-size rules', () => {
  test("Firestore's own worked example: users/jeff/tasks/my_task_id is 147 bytes", () => {
    const path = 'users/jeff/tasks/my_task_id'
    expect(documentNameBytes(path)).toBe(44)
    expect(documentBytes(path, { type: 'Personal', done: false, priority: 1, description: 'Learn Cloud Firestore' })).toBe(147)
  })

  test('each kind of value', () => {
    expect(valueBytes('abc')).toBe(4)
    expect(valueBytes('é')).toBe(3) // two UTF-8 bytes, plus one
    expect(valueBytes(1)).toBe(8)
    expect(valueBytes(1.5)).toBe(8)
    expect(valueBytes(true)).toBe(1)
    expect(valueBytes(null)).toBe(1)
    expect(valueBytes(new Date())).toBe(8)
    expect(valueBytes(new Uint8Array(10))).toBe(10)
    expect(valueBytes([1, 'ab', null])).toBe(8 + 3 + 1)
    expect(valueBytes({ a: 1, bc: 'x' })).toBe(2 + 8 + 3 + 2)
    expect(valueBytes(undefined)).toBe(0)
    // Firestore's own types, as firebase-admin hands them back.
    expect(valueBytes(Timestamp.fromMillis(1000))).toBe(8)
    expect(valueBytes(new GeoPoint(1, 2))).toBe(16)
  })

  test('a plain object (JSON) is always a map, whatever its shape: it cannot pass for a Firestore type (0.8.1 review, M2)', () => {
    const bulk = 'x'.repeat(900_000)
    // Shaped like a DocumentReference: counted in full, not as a few bytes.
    expect(valueBytes({ path: 'x', firestore: null, a: bulk })).toBe(stringBytes('path') + 2 + stringBytes('firestore') + 1 + 2 + bulk.length + 1)
    expect(tooLarge('blog:post/big', { meta: { path: 'x', firestore: null, a: bulk, b: bulk, c: bulk } })).toBeInstanceOf(DocumentTooLarge)
    // Shaped like a Timestamp or a GeoPoint: maps.
    expect(valueBytes({ seconds: 1, nanoseconds: 0 })).toBe(stringBytes('seconds') + 8 + stringBytes('nanoseconds') + 8)
    expect(valueBytes({ latitude: 1, longitude: 2 })).toBe(stringBytes('latitude') + 8 + stringBytes('longitude') + 8)
    // And a big string inside one is still found.
    expect(tooLarge('c/d', { m: { path: 'x', firestore: null, s: 'x'.repeat(MAX_VALUE_BYTES + 1) } })?.field).toBe('m.s')
  })

  test('a field whose value is undefined is not stored, so it counts nothing', () => {
    expect(documentBytes('c/d', { a: 1, b: undefined })).toBe(documentBytes('c/d', { a: 1 }))
  })

  test('a nested map counts its own field names', () => {
    expect(documentBytes('c/d', { m: { inner: 'v' } })).toBe(documentNameBytes('c/d') + 2 + (6 + 2) + 32)
  })
})

describe('the 1 MiB ceiling', () => {
  test('exactly the limit fits; one byte more does not', () => {
    expect(tooLarge('c/d', documentOf('c/d', MAX_DOCUMENT_BYTES))).toBeNull()
    const over = tooLarge('c/d', documentOf('c/d', MAX_DOCUMENT_BYTES + 1))
    expect(over).toBeInstanceOf(DocumentTooLarge)
    expect(over?.bytes).toBe(MAX_DOCUMENT_BYTES + 1)
    expect(over?.message).toContain(String(MAX_DOCUMENT_BYTES))
  })

  test('JSON under 1 MB can be over 1 MiB stored: short numbers are 8 bytes each', () => {
    const numbers = Array.from({ length: 200_000 }, (_, i) => i % 10)
    expect(JSON.stringify(numbers).length).toBeLessThan(1_000_000)
    expect(tooLarge('c/d', { numbers })).toBeInstanceOf(DocumentTooLarge)
  })

  test('one string over 1 MiB less 89 bytes is too large, at any depth, though the document would fit', () => {
    expect(tooLarge('c/d', { s: 'x'.repeat(MAX_VALUE_BYTES) })).toBeNull()
    const over = tooLarge('c/d', { s: 'x'.repeat(MAX_VALUE_BYTES + 1) })
    expect(over?.field).toBe('s')
    expect(over?.limit).toBe(MAX_VALUE_BYTES)
    expect(tooLarge('c/d', { m: { list: ['x'.repeat(MAX_VALUE_BYTES + 1)] } })?.field).toBe('m.list[0]')
    // Multi-byte characters count as their UTF-8 bytes.
    expect(tooLarge('c/d', { s: 'é'.repeat(MAX_VALUE_BYTES / 2 + 1) })?.field).toBe('s')
    // A map or an array as a whole is not bound by it, only the document is.
    expect(tooLarge('c/d', { m: { a: 'x'.repeat(524_245), b: 'x'.repeat(524_245) } })).toBeNull()
  })

  test('a later step\'s bytes count (a sequenced commit\'s _seq)', () => {
    expect(tooLarge('c/d', documentOf('c/d', MAX_DOCUMENT_BYTES), 13)).toBeInstanceOf(DocumentTooLarge)
  })

  test("Firestore's 1500-byte refusals (a field name, a document id) are not size refusals (0.8.1 review, M1)", () => {
    for (const message of ['3 INVALID_ARGUMENT: The property.name is longer than 1500 bytes.', '3 INVALID_ARGUMENT: The key path element name/kind is longer than 1500 bytes.']) {
      const e = Object.assign(new Error(message), { code: 3 })
      expect(asDocumentTooLarge(e)).toBe(e)
    }
  })

  test('a mapped refusal keeps the original for the log; the caller\'s message states no merged size', () => {
    const firestore = Object.assign(new Error('3 INVALID_ARGUMENT: maximum entity size is 1048576 bytes'), { code: 3 })
    const mapped = asDocumentTooLarge(firestore, 'c/d') as DocumentTooLarge
    expect(mapped.original).toBe(firestore)
    const over = tooLarge('c/d', documentOf('c/d', MAX_DOCUMENT_BYTES + 5)) as DocumentTooLarge
    expect(refusalMessage(over)).toBe(`this document would be over the ${MAX_DOCUMENT_BYTES}-byte limit`)
    expect(refusalMessage(over, {}, true)).toContain(String(MAX_DOCUMENT_BYTES + 5))
    const value = tooLarge('c/d', { s: 'x'.repeat(MAX_VALUE_BYTES + 1) }) as DocumentTooLarge
    expect(refusalMessage(value, { s: '' })).toContain('"s"')
    // A field the caller didn't send is not named.
    expect(refusalMessage(value, {})).not.toContain('"s"')
  })

  test('classifying a long hostile message is linear (0.8.1 re-review, m1)', () => {
    const message = '3 INVALID_ARGUMENT: ' + 'The value of property "x" '.repeat(7_000)
    const e = Object.assign(new Error(message), { code: 3 })
    const started = performance.now()
    expect(asDocumentTooLarge(e)).toBe(e)
    expect(performance.now() - started).toBeLessThan(50)
  })

  test('a field is named only when the caller sent it as an own field (0.8.1 re-review, n4)', () => {
    const value = tooLarge('c/d', { constructor: 'x'.repeat(MAX_VALUE_BYTES + 1) }) as DocumentTooLarge
    expect(refusalMessage(value, {})).not.toContain('constructor')
    expect(refusalMessage(value, { constructor: '' })).toContain('"constructor"')
  })

  test("the emulator's wordings are recognised too", () => {
    for (const message of ['3 INVALID_ARGUMENT: maximum entity size is 1048576 bytes', '3 INVALID_ARGUMENT: The value of property "p" is longer than 1048487 bytes.']) {
      expect(isDocumentTooLarge(asDocumentTooLarge(Object.assign(new Error(message), { code: 3 })))).toBe(true)
    }
  })

  test("Firestore's own refusal becomes DocumentTooLarge; other errors pass through", () => {
    const firestore = Object.assign(new Error('3 INVALID_ARGUMENT: Document cannot be written because its size (1,048,600 bytes) exceeds the maximum allowed size of 1,048,576 bytes.'), { code: 3 })
    expect(isDocumentTooLarge(asDocumentTooLarge(firestore, 'c/d'))).toBe(true)
    const other = Object.assign(new Error('3 INVALID_ARGUMENT: a field name is invalid'), { code: 3 })
    expect(asDocumentTooLarge(other)).toBe(other)
    const unavailable = Object.assign(new Error('14 UNAVAILABLE'), { code: 14 })
    expect(asDocumentTooLarge(unavailable)).toBe(unavailable)
  })
})
