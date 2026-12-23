/**
 * A paired sign-in on the Bun host (D34, #5063): it reaches what its person
 * holds, and carries no role. So approving a pairing hands no role to whatever
 * screen showed the code, and a phished one finds an ordinary account: every
 * answer an owner's paired session gets is, byte for byte, the one the same
 * session gets for a person who holds no role.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { grantRole } from '../../role-fixture.suite'
import { addPairedSignIn, ensurePerson } from '../../persons'
import { resolvePrincipal } from '../../collections/principal'
import { devSignIn, devToken } from '../local/identity'
import { sha256Base64Url } from '../../auth/authorize'

const ROLES_HELD = ['owner', 'configurator', 'developer', 'admin', 'editor', 'author']

describe('a paired sign-in carries its person and no role (D34, #5063)', () => {
  let dir = ''
  let host: LocalHost
  // Same length, so an answer that quotes one is comparable once it is masked.
  const OWNER = 'paired-own'
  const PLAIN = 'paired-non'
  const session = (sub: string, level: 'paired' | 'basic' | 'provider') => devToken({ sub, ...devSignIn(level) })
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await fetch(`${host.url}/demo-local/us-central1/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.63', Authorization: `Bearer ${token}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, body: (await res.text()).replaceAll(OWNER, '<uid>').replaceAll(PLAIN, '<uid>') }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'paired-host-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await grantRole(dataStore, 'paired-own', OWNER, ROLES_HELD, { name: 'The Owner', attributes: { org: ['acme'] } })
    await ensurePerson(dataStore, PLAIN)
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('signed in themselves, the owner has their roles', async () => {
    const me = JSON.parse((await call('GET', 'user', session(OWNER, 'provider'))).body)
    expect([me.name, [...me.roles].sort()]).toEqual(['The Owner', [...ROLES_HELD].sort()])
  })

  // Too weak for any role; and strong enough for some, on a person who holds
  // only roles that need more (D34, #5037's own case: an owner by email link).
  test.each([['paired', ROLES_HELD], ['basic', ['owner', 'configurator', 'developer']]] as const)("signed in at %s, every answer is the one a person with no role gets", async (level, held) => {
    await grantRole(dataStore, 'paired-own', OWNER, [...held], { name: 'The Owner', attributes: { org: ['acme'] } })
    const asks: Array<[string, string, unknown?]> = [
      ['GET', 'user'],
      ['GET', `doc?p=role/${OWNER}`],
      ['GET', 'docs?p=role'],
      ['POST', 'doc', { p: 'role/planted', data: { name: 'x', roles: ['owner'], persons: [], contacts: [] } }],
      ['PUT', 'doc', { p: 'config/app', data: { a: 1 } }],
      ['POST', 'docs', { writes: [{ p: 'module/planted', data: { name: 'x', source: 's', version: '1.0.0' } }] }],
      ['DELETE', `doc?p=role/${OWNER}`],
      ['POST', 'token', { label: 'an agent', caveats: { roles: ['author'] } }],
      ['POST', 'install', { manifest: { manifest: 1, name: 'zz', version: '1.0.0', collections: {} } }],
      ['POST', 'claim', {}],
      ['POST', 'gen', { prompt: 'x' }],
      ['GET', 'cachedQuery?url=https://example.com/x.json'],
    ]
    for (const [method, path, body] of asks) {
      const owner = await call(method, path, session(OWNER, level), body)
      const plain = await call(method, path, session(PLAIN, level), body)
      expect([method, path, owner]).toEqual([method, path, plain])
    }
    expect((await dataStore.get('role/planted')).exists).toBe(false)
    expect((await dataStore.get(`role/${OWNER}`)).exists).toBe(true)
    await grantRole(dataStore, 'paired-own', OWNER, ROLES_HELD, { name: 'The Owner', attributes: { org: ['acme'] } })
  })

  test('an address put on a paired sign-in later does not lift it: it is paired however it signs in (D34)', async () => {
    // Firebase lets any session add an address to its own user, with the
    // public web key and nothing of ours in between. The podcast app's 1.0
    // does it to change an address, and so could a phished pairing. Its next
    // token is an ordinary email sign-in's; only our record says how it began.
    const person = await ensurePerson(dataStore, OWNER)
    const DEVICE = 'paired-dev'
    expect(await addPairedSignIn(dataStore, { approver: OWNER, approvedAt: Date.now(), uid: DEVICE })).toBe(person)
    await dataStore.set('role/open-invitation', { name: 'Invited', roles: ['admin'], persons: [], contacts: [{ type: 'email', value: 'new@example.invalid' }], _created: 'x' })
    for (const level of ['paired', 'basic', 'provider', 'two-factor', 'passkey'] as const) {
      const token = devToken({ sub: DEVICE, email: 'new@example.invalid', email_verified: true, ...devSignIn(level) })
      const me = JSON.parse((await call('GET', 'user', token)).body)
      expect([level, me.name, me.roles]).toEqual([level, 'unknown', []])
      // Nor may it let in another device, whatever its token says.
      const seen = await resolvePrincipal(`Bearer ${token}`, { store: dataStore, verify: async () => ({ uid: DEVICE, ...devSignIn(level) }), log: console })
      expect([level, seen.person, seen.signIn?.level]).toEqual([level, person, 'paired'])
    }
    // And it accepts no invitation to the address it was given.
    expect((await dataStore.get('role/open-invitation')).data.persons).toEqual([])
  })

  test('nor can it approve a token its session could not use: the exchange mints nothing', async () => {
    const verifier = 'v'.repeat(43)
    /** The whole flow, approved from this session. */
    const flow = async (token: string) => {
      const ask = (action: string, body: unknown) => call('POST', `authorize?action=${action}`, token, body)
      const start = JSON.parse((await ask('start', { label: 'an agent', caveats: { roles: ['author'] }, codeChallenge: sha256Base64Url(verifier), mode: 'poll' })).body)
      const approved = await ask('approve', { requestId: start.requestId, approve: true })
      const exchanged = await ask('exchange', { requestId: start.requestId, verifier })
      return { approved: approved.status, exchanged: exchanged.status, body: exchanged.body }
    }
    const owner = await flow(session(OWNER, 'paired'))
    expect(owner).toEqual(await flow(session(PLAIN, 'paired')))
    expect([owner.approved, owner.exchanged]).toEqual([200, 403])
    expect(await dataStore.query('token', { orderBy: '~' })).toEqual([])
    // The same flow from the owner signed in themselves does mint.
    expect(await flow(session(OWNER, 'provider'))).toMatchObject({ approved: 200, exchanged: 200 })
    expect(await dataStore.query('token', { orderBy: '~' })).toHaveLength(1)
  })
})
