/**
 * Integration tests for the write path (`validate` / schema / `unique` /
 * provenance stamping) that require Firebase emulators.
 *
 * Run with: bun test src/collections/write-path.integration.test.ts
 *
 * Prerequisites (see access.integration.test.ts for the same setup):
 *   1. Build functions:   cd functions && npm run build
 *   2. Start emulators:   bun start-emulated   (from repo root)
 *   3. Seed emulators:    bun seed             (in another terminal)
 *
 * These exercise the parts of doc.ts that can't be unit-tested without Firestore:
 * the inline provenance merge, the `unique` constraint, schema/validate rejection,
 * and (end-to-end) both fixes from this session — module.validate initializing
 * `revisions` to 0 on create (not NaN) and incrementing it on a source change.
 *
 * They mint their OWN owner: an emulator ID token for a `.invalid` identity,
 * plus a role document granting it every role (`grantEmulatorRoles`). The
 * seeded owner used to be `owner@gmail.com` holding everything — a claimable
 * grant on any real host seeded from this repo (#23) — and now holds nothing.
 */

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { emulatorFetch, ALL_ROLES } from './emulator-fetch.test'
import { acquireTarget, type IntegrationTarget } from './integration-target.test'

// The emulators or the in-process Bun host (integration-target.test.ts).
let target: IntegrationTarget | null = null
let FUNCTIONS_URL = ''

// A test-owned identity, granted every role by the uid the platform sees.
async function getOwnerIdToken(): Promise<string | undefined> {
  if (!target) return undefined
  const { token, uid } = await target.idTokenFor('write-path-owner', 'write-path-owner@example.invalid')
  if (!token || !uid) return undefined
  return (await target.grantRoles('write-path-owner', uid, ALL_ROLES)) ? token : undefined
}

interface DocResponse {
  status: number
  text: string
  json: any
}

/** A documentation address (RFC 5737) no other suite uses. */
const OWN_ADDRESS = '198.51.100.60'

async function docRequest(
  method: string,
  path: string,
  token: string,
  data?: Record<string, unknown>
): Promise<DocResponse> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    // This file's own address: rate limits are process-wide, so its requests
    // must not count against the loopback address other suites share.
    'X-Forwarded-For': OWN_ADDRESS,
  }
  let url = `${FUNCTIONS_URL}/doc`
  const init: RequestInit = { method, headers }
  if (method === 'GET' || method === 'DELETE') {
    url += `?p=${encodeURIComponent(path)}`
  } else {
    init.body = JSON.stringify({ p: path, data })
  }
  const res = await emulatorFetch(url, init)
  const text = await res.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: res.status, text, json }
}

describe('Write-path integration (validate / unique / provenance)', () => {
  let ready = false
  let token = ''
  // Unique-ish suffix without Date.now flakiness across parallel runs.
  const tag = `itest-${Math.floor(Math.random() * 1e9).toString(36)}`

  beforeAll(async () => {
    target = await acquireTarget()
    ready = target !== null
    if (target) FUNCTIONS_URL = target.functionsUrl
    if (!ready) {
      console.warn(
        '\n⚠️  Emulators not running. Start: bun start-emulated + bun seed\n'
      )
      return
    }
    token = (await getOwnerIdToken()) || ''
    if (!token) {
      console.warn('\n⚠️  Could not mint owner ID token from Auth emulator.\n')
      ready = false
    }
  })
  afterAll(() => target?.release())

  const skip = (): boolean => {
    if (!ready) {
      console.log('   [SKIPPED] Emulators not running')
      expect(true).toBe(true)
      return true
    }
    return false
  }

  describe('provenance stamping (doc.ts inline merge)', () => {
    test('create stamps _created/_modified; update preserves _created', async () => {
      if (skip()) return
      const path = `blog:post/${tag}-prov`

      const created = await docRequest('POST', path, token, {
        title: `${tag} prov`,
        content: 'v1',
        path: `${tag}-prov`,
      })
      expect(created.status).toBe(200)

      const first = await docRequest('GET', path, token)
      expect(first.status).toBe(200)
      expect(typeof first.json._created).toBe('string')
      expect(typeof first.json._modified).toBe('string')
      expect(first.json._created).toBe(first.json._modified)

      // Ensure a later timestamp, then update.
      await new Promise((r) => setTimeout(r, 10))
      const patched = await docRequest('PATCH', path, token, { content: 'v2' })
      expect(patched.status).toBe(200)

      const second = await docRequest('GET', path, token)
      expect(second.json.content).toBe('v2')
      // _created is provenance: it must survive the update unchanged.
      expect(second.json._created).toBe(first.json._created)
      // _modified is refreshed on every write.
      expect(second.json._modified >= first.json._modified).toBe(true)

      await docRequest('DELETE', path, token) // best-effort cleanup
    })
  })

  describe('document size (#5052)', () => {
    test('a post over 1 MiB is 413 too-large, never a 500, and nothing is stored', async () => {
      if (skip()) return
      const path = `blog:post/${tag}-big`
      const big = await docRequest('POST', path, token, {
        title: `${tag} big`,
        content: 'x'.repeat(1_100_000),
        path: `${tag}-big`,
      })
      expect(big.status).toBe(413)
      expect(big.json.error).toBe('too-large')
      expect((await docRequest('GET', path, token)).status).toBe(404)
    })

    test('a PATCH that takes a stored post over 1 MiB is 413, and its message states no size', async () => {
      if (skip()) return
      const path = `blog:post/${tag}-patch-big`
      const created = await docRequest('POST', path, token, { title: `${tag} patch`, content: 'x'.repeat(600_000), path: `${tag}-patch-big` })
      expect(created.status).toBe(200)
      const patched = await docRequest('PATCH', path, token, { summary: 'y'.repeat(500_000) })
      expect(patched.status).toBe(413)
      expect(patched.json.error).toBe('too-large')
      expect(String(patched.json.message)).not.toMatch(/\d+ bytes, over/)
      expect((await docRequest('GET', path, token)).json.summary).toBeUndefined()
      await docRequest('DELETE', path, token)
    })

    test('a /docs commit holding one post over 1 MiB is 413 too-large, naming it, and nothing in it lands', async () => {
      if (skip()) return
      const small = `blog:post/${tag}-batch-small`
      const big = `blog:post/${tag}-batch-big`
      const res = await fetch(`${FUNCTIONS_URL}/docs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Forwarded-For': OWN_ADDRESS },
        body: JSON.stringify({
          writes: [
            { p: small, data: { title: `${tag} small`, content: 'ok', path: `${tag}-batch-small` } },
            { p: big, data: { title: `${tag} big`, content: 'x'.repeat(1_100_000), path: `${tag}-batch-big` } },
          ],
        }),
      })
      expect(res.status).toBe(413)
      const json = (await res.json()) as { error?: string; p?: string }
      expect(json.error).toBe('too-large')
      expect(json.p).toBe(big)
      expect((await docRequest('GET', small, token)).status).toBe(404)
      expect((await docRequest('GET', big, token)).status).toBe(404)
    })
  })

  describe('unique constraint (module.name)', () => {
    test('rejects a second document reusing a unique field value', async () => {
      if (skip()) return
      const name = `${tag}-mod`
      const body = {
        name,
        source: 'console.log(1)',
        version: '1.0.0',
        revisions: 0,
        tags: ['public'],
      }

      const a = await docRequest('POST', `module/${tag}-a`, token, body)
      expect(a.status).toBe(200)

      const b = await docRequest('POST', `module/${tag}-b`, token, {
        ...body,
        source: 'console.log(2)',
      })
      expect(b.status).toBe(400)
      expect(b.text.toLowerCase()).toContain('unique')

      await docRequest('DELETE', `module/${tag}-a`, token)
    })
  })

  describe('schema / validate rejection', () => {
    test('rejects a module with a non-semver version (schema leg)', async () => {
      if (skip()) return
      const res = await docRequest('POST', `module/${tag}-badver`, token, {
        name: `${tag}-badver`,
        source: 's',
        version: 'not-semver',
        revisions: 0,
        tags: [],
      })
      expect(res.status).toBe(400)
    })

    test('rejects a post missing required content', async () => {
      if (skip()) return
      const res = await docRequest('POST', `blog:post/${tag}-nocontent`, token, {
        title: `${tag} no content`,
        path: `${tag}-nocontent`,
      })
      expect(res.status).toBe(400)
    })
  })

  describe('module.validate revisions (end-to-end fix verification)', () => {
    test('create initializes revisions to 0 (not NaN), increments on source change', async () => {
      if (skip()) return
      const path = `module/${tag}-rev`
      const name = `${tag}-rev`

      const created = await docRequest('POST', path, token, {
        name,
        source: 'v1',
        version: '1.0.0',
        revisions: 0,
        tags: ['public'],
      })
      expect(created.status).toBe(200)

      const afterCreate = await docRequest('GET', path, token)
      // Was NaN before the fix — NaN would serialize to null over JSON.
      expect(afterCreate.json.revisions).toBe(0)

      // PUT with a changed source must bump the revision count to 1.
      const updated = await docRequest('PUT', path, token, {
        name,
        source: 'v2-changed',
        version: '1.0.1',
        revisions: 0,
        tags: ['public'],
      })
      expect(updated.status).toBe(200)

      const afterUpdate = await docRequest('GET', path, token)
      expect(afterUpdate.json.revisions).toBe(1)

      await docRequest('DELETE', path, token)
    })
  })
})
