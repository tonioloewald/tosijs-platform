/**
 * The platform's own acts, over HTTP on the Bun host (D34, #5037): an owner
 * who signed in an hour ago may read who holds which role, and not change it,
 * and is told what sign-in would let them. Someone who couldn't do it anyway
 * is told nothing of the kind.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { grantRole } from '../../role-fixture.suite'
import { devSignIn, devToken } from '../local/identity'
import type { SignInLevel } from '../../auth/sign-in-level'
import { FRESH_MS } from '../../auth/requirements'

describe('acts that need a sign-in of their own (D34, #5037)', () => {
  let dir = ''
  let host: LocalHost
  const as = (sub: string, level: SignInLevel = 'provider', ago = 0) => devToken({ sub, ...devSignIn(level, Date.now() - ago) })
  const HOUR = 3_600_000
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(`${host.url}/demo-local/us-central1/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.37', Authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(text)
    } catch {
      // a text answer stays text
    }
    return { status: res.status, json, text }
  }
  const NEW = { name: 'New Editor', roles: ['editor'], persons: [], contacts: [] }
  /** Every way to write a role document. */
  const writes = (id: string): Array<[string, string, unknown?]> => [
    ['POST', 'doc', { p: `role/${id}`, data: { ...NEW, name: id } }],
    ['PUT', 'doc', { p: 'role/acts-target', data: { ...NEW, name: 'acts-target', roles: ['admin'] } }],
    ['PATCH', 'doc', { p: 'role/acts-target', data: { roles: ['admin'] } }],
    ['DELETE', 'doc?p=role/acts-target'],
    ['POST', 'docs', { writes: [{ p: 'config/harmless', data: { a: 1 } }, { p: `role/${id}`, data: { ...NEW, name: id } }] }],
  ]

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'acts-host-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await grantRole(dataStore, 'acts-owner', 'acts-owner', ['owner', 'configurator', 'admin'])
    await grantRole(dataStore, 'acts-admin', 'acts-admin', ['admin'])
    await dataStore.set('role/acts-target', { ...NEW, name: 'acts-target', _created: 'x' })
  })
  afterEach(() => {
    delete process.env.ACT_LEVELS
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('reading who holds what needs only the role', async () => {
    expect((await call('GET', 'docs?p=role', as('acts-owner', 'provider', HOUR))).status).toBe(200)
    expect((await call('GET', 'doc?p=role/acts-target', as('acts-owner', 'provider', HOUR))).json.name).toBe('acts-target')
  })

  test('changing it an hour after signing in is refused every way, saying what is needed, and nothing is written', async () => {
    for (const [method, path, body] of writes('acts-stale')) {
      const r = await call(method, path, as('acts-owner', 'provider', HOUR), body)
      expect([method, path, r.status, r.json]).toEqual([method, path, 403, {
        error: 'forbidden',
        message: 'changing who holds a role needs a sign-in from the last few minutes: sign in again, then try',
        requires: { level: 'provider', fresh: true },
      }])
    }
    expect((await dataStore.get('role/acts-target')).data.roles).toEqual(['editor'])
    // The batch went in whole or not at all.
    for (const path of ['role/acts-stale', 'config/harmless']) expect([path, (await dataStore.get(path)).exists]).toEqual([path, false])
    // Just inside the window is enough.
    expect((await call('PATCH', 'doc', as('acts-owner', 'provider', FRESH_MS - 30_000), { p: 'role/acts-target', data: { roles: ['editor', 'author'] } })).status).toBe(200)
  })

  test('someone who could not change it anyway gets what they always did: no word of a stronger sign-in', async () => {
    for (const who of [as('acts-admin'), as('acts-nobody'), as('acts-owner', 'basic')]) {
      for (const [method, path, body] of writes('acts-never')) {
        const r = await call(method, path, who, body)
        expect([method, path, r.status, r.json]).toEqual([method, path, 404, { error: 'not-found', message: 'not found' }])
      }
    }
  })

  test('a host that asks for a passkey: an owner signed in with Google can read roles, not assign them, and is told a passkey would let them', async () => {
    process.env.ACT_LEVELS = 'assign-roles:passkey'
    expect((await call('GET', 'docs?p=role', as('acts-owner'))).status).toBe(200)
    const r = await call('POST', 'doc', as('acts-owner'), { p: 'role/acts-passkey', data: { ...NEW, name: 'acts-passkey' } })
    expect([r.status, r.json]).toEqual([403, {
      error: 'forbidden',
      message: 'changing who holds a role needs a stronger sign-in (passkey)',
      requires: { level: 'passkey', fresh: true },
    }])
    expect((await call('POST', 'doc', as('acts-owner', 'passkey', HOUR), { p: 'role/acts-passkey', data: { ...NEW, name: 'acts-passkey' } })).json.message).toContain('from the last few minutes')
    expect((await call('POST', 'doc', as('acts-owner', 'passkey'), { p: 'role/acts-passkey', data: { ...NEW, name: 'acts-passkey' } })).status).toBe(200)
  })

  test('installing, directly or by approving a proposal, when a host asks for more; the proposal is still there to approve', async () => {
    const manifest = { manifest: 1, name: 'acts', version: '1.0.0', collections: { 'acts:thing': { schema: { type: 'object' }, access: [] } } }
    process.env.ACT_LEVELS = 'approve-install:two-factor'
    const proposed = await call('POST', 'install?action=propose', as('acts-owner'), { manifest })
    for (const [method, path, body] of [
      ['POST', 'install', { manifest }],
      ['POST', 'install?action=approve', { requestId: proposed.json.requestId, approve: true }],
      ['DELETE', 'install?name=acts', undefined],
    ] as const) {
      const r = await call(method, path, as('acts-owner'), body)
      expect([method, path, r.status, r.json.requires]).toEqual([method, path, 403, { level: 'two-factor' }])
    }
    expect((await dataStore.get('grant/acts')).exists).toBe(false)
    const approved = await call('POST', 'install?action=approve', as('acts-owner', 'two-factor'), { requestId: proposed.json.requestId, approve: true })
    expect([approved.status, (await dataStore.get('grant/acts')).exists]).toEqual([200, true])
  })
})
