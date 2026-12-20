/**
 * Persons end to end on the Bun host (D34, #5031): a manifest that stamps the
 * caller's person and keeps each row to it, real HTTP to `/doc` and `/docs`,
 * dev tokens.
 *
 * - the first write makes the writer's person, and the row holds the person
 *   id, not the sign-in's uid;
 * - racing first writes make one person;
 * - a sign-in that proves nothing gets no person, and so writes nothing here;
 * - no door reaches the person or sign-in records, a developer's included.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { devSignIn, devToken } from '../local/identity'
import { installAsOperator } from '../../install/operator'
import type { Manifest } from '../../install/manifest'
import { PERSON_COLLECTION, SIGN_IN_COLLECTION } from '../../persons'

const byPerson = { visible: { field: 'owner', op: 'eq', principal: 'person' } }
const SHELF = {
  type: 'object',
  properties: { owner: { type: 'string' }, title: { type: 'string' } },
  additionalProperties: false,
}
const MANIFEST = {
  manifest: 1,
  name: 'p31',
  version: '1.0.0',
  collections: {
    'p31:shelf': {
      schema: {
        type: 'object',
        properties: { owner: { type: 'string' }, title: { type: 'string' } },
        required: ['owner'],
        additionalProperties: false,
      },
      account: 'owner',
      derive: [{ op: 'principal', to: 'owner', field: 'person', required: true }],
      access: [{ role: 'public', read: byPerson, list: byPerson, write: { ...byPerson, accept: SHELF } }],
    },
  },
} as unknown as Manifest

describe('persons on the Bun host (#5031)', () => {
  let dir = ''
  let host: LocalHost
  const fn = (name: string) => `${host.url}/demo-local/us-central1/${name}`
  const as = (sub: string, level: 'none' | 'basic' = 'basic') =>
    devToken({ sub, email: `${sub}@example.invalid`, email_verified: true, ...devSignIn(level) })
  const call = async (method: string, url: string, who: string, body?: unknown) => {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${who}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let parsed: unknown = text
    try {
      parsed = JSON.parse(text)
    } catch {
      // a text answer stays text
    }
    return { status: res.status, body: parsed }
  }
  const personOfUid = async (uid: string) => (await dataStore.get(`${SIGN_IN_COLLECTION}/${uid}`)).data.person as string | undefined

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'persons-host-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
    await installAsOperator(dataStore, MANIFEST)
    await dataStore.set('role/p31-dev', { name: 'Dev', roles: ['developer'], userIds: ['p31-dev'], contacts: [], _created: new Date().toJSON() })
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test("the first write makes the writer's person, and the row holds the person, not the uid", async () => {
    expect(await personOfUid('p31-alice')).toBeUndefined()
    expect((await call('POST', fn('doc'), as('p31-alice'), { p: 'p31:shelf/a1', data: { title: 'mine' } })).status).toBe(200)
    const person = await personOfUid('p31-alice')
    expect(typeof person).toBe('string')
    expect(person).not.toBe('p31-alice')
    expect((await dataStore.get('p31:shelf/a1')).data).toMatchObject({ owner: person, title: 'mine' })
    expect((await dataStore.get(`${PERSON_COLLECTION}/${person}`)).data.signIns).toEqual(['p31-alice'])

    // The next write finds the same person.
    expect((await call('POST', fn('doc'), as('p31-alice'), { p: 'p31:shelf/a2', data: { title: 'also' } })).status).toBe(200)
    expect((await dataStore.get('p31:shelf/a2')).data.owner).toBe(person)
  })

  test("the row is its person's alone: read, list and write", async () => {
    await call('POST', fn('doc'), as('p31-bob'), { p: 'p31:shelf/b1', data: { title: 'bob' } })
    const alice = as('p31-alice')
    const bob = as('p31-bob')
    expect((await call('GET', `${fn('doc')}?p=p31:shelf/a1`, alice)).status).toBe(200)
    expect((await call('GET', `${fn('doc')}?p=p31:shelf/a1`, bob)).status).toBe(404)
    const listed = (await call('GET', `${fn('docs')}?p=p31:shelf`, bob)).body as Array<{ title?: string }>
    expect(listed.map((r) => r.title)).toEqual(['bob'])
    // Bob can't overwrite Alice's row, nor give his row to her.
    expect((await call('PUT', fn('doc'), bob, { p: 'p31:shelf/a1', data: { title: 'taken' } })).status).toBe(404)
    const alicePerson = await personOfUid('p31-alice')
    expect((await call('PUT', fn('doc'), bob, { p: 'p31:shelf/b1', data: { title: 'gift', owner: alicePerson } })).status).not.toBe(200)
    expect((await dataStore.get('p31:shelf/a1')).data.title).toBe('mine')
  })

  test('first writes that race make one person', async () => {
    const carol = as('p31-carol')
    const answers = await Promise.all(
      Array.from({ length: 6 }, (_, i) => call('POST', fn('doc'), carol, { p: `p31:shelf/c${i}`, data: { title: `c${i}` } }))
    )
    expect(answers.map((a) => a.status)).toEqual(Array(6).fill(200))
    const people = await dataStore.query(PERSON_COLLECTION, { arrayContains: { field: 'signIns', value: 'p31-carol' } })
    expect(people).toHaveLength(1)
    const owners = await Promise.all(Array.from({ length: 6 }, async (_, i) => (await dataStore.get(`p31:shelf/c${i}`)).data.owner))
    expect(new Set(owners)).toEqual(new Set([people[0].path.split('/').pop()]))
  })

  test('a sign-in that proves nothing gets no person, and writes nothing here', async () => {
    const nobody = as('p31-anon', 'none')
    expect((await call('POST', fn('doc'), nobody, { p: 'p31:shelf/n1', data: { title: 'x' } })).status).not.toBe(200)
    expect(await personOfUid('p31-anon')).toBeUndefined()
    expect((await dataStore.get('p31:shelf/n1')).exists).toBe(false)
  })

  test('no door reaches the person or sign-in records, a developer included', async () => {
    const person = await personOfUid('p31-alice')
    for (const who of [as('p31-alice'), as('p31-dev')]) {
      for (const [method, url, body] of [
        ['GET', `${fn('doc')}?p=${PERSON_COLLECTION}/${person}`, undefined],
        ['GET', `${fn('doc')}?p=${SIGN_IN_COLLECTION}/p31-alice`, undefined],
        ['GET', `${fn('docs')}?p=${PERSON_COLLECTION}`, undefined],
        ['GET', `${fn('docs')}?p=${SIGN_IN_COLLECTION}`, undefined],
        ['PUT', fn('doc'), { p: `${SIGN_IN_COLLECTION}/p31-alice`, data: { person: 'stolen' } }],
        ['POST', fn('docs'), { writes: [{ p: `${PERSON_COLLECTION}/new`, data: { signIns: ['x'] } }] }],
        ['DELETE', `${fn('doc')}?p=${SIGN_IN_COLLECTION}/p31-alice`, undefined],
      ] as const) {
        const answer = await call(method, url, who, body)
        expect([method, url, answer.status]).toEqual([method, url, 404])
      }
    }
    expect(await personOfUid('p31-alice')).toBe(person)
  })
})
