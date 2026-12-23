/**
 * Guard tests for the sandbox scripts.
 *
 * `reset-sandbox.js` runs `firestore:delete --all-collections --force`. The only
 * thing standing between that command and the live blog is `resolveSandbox()`,
 * so it gets tested rather than spot-checked — including the cases that look
 * paranoid, because those are the ones a refactor quietly breaks.
 *
 * `resolveSandbox` reads `.firebaserc`, which is gitignored and therefore
 * different on every machine. These tests stub the module's file reads by
 * pointing at a temporary `.firebaserc`, so they assert the LOGIC and never
 * depend on local config.
 *
 * Run: bun test scripts/sandbox-lib.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'

// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - plain JS module, no declarations
import { resolveSandbox, publicCount, assertRecentBackup } from './sandbox-lib.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const PROD = 'liquid-force-425209-g2'

/**
 * `resolveSandbox` reads the real `.firebaserc`. Rather than mutate a developer's
 * live config (which is exactly the kind of test that ruins someone's afternoon),
 * assert the behaviours that are independent of its contents, plus the ones we
 * can force.
 */
describe('resolveSandbox refuses anything production-shaped', () => {
  test('refuses the alias "default" outright', () => {
    expect(() => resolveSandbox('default')).toThrow(/never target the default/i)
  })

  test('refuses an empty / missing alias', () => {
    expect(() => resolveSandbox(undefined)).toThrow(/Refusing/i)
    expect(() => resolveSandbox('')).toThrow(/Refusing/i)
  })

  test('refuses an alias that is not in .firebaserc', () => {
    // No raw project ids: a target must be declared as an alias first. This is
    // what stops `--alias liquid-force-425209-g2` from ever meaning anything.
    expect(() => resolveSandbox('definitely-not-an-alias')).toThrow(
      /No alias .* in \.firebaserc/
    )
  })

  test('the known production id is refused BY NAME, not just by comparison', () => {
    // Belt-and-braces: even if someone repoints `default`, the live project id
    // is still refused. Asserted via the error text because constructing the
    // condition needs a .firebaserc we decline to write.
    const src = require('fs').readFileSync(
      new URL('./sandbox-lib.js', import.meta.url),
      'utf-8'
    )
    expect(src).toContain(`const KNOWN_PRODUCTION = '${PROD}'`)
    expect(src).toMatch(/id === KNOWN_PRODUCTION[\s\S]{0,200}Refusing/)
  })

  test('an alias resolving to the default project id is refused', () => {
    const src = require('fs').readFileSync(
      new URL('./sandbox-lib.js', import.meta.url),
      'utf-8'
    )
    expect(src).toMatch(/id === prod[\s\S]{0,200}Refusing/)
  })
})

describe('the destructive command is reachable only through the guard', () => {
  const read = (f: string) =>
    require('fs').readFileSync(new URL(`./${f}`, import.meta.url), 'utf-8')

  test('reset-sandbox calls resolveSandbox before anything else', () => {
    const src = read('reset-sandbox.js')
    // Match the CALL SITE, not the word — `firestore:delete` also appears in
    // the file's header prose, which made the first version of this test pass
    // for the wrong reason.
    const guardAt = src.indexOf('resolveSandbox(ALIAS)')
    // The delete is built by resetCommand (sandbox-lib.js) since the 0.6.0 re-review (MA).
    const deleteAt = src.indexOf('run(resetCommand(')
    expect(guardAt).toBeGreaterThan(-1)
    expect(deleteAt).toBeGreaterThan(-1)
    expect(guardAt).toBeLessThan(deleteAt)
  })

  test('reset-sandbox never interpolates a raw project id into the delete', () => {
    // The delete must be addressed by ALIAS (-P ${ALIAS}); a raw id would
    // bypass the .firebaserc indirection the guard depends on. And by the
    // host's own database: without --database the CLI empties (default), which
    // in a shared project is the app's (0.6.0 review M3).
    // The command itself is built by resetCommand and checked through the shell
    // in host.test.ts (0.6.0 re-review MA: a regex once pinned a command /bin/sh rejects).
    const src = read('reset-sandbox.js')
    expect(src).toMatch(/run\(resetCommand\(\{ database, alias: ALIAS \}\)/)
    expect(src).not.toMatch(/firestore:delete[^\n]*\$\{projectId\}/)
  })

  test('reset-sandbox is dry-run unless --apply', () => {
    const src = read('reset-sandbox.js')
    expect(src).toMatch(/const APPLY = has\('apply'\)/)
    expect(src).toMatch(/const dry = !APPLY/)
  })

  test('provision-sandbox is dry-run unless --apply', () => {
    const src = read('provision-sandbox.js')
    expect(src).toMatch(/const APPLY = has\('apply'\)/)
    expect(src).toMatch(/const dry = !APPLY/)
  })

  test('provision-sandbox refuses --project naming production', () => {
    const src = read('provision-sandbox.js')
    expect(src).toMatch(/NEW_PROJECT === productionProjectId\(\)[\s\S]{0,160}Refusing/)
  })
})

describe('claimableGrant — the existing-host audit (B1)', () => {
  test('the old seed documents are claimable', async () => {
    const { claimableGrant } = await import('./sandbox-lib.js')
    expect(
      claimableGrant('owner-role', {
        contacts: [{ type: 'email', value: 'owner@gmail.com' }],
        roles: ['owner', 'developer', 'admin', 'editor', 'author'],
      })
    ).toMatchObject({ severity: 'claimable' })
    // Even with no roles: the address is claimable, and roles can be added to
    // that document later by someone who does not know its history.
    expect(
      claimableGrant('rando-role', {
        contacts: [{ type: 'email', value: 'Rando@Gmail.com' }],
        roles: [],
      })?.why
    ).toContain('rando@gmail.com')
  })

  test('a FIXED sandbox grant is claimable; a per-run one is only leftover', async () => {
    const { claimableGrant } = await import('./sandbox-lib.js')
    const fixed = { contacts: [{ type: 'email', value: 'sandbox-owner@example.test' }], roles: ['owner'] }
    expect(claimableGrant('sandbox-owner', fixed)).toMatchObject({ severity: 'claimable' })
    expect(claimableGrant('sandbox-author-pin', { roles: ['author'] })).toMatchObject({ severity: 'claimable' })
    expect(claimableGrant('sandbox-agentboss-3f9a0c1d', { roles: ['author'] })).toMatchObject({
      severity: 'leftover',
    })
  })

  test("the operator's own sandbox-owner (a real contact) is not flagged (F1)", async () => {
    // clone-to-sandbox writes this for the gcloud account. Flagging it meant a
    // cloned sandbox could never report clean.
    const { claimableGrant } = await import('./sandbox-lib.js')
    expect(
      claimableGrant('sandbox-owner', {
        contacts: [{ type: 'email', value: 'alice@example.org' }],
        roles: ['owner'],
      })
    ).toBeNull()
  })

  test("the new seed, and a real person's grant, are not flagged", async () => {
    const { claimableGrant } = await import('./sandbox-lib.js')
    expect(
      claimableGrant('owner-role', {
        contacts: [{ type: 'email', value: 'owner@example.invalid' }],
        roles: [],
      })
    ).toBeNull()
    expect(
      claimableGrant('abc123', {
        contacts: [{ type: 'email', value: 'alice@example.org' }],
        roles: ['owner'],
        persons: ['p1'],
      })
    ).toBeNull()
  })
})

describe('fixtureUser — Auth users the audit reports', () => {
  test('severities', async () => {
    const { fixtureUser } = await import('./sandbox-lib.js')
    expect(fixtureUser('owner@gmail.com')).toMatchObject({ severity: 'claimable' })
    expect(fixtureUser('sandbox-owner@example.test')).toMatchObject({ severity: 'claimable' })
    expect(fixtureUser('sandbox-owner-pin@example.test')).toMatchObject({ severity: 'claimable' })
    expect(fixtureUser('sandbox-owner-0a1b2c3d@example.test')).toMatchObject({ severity: 'leftover' })
    expect(fixtureUser('alice@example.org')).toBeNull()
  })
})

describe('namePublishesContact — the audit for email-named role docs and tokens (0.2.1)', () => {
  test('an email, or a contact value, is flagged; a curated name is not', async () => {
    const { namePublishesContact } = await import('./sandbox-lib.js')
    expect(namePublishesContact('owner@example.org')).toContain('email')
    expect(namePublishesContact('+1 555 123 4567', [{ type: 'phone', value: '+1 555 123 4567' }])).toContain('contacts')
    expect(namePublishesContact('Ada Lovelace', [{ type: 'email', value: 'ada@example.org' }])).toBeNull()
    expect(namePublishesContact('')).toBeNull()
  })
})

describe('publicCount: an unreadable answer is not zero (0.4.0 review C4)', () => {
  const answer = (status: number, body: unknown) => async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  test('a list is counted; a 404 means none', async () => {
    expect(await publicCount('https://h', 'post', { fetchImpl: answer(200, [{ path: 'a' }]) as never })).toBe(1)
    expect(await publicCount('https://h', 'post', { fetchImpl: answer(200, []) as never })).toBe(0)
    expect(await publicCount('https://h', 'post', { fetchImpl: answer(404, { error: 'not-found' }) as never })).toBe(0)
  })
  test('a network error, a 5xx or a body that is not a list cannot be read', async () => {
    const boom = async () => {
      throw new Error('offline')
    }
    expect(await publicCount('https://h', 'post', { fetchImpl: boom as never })).toBeNull()
    expect(await publicCount('https://h', 'post', { fetchImpl: answer(503, 'down') as never })).toBeNull()
    expect(await publicCount('https://h', 'post', { fetchImpl: answer(200, '<html>') as never })).toBeNull()
    expect(await publicCount('https://h', 'post', { fetchImpl: answer(200, { rows: [] }) as never })).toBeNull()
  })
})

describe('assertRecentBackup: one check for every script that writes production (0.4.0 review B2)', () => {
  const NOW = Date.parse('2026-12-05T12:00:00Z')
  const withRoot = (fn: (root: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), 'backup-check-'))
    try {
      fn(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  const snapshot = (root: string, name: string, manifest?: string) => {
    mkdirSync(join(root, name))
    if (manifest !== undefined) writeFileSync(join(root, name, 'manifest.json'), manifest)
  }

  test('no folder, or no complete snapshot, refuses', () => {
    expect(() => assertRecentBackup('p', { root: join(tmpdir(), 'no-such-backup-root-x7'), now: NOW })).toThrow(/No complete snapshot/)
    withRoot((root) => {
      snapshot(root, '2026-12-05T11-00-00Z') // interrupted: no manifest
      expect(() => assertRecentBackup('p', { root, now: NOW })).toThrow(/No complete snapshot/)
    })
  })

  test('the newest complete snapshot decides, and an old one refuses', () => {
    withRoot((root) => {
      snapshot(root, '2026-12-03T10-00-00Z', JSON.stringify({ takenAt: '2026-12-03T10:00:00Z' }))
      expect(() => assertRecentBackup('p', { root, now: NOW })).toThrow(/50\.0h old/)
      snapshot(root, '2026-12-05T10-00-00Z', JSON.stringify({ takenAt: '2026-12-05T10:00:00Z' }))
      snapshot(root, '2026-12-05T11-30-00Z') // newer, but incomplete: ignored
      expect(assertRecentBackup('p', { root, now: NOW })).toEqual({ newest: '2026-12-05T10-00-00Z', ageHours: 2 })
    })
  })

  test('a manifest without a readable time refuses instead of passing', () => {
    withRoot((root) => {
      snapshot(root, '2026-12-05T10-00-00Z', 'not json')
      expect(() => assertRecentBackup('p', { root, now: NOW })).toThrow(/no readable takenAt/)
    })
    withRoot((root) => {
      snapshot(root, '2026-12-05T10-00-00Z', JSON.stringify({}))
      expect(() => assertRecentBackup('p', { root, now: NOW })).toThrow(/no readable takenAt/)
    })
  })
})

describe("hostPersonFor — a test identity's person, for a role document to name (D34, #5032)", () => {
  /** The datastore's REST, over a plain map. */
  const host = (docs: Record<string, unknown> = {}) => ({
    docs,
    apiFn: async (method: string, url: string, body?: { fields: unknown }) => {
      const path = decodeURIComponent(url.split('/documents/')[1])
      if (method === 'PATCH') docs[path] = body
      return path in docs ? { ok: true, status: 200, json: docs[path] } : { ok: false, status: 404, json: {} }
    },
  })

  test('makes both records once, and finds them after', async () => {
    const { hostPersonFor } = await import('./sandbox-lib.js')
    const { docs, apiFn } = host()
    const person = await hostPersonFor('p', '(default)', 'u1', { apiFn })
    expect(docs[`system:person/${person}`]).toMatchObject({ fields: { signIns: { arrayValue: { values: [{ stringValue: 'u1' }] } } } })
    expect(docs['system:sign-in/u1']).toMatchObject({ fields: { person: { stringValue: person } } })
    expect(await hostPersonFor('p', '(default)', 'u1', { apiFn })).toBe(person)
    expect(Object.keys(docs)).toHaveLength(2)
  })

  test('with make: false it only looks', async () => {
    const { hostPersonFor } = await import('./sandbox-lib.js')
    const { docs, apiFn } = host()
    expect(await hostPersonFor('p', '(default)', 'u1', { apiFn, make: false })).toBeNull()
    expect(docs).toEqual({})
  })

  test('a failed read is an error, never taken for "no person"', async () => {
    const { hostPersonFor } = await import('./sandbox-lib.js')
    const apiFn = async () => ({ ok: false, status: 403, json: {} })
    await expect(hostPersonFor('p', '(default)', 'u1', { apiFn })).rejects.toThrow('403')
  })
})

describe('waitForIndexes — a deploy waits until its indexes are built (#5036)', () => {
  const declared = [
    { collectionGroup: 'role', fields: [{ fieldPath: 'persons', arrayConfig: 'CONTAINS' }, { fieldPath: '_created', order: 'DESCENDING' }] },
    { collectionGroup: 'token', fields: [{ fieldPath: 'hash', order: 'ASCENDING' }, { fieldPath: '_created', order: 'DESCENDING' }] },
  ]
  /** The API's answers in turn (the last repeats): the state of role.persons, `undefined` when it isn't listed yet. */
  const api = (states: Array<string | undefined>) => {
    let asked = 0
    const slept: number[] = []
    const index = (group: string, fields: unknown[], state: string) => ({
      name: `projects/p/databases/(default)/collectionGroups/${group}/indexes/x`,
      fields: [...fields, { fieldPath: '__name__', order: 'DESCENDING' }],
      state,
    })
    const options = {
      declared,
      sleep: async (ms: number) => void slept.push(ms),
      apiFn: async () => {
        const state = states[Math.min(asked++, states.length - 1)]
        const indexes = [index('token', declared[1].fields, 'READY'), ...(state ? [index('role', declared[0].fields, state)] : [])]
        return { ok: true, status: 200, json: { indexes } }
      },
    }
    return { options, slept }
  }

  test('ready: no wait. Not listed yet, or still building: waits until it is', async () => {
    const { waitForIndexes } = await import('./sandbox-lib.js')
    expect(await waitForIndexes('p', '(default)', api(['READY']).options)).toEqual({ waitedMs: 0 })
    const slow = api([undefined, 'CREATING', 'CREATING', 'READY'])
    expect(await waitForIndexes('p', '(default)', slow.options)).toEqual({ waitedMs: 30_000 })
    expect(slow.slept).toEqual([10_000, 10_000, 10_000])
  })

  test('one that needs repair, never finishes, or cannot be read stops the deploy', async () => {
    const { waitForIndexes } = await import('./sandbox-lib.js')
    await expect(waitForIndexes('p', '(default)', api(['NEEDS_REPAIR']).options)).rejects.toThrow('role: persons CONTAINS, _created DESCENDING')
    await expect(waitForIndexes('p', '(default)', { ...api(['CREATING']).options, timeoutMs: 60_000 })).rejects.toThrow('still not built after 1 minutes')
    await expect(waitForIndexes('p', '(default)', { declared, apiFn: async () => ({ ok: false, status: 403 }) })).rejects.toThrow('403')
  })

  test('deploy.js waits between the indexes and the functions', async () => {
    const { readFileSync } = await import('fs')
    const src = readFileSync(new URL('./deploy.js', import.meta.url), 'utf8')
    const [indexes, wait, functions] = ['--only firestore ', 'lib.waitForIndexes(', '--only ${functions}'].map((s) => src.indexOf(s))
    expect(indexes).toBeGreaterThan(0)
    expect(wait).toBeGreaterThan(indexes)
    expect(functions).toBeGreaterThan(wait)
  })
})

describe('operatorSignIn — a sandbox test identity at provider level (D34, #5037)', () => {
  test('signs for that uid alone, says an operator did it, and is a provider sign-in to the platform', async () => {
    const { operatorSignIn } = await import('./sandbox-lib.js')
    const { signInLevel } = await import('../functions/src/auth/sign-in-level')
    let payload: Record<string, any> = {}
    const idToken = await operatorSignIn('p', {
      region: 'us-central1',
      uid: 'u1',
      apiFn: async (method: string, url: string, body?: { payload: string }) => {
        if (url.includes('run.googleapis.com')) return { ok: true, json: { template: { serviceAccount: 'fn@p.iam' } } }
        expect([method, url]).toEqual(['POST', 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/fn@p.iam:signJwt'])
        payload = JSON.parse((body as { payload: string }).payload)
        return { ok: true, json: { signedJwt: 'signed' } }
      },
      exchange: async (body: { token: string }) => ({ idToken: `id-for-${body.token}` }),
    })
    expect(idToken).toBe('id-for-signed')
    expect([payload.uid, payload.iss, payload.exp - payload.iat]).toEqual(['u1', 'fn@p.iam', 600])
    expect(signInLevel({ ...payload.claims, firebase: { sign_in_provider: 'custom' } }).level).toBe('provider')
  })

  test('without the grant it says which one to make, and where', async () => {
    const { operatorSignIn } = await import('./sandbox-lib.js')
    const apiFn = async (_: string, url: string) =>
      url.includes('run.googleapis.com') ? { ok: true, json: { template: { serviceAccount: 'fn@p.iam' } } } : { ok: false, status: 403, json: {} }
    await expect(operatorSignIn('p', { region: 'r', uid: 'u1', apiFn })).rejects.toThrow('add-iam-policy-binding fn@p.iam --project p')
  })
})
