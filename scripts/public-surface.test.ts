/**
 * The npm package's RUNTIME surface, pinned (0.2.0 review).
 *
 * `lib/index.ts` is the whole contract a consumer imports. 0.2.x promises these
 * names are stable, so adding, removing or renaming one must be a deliberate
 * edit here — not something a refactor does silently. (Type-only exports are
 * checked by the compiler and by release-doctor's packaged-exports check.)
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import * as pkg from '../lib/index'
import { readFileSync } from 'fs'
import { join } from 'path'

describe('service-compris public surface (0.3.x)', () => {
  test('the runtime exports are exactly these', () => {
    expect(Object.keys(pkg).sort()).toEqual([
      'ALL',
      'BLOB_META_SCHEMA',
      'ENVELOPE_FIELDS',
      'MAX_BLOB_PATH',
      'PRIVILEGED_ROLES',
      'ROLES',
      'SIGNED_TTL_SECONDS',
      'STAMPED_FIELDS',
      'accessMap',
      'anonymousUser',
      'blobDocId',
      'blobLimitsProblems',
      'blobPathFromDocId',
      'collectionPath',
      'contentTypeAllowed',
      'decideDelete',
      'decideMove',
      'decidePut',
      'decideRead',
      'getMethodAccess',
      'hasPrivilegedRole',
      'isBlobStore',
      'isPublicArea',
      'isUnchanged',
      'opaqueStatus',
      'principalIdentity',
      'runWritePipeline',
      'setAccessLogger',
      'stripEnvelope',
      'validateBlobPath',
    ])
  })

  test('setAccessLogger receives the fail-closed refusal for an unenforceable write restriction', () => {
    // A restricted WRITE (a field map) cannot be honoured by the write path,
    // so it must be refused AND reported — silently refused looks like a bug.
    const seen: string[] = []
    pkg.setAccessLogger({
      warn: (...a: unknown[]) => seen.push(a.map(String).join(' ')),
      error: (...a: unknown[]) => seen.push(a.map(String).join(' ')),
      info: () => undefined,
    } as never)
    try {
      const decision = pkg.getMethodAccess(
        { thing: { access: { [pkg.ROLES.author]: { write: { title: true } as never } } } },
        'thing',
        'PUT',
        { name: 'a', contacts: [], roles: [pkg.ROLES.author], userIds: ['u'] }
      )
      expect(decision).toBeUndefined()
      expect(seen.length).toBeGreaterThan(0)
    } finally {
      pkg.setAccessLogger(console as never)
    }
  })
})

describe('WriteOutcome rejection reasons (0.5.0 review M1)', () => {
  // A new reason breaks consumers' exhaustive switches, so the package
  // promises to announce one in a minor release. This test makes adding one
  // a deliberate edit: update it, the CHANGELOG and the version together.
  test('are exactly these', () => {
    const source = readFileSync(join(import.meta.dir, '../functions/src/collections/write-pipeline.ts'), 'utf8')
    const union = /status: 'rejected'\s+reason:([^]*?)message: string/.exec(source)?.[1] ?? ''
    const reasons = [...union.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]).sort()
    expect(reasons).toEqual(['exists', 'forbidden', 'immutable', 'missing', 'schema', 'unattributed', 'unique', 'validate'])
  })
})
