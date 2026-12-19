/**
 * POST /docs names the writes that were no-ops, with the seq each was stored
 * at (#5128).
 *
 * An upsert commit skips a write whose document already holds exactly that,
 * so a retried commit answered `written: 0, results: []`. A client that hands
 * back each event's seq (virta's RemoteLog.push) then had to GET every
 * unchanged document. The commit had already read each one's `_seq` in its
 * first phase.
 *
 * Driven through the Bun host, so the answer is the bytes a client receives.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './adapters/bun/serve'
import { dataStore } from './datastore'
import { devToken } from './adapters/local/identity'
import { installAsOperator } from './install/operator'
import type { Manifest } from './install/manifest'

const MANIFEST = {
  manifest: 1,
  name: 'd28',
  version: '1.0.0',
  collections: {
    'd28:log': {
      schema: { type: 'object', properties: { e: { type: 'number' } } },
      immutable: true,
      envelope: { seq: true },
      access: [{ role: 'public', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
    'd28:note': {
      schema: { type: 'object', properties: { v: { type: 'number' } } },
      access: [{ role: 'public', read: 'ALL', list: 'ALL', write: 'ALL' }],
    },
  },
} as unknown as Manifest

describe('POST /docs: a retried commit names its no-ops and their seqs (#5128)', () => {
  let dir = ''
  let host: LocalHost
  const commit = async (writes: unknown[]) => {
    const res = await fetch(`${host.url}/demo-local/us-central1/docs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${devToken({ sub: 'd28-writer', email: 'd28-writer@example.invalid', email_verified: true })}`,
      },
      body: JSON.stringify({ writes }),
    })
    return { status: res.status, body: await res.json() }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'docs-unchanged-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('first written, then unchanged with the same seqs; part of a retry takes a seq only for the new write', async () => {
    const writes = [
      { p: 'd28:log/a', data: { e: 1 } },
      { p: 'd28:log/b', data: { e: 2 } },
    ]
    const first = await commit(writes)
    expect(first.status).toBe(200)
    const [a, b] = first.body.results as Array<{ p: string; seq: number }>
    expect(first.body).toEqual({ status: 'committed', written: 2, results: [a, b], unchanged: [] })
    expect(b.seq).toBe(a.seq + 1)

    expect(await commit(writes)).toEqual({ status: 200, body: { status: 'committed', written: 0, results: [], unchanged: [a, b] } })

    const mixed = await commit([writes[0], { p: 'd28:log/c', data: { e: 3 } }])
    expect(mixed.body).toEqual({ status: 'committed', written: 1, results: [{ p: 'd28:log/c', seq: b.seq + 1 }], unchanged: [a] })
  })

  test('a no-op in a collection without seq is named without one', async () => {
    const write = { p: 'd28:note/n', data: { v: 1 } }
    expect((await commit([write])).body.written).toBe(1)
    expect((await commit([write])).body).toEqual({ status: 'committed', written: 0, results: [], unchanged: [{ p: 'd28:note/n' }] })
  })
})
