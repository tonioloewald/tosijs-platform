/**
 * Principal attributes end to end on the Bun host (#4868, the rest of #4449):
 * virta's three read restrictions on one sequenced, immutable event log.
 *
 * - internal staff see every event except a restricted task's, unless named in
 *   its readers (the restricted class);
 * - an outside requester sees only events of their own organisation marked for
 *   outsiders. Their organisation is an attribute on their role document
 *   (`org`), which the rule compares with `principal: 'attr.org'`;
 * - an outside requester can't write an event naming another organisation.
 *
 * The card's done-when: four principals, and a delta from since=0 returns
 * exactly the rows each may see. An agent token inherits its owner's
 * attributes (owner, 2026-12-05).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { devToken } from '../local/identity'
import { installAsOperator } from '../../install/operator'
import type { Manifest } from '../../install/manifest'

const EVENT = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    org: { type: 'string' },
    audience: { type: 'array', items: { type: 'string' } },
    restricted: { type: 'boolean' },
    readers: { type: 'array', items: { type: 'string' } },
  },
  additionalProperties: false,
}
const theirs = { field: 'org', op: 'eq', principal: 'attr.org' }
const forOutsiders = { field: 'audience', op: 'includes', value: 'external' }
const staffView = { visible: { any: [{ field: 'restricted', op: 'absent' }, { field: 'readers', op: 'includes', principal: 'uid' }] } }
const outsiderView = { visible: { all: [theirs, forOutsiders, { field: 'restricted', op: 'absent' }] } }
const MANIFEST = {
  manifest: 1,
  name: 'v49',
  version: '1.0.0',
  collections: {
    'v49:event': {
      schema: EVENT,
      immutable: true,
      envelope: { seq: true },
      access: [
        // Internal staff: editors. Outside requesters: authors with an org.
        { role: 'editor', read: staffView, list: staffView, write: 'ALL' },
        { role: 'author', read: outsiderView, list: outsiderView, write: { visible: { all: [theirs, forOutsiders] }, accept: EVENT } },
      ],
    },
  },
} as unknown as Manifest

describe('principal attributes on the Bun host (#4868)', () => {
  let dir = ''
  let host: LocalHost
  // Its own address: rate limits are process-wide.
  const CLIENT = '198.51.100.49'
  const staff = devToken({ sub: 'v49-staff' })
  const member = devToken({ sub: 'v49-member' })
  const extA = devToken({ sub: 'v49-ext-a' })
  const extB = devToken({ sub: 'v49-ext-b' })
  const call = (fn: string, method: string, token: string, query = '', body?: unknown) =>
    fetch(`${host.url}/demo-local/us-central1/${fn}${query}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': CLIENT, Authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  const delta = async (token: string): Promise<string[]> => {
    const res = await call('docs', 'GET', token, '?p=v49:event&since=0&c=50')
    expect(res.status).toBe(200)
    return ((await res.json()).rows as Array<{ id: string }>).map((r) => r.id).sort()
  }
  const post = (token: string, id: string, data: Record<string, unknown>) =>
    call('docs', 'POST', token, '', { writes: [{ p: `v49:event/${id}`, data: { id, ...data } }] })

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'attributes-host-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
    const at = new Date().toJSON()
    const role = (id: string, roles: string[], attributes?: Record<string, string[]>) =>
      dataStore.set(`role/${id}`, { name: id, roles, userIds: [id], contacts: [], ...(attributes ? { attributes } : {}), _created: at })
    await role('v49-staff', ['editor'])
    await role('v49-member', ['editor'])
    await role('v49-ext-a', ['author'], { org: ['a'] })
    await role('v49-ext-b', ['author'], { org: ['b'] })
    // Written by staff, in order, so each has a seq.
    for (const [id, data] of [
      ['e1', { org: 'a', audience: ['internal'] }],
      ['e2', { org: 'a', audience: ['external'] }],
      ['e3', { org: 'b', audience: ['external'] }],
      ['e4', { org: 'a', audience: ['external'], restricted: true, readers: ['v49-member'] }],
    ] as const) {
      expect((await post(staff, id, data)).status).toBe(200)
    }
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('a delta from since=0 returns exactly what each of the four may see', async () => {
    expect(await delta(staff)).toEqual(['e1', 'e2', 'e3'])
    expect(await delta(member)).toEqual(['e1', 'e2', 'e3', 'e4'])
    expect(await delta(extA)).toEqual(['e2'])
    expect(await delta(extB)).toEqual(['e3'])
  })

  test('one document: the same rule, on /doc', async () => {
    expect((await call('doc', 'GET', extA, '?p=v49:event/e2')).status).toBe(200)
    expect((await call('doc', 'GET', extA, '?p=v49:event/e3')).status).toBe(404)
    expect((await call('doc', 'GET', extB, '?p=v49:event/e2')).status).toBe(404)
  })

  test("an outsider's write naming another organisation is refused; their own goes in", async () => {
    expect((await post(extA, 'x1', { org: 'b', audience: ['external'] })).status).toBe(404)
    expect((await dataStore.get('v49:event/x1')).exists).toBe(false)
    expect((await post(extA, 'x2', { org: 'a', audience: ['external'] })).status).toBe(200)
    expect(await delta(extA)).toEqual(['e2', 'x2'])
    expect(await delta(extB)).toEqual(['e3'])
  })

  test("an agent token inherits its owner's attributes", async () => {
    const minted = await (await call('token', 'POST', extA, '', { label: 'agent', caveats: { roles: ['author'], methods: ['GET'] } })).json()
    expect(typeof minted.secret).toBe('string')
    expect(await delta(minted.secret)).toEqual(['e2', 'x2'])
  })
})
