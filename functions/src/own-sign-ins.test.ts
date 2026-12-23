/**
 * Managing one's own sign-ins (D34, #5035), through `/signin` with the real
 * role resolution, so what a sign-in may do afterwards is what is tested. Only
 * Firebase's users are a stand-in (`users`).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, expect, test } from 'bun:test'
import { MemoryStore } from './collections/store'
import { resolvePrincipal } from './collections/principal'
import { devSignIn } from './adapters/local/identity'
import { grantRole } from './role-fixture.suite'
import { addPairedSignIn, ensurePerson, personOf, signInsOf } from './persons'
import { recordSessionsEnded } from './sessions-ended'
import { NOT_THIS_SIGNIN, signinHandler, SIGNIN_ONE_ANSWER } from './signin'
import { OWN_SIGN_IN_ACTIONS, masked } from './own-sign-ins'
import type { SignInLevel } from './auth/sign-in-level'
import type { EmailMessage } from './email'
import type { HttpRequest, HttpResponse } from './http'
import type { IdentityProvider } from './identity'

const HOUR = 3_600_000
const quiet = { warn: () => undefined, error: () => undefined, info: () => undefined }

interface User {
  email?: string
  verified?: boolean
  providers?: string[]
}

/** A client address each, or the tests would share one limit. */
let clients = 0

function harness({ manages = true, onEmailSignIn = null as (() => Promise<void>) | null } = {}) {
  const ip = `198.51.100.${++clients}`
  const store = new MemoryStore()
  const users = new Map<string, User>()
  const outbox: EmailMessage[] = []
  const calls: string[] = []
  const provider = {
    verifyIdToken: async (t: string) => JSON.parse(t),
    customClaims: async () => ({}),
    setCustomClaims: async () => undefined,
    webConfig: async () => ({}),
    signInByEmail: async (email: string) => {
      await onEmailSignIn?.()
      const found = [...users].find(([, u]) => u.email === email)
      const uid = found?.[0] ?? `new-${users.size}`
      const tookOver = found ? found[1].verified === false : false
      users.set(uid, { ...(found?.[1] ?? { providers: ['password'] }), email, verified: true })
      return { uid, customToken: `token-for-${uid}`, tookOver }
    },
    ...(manages
      ? {
          describe: async (uid: string) => {
            const user = users.get(uid)
            return user ? { ...(user.email ? { email: user.email } : {}), providers: user.providers ?? [] } : null
          },
          endSessions: async (uid: string) => void calls.push(`end ${uid}`),
          deleteUser: async (uid: string) => {
            calls.push(`delete ${uid}`)
            users.delete(uid)
          },
        }
      : {}),
  } as unknown as IdentityProvider
  const resolve = (bearer: string) => resolvePrincipal(`Bearer ${bearer}`, { store, verify: async (t: string) => JSON.parse(t), log: quiet } as never)
  const handler = signinHandler({
    store,
    sender: () => ({ name: 'stub', send: async (m) => void outbox.push(m) }),
    identity: () => provider,
    linkPage: 'https://app.example.test/signin',
    roles: async (req) => {
      const h = (req as unknown as { headers: { authorization?: string } }).headers.authorization
      return h ? resolve(h) : ({ name: '', contacts: [], roles: [] } as never)
    },
  })
  /** Someone's session: `ago` ms since they signed in. */
  const as = (uid: string, level: SignInLevel = 'basic', ago = 0) => JSON.stringify({ uid, ...devSignIn(level, Date.now() - ago) })
  const ask = (body: unknown, session?: string) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((done) => {
      let status = 200
      const res = {
        statusCode: 200,
        set: () => res,
        removeHeader: () => undefined,
        status: (code: number) => {
          status = res.statusCode = code
          return res
        },
        json: (b: Record<string, unknown>) => (done({ status, body: b }), res),
        send: (b: Record<string, unknown>) => (done({ status, body: b }), res),
      }
      const req = { method: 'POST', body, query: {}, headers: session ? { authorization: session } : {}, ip }
      void handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
    })
  const code = () => /is (\d{6})/.exec(outbox.at(-1)?.text ?? '')?.[1] ?? ''
  /** Link `email` to the session's person: both steps, the last answer. */
  const link = async (session: string, email: string) => {
    const sent = await ask({ action: 'send', email, link: true }, session)
    return sent.status === 200 ? ask({ action: 'verify', email, code: code(), link: true }, session) : sent
  }
  /** A person with these sign-ins, the first of them how they began. */
  const person = async (first: string, user: User, roles: string[] = []) => {
    users.set(first, { verified: true, ...user })
    if (roles.length) await grantRole(store, `role-${first}`, first, roles)
    return ensurePerson(store, first)
  }
  const pair = (approver: string, uid: string, device = 'Safari on macOS') => {
    users.set(uid, {})
    return addPairedSignIn(store, { approver, approvedAt: Date.now(), uid, device })
  }
  const rolesOf = async (session: string) => [...(await resolve(session)).roles].sort()
  /** Everything stored but the codes sent, to show that nothing changed. */
  const snapshot = async () => {
    const all: Record<string, unknown> = {}
    for (const path of store.paths().filter((p) => !p.startsWith('system:signin/'))) all[path] = (await store.get(path)).data
    return JSON.stringify(all)
  }
  const uidOf = (email: string) => [...users].find(([, u]) => u.email === email)?.[0] ?? ''
  return { store, users, outbox, calls, ask, as, link, person, pair, rolesOf, snapshot, code, uidOf }
}

const GOOGLE = ['google.com']
const EMAIL = ['password']

describe('adding an address (link: true)', () => {
  test('signed in, then the code from the address: it is another way into the same person, and the session goes on', async () => {
    const h = harness()
    const ada = await h.person('ada', { providers: GOOGLE, email: 'ada@example.test' })
    expect(await h.link(h.as('ada'), ' New@Example.test ')).toEqual({ status: 200, body: { linked: true } })
    const added = h.uidOf('new@example.test')
    expect(await personOf(h.store, added)).toBe(ada)
    expect(await signInsOf(h.store, ada)).toEqual(['ada', added])
    expect((await h.store.get(`system:sign-in/${added}`)).data).toMatchObject({ by: 'link', approvedBy: 'ada' })
    expect(h.calls).toEqual([])
    // Asked again, it is so already.
    expect((await h.link(h.as('ada'), 'new@example.test')).body).toEqual({ linked: true })
    expect(await signInsOf(h.store, ada)).toEqual(['ada', added])
  })

  test('the email carries the code alone and says what it does: a link would sign a browser in and spend it', async () => {
    const h = harness()
    await h.person('ada', { providers: GOOGLE })
    await h.ask({ action: 'send', email: 'new@example.test', link: true }, h.as('ada'))
    expect(h.outbox[0].text).not.toContain('https://')
    expect(h.outbox[0].text).toContain('add this address to your account')
    await h.ask({ action: 'send', email: 'new@example.test' }, h.as('ada'))
    expect(h.outbox[1].text).toContain('https://app.example.test/signin#')
  })

  test('an address that is somebody else’s is refused, and nothing changes: not joined, not moved, whoever either of them is', async () => {
    const answers = []
    for (const roles of [[], ['author'], ['owner']]) {
      const h = harness()
      await h.person('ada', { providers: GOOGLE })
      await h.person('bob', { providers: EMAIL, email: 'bob@example.test' }, roles)
      const before = await h.snapshot()
      answers.push(await h.link(h.as('ada'), 'bob@example.test'))
      expect(await h.snapshot()).toBe(before)
    }
    for (const answer of answers) expect(answer).toEqual({ status: 409, body: { error: 'address-taken', message: 'that address already signs in to another account' } })
  })

  test('nothing is joined unless asked: verifying a code while signed in signs in, as another person', async () => {
    const h = harness()
    const ada = await h.person('ada', { providers: GOOGLE })
    await h.ask({ action: 'send', email: 'new@example.test' }, h.as('ada'))
    const r = await h.ask({ action: 'verify', email: 'new@example.test', code: h.code() }, h.as('ada'))
    expect(r.body).toEqual({ customToken: `token-for-${h.uidOf('new@example.test')}` })
    expect(await signInsOf(h.store, ada)).toEqual(['ada'])
    expect(await personOf(h.store, h.uidOf('new@example.test'))).toBeNull()
  })

  test('a code does what its email said and nothing else: not signing in, not for another account, and a sign-in code links nothing', async () => {
    const h = harness()
    await h.person('ada', { providers: GOOGLE })
    await h.person('eve', { providers: GOOGLE })
    const email = 'new@example.test'
    await h.ask({ action: 'send', email, link: true }, h.as('ada'))
    const verify = { action: 'verify', email, code: h.code() }
    expect((await h.ask(verify)).status).toBe(SIGNIN_ONE_ANSWER.status)
    expect((await h.ask(verify, h.as('ada'))).status).toBe(400)
    expect((await h.ask({ ...verify, link: true }, h.as('eve'))).status).toBe(400)
    // None of that spent it.
    expect((await h.ask({ ...verify, link: true }, h.as('ada'))).body).toEqual({ linked: true })

    await h.ask({ action: 'send', email: 'other@example.test' }, h.as('ada'))
    expect((await h.ask({ action: 'verify', email: 'other@example.test', code: h.code(), link: true }, h.as('ada'))).status).toBe(400)
    expect(h.uidOf('other@example.test')).toBe('')
  })

  test('someone who can use a role must have signed in within minutes; no code is sent otherwise', async () => {
    const h = harness()
    await h.person('ada', { providers: GOOGLE }, ['author'])
    const r = await h.link(h.as('ada', 'provider', HOUR), 'new@example.test')
    expect([r.status, r.body.requires]).toEqual([403, { level: 'basic', fresh: true }])
    expect(h.outbox).toEqual([])
    expect((await h.link(h.as('ada', 'provider'), 'new@example.test')).body).toEqual({ linked: true })
  })

  test('asked of nobody else: a session that can’t see its person’s role gets what someone with none gets (D35)', async () => {
    const answers = []
    for (const roles of [['owner'], []]) {
      const h = harness()
      await h.person('ada', { providers: GOOGLE, email: 'ada@example.test' }, roles)
      answers.push(await h.link(h.as('ada', 'basic', HOUR), 'new@example.test'))
    }
    expect(answers[0]).toEqual({ status: 200, body: { linked: true } })
    expect(answers[1]).toEqual(answers[0])
  })

  test('what is added reaches weak roles and no strong one, however strongly it signs in later', async () => {
    const h = harness()
    await h.person('ada', { providers: GOOGLE }, ['owner', 'author'])
    expect(await h.rolesOf(h.as('ada', 'provider'))).toEqual(['author', 'owner'])
    await h.link(h.as('ada', 'provider'), 'new@example.test')
    const added = h.uidOf('new@example.test')
    for (const level of ['basic', 'provider', 'passkey'] as const) expect([level, await h.rolesOf(h.as(added, level))]).toEqual([level, ['author']])
    // And the sign-in it was added from keeps them.
    expect(await h.rolesOf(h.as('ada', 'provider'))).toEqual(['author', 'owner'])
  })

  test('a session ended while the code was being checked adds nothing', async () => {
    let end = async () => undefined as void
    const h = harness({ onEmailSignIn: () => end() })
    const ada = await h.person('ada', { providers: GOOGLE })
    end = () => recordSessionsEnded(h.store, 'ada', Date.now() + 1)
    expect((await h.link(h.as('ada'), 'new@example.test')).status).toBe(401)
    expect(await signInsOf(h.store, ada)).toEqual(['ada'])
  })
})

describe('removing one (unlink)', () => {
  const twoWays = async (roles: string[] = []) => {
    const h = harness()
    const ada = await h.person('ada', { providers: EMAIL, email: 'old@example.test' }, roles)
    await h.link(h.as('ada', 'basic'), 'new@example.test')
    return { h, ada, added: h.uidOf('new@example.test') }
  }

  test('changing your address: add the new one, sign in with it, remove the old', async () => {
    const { h, ada, added } = await twoWays()
    expect(await h.ask({ action: 'unlink', email: 'OLD@example.test' }, h.as(added))).toEqual({ status: 200, body: { unlinked: true } })
    expect(await signInsOf(h.store, ada)).toEqual([added])
    expect(await personOf(h.store, added)).toBe(ada)
    // It is over for the old one: ended, deleted, and nobody's.
    expect(h.calls).toEqual(['end ada', 'delete ada'])
    expect((await h.store.get('system:sign-in/ada')).exists).toBe(false)
    expect((await h.store.get('system:sessions-ended/ada')).exists).toBe(true)
  })

  test('not the one you are using, not somebody else’s, not nothing', async () => {
    const { h, ada, added } = await twoWays()
    await h.person('bob', { providers: EMAIL, email: 'bob@example.test' })
    for (const mine of [{ email: 'new@example.test' }, { signIn: added }]) expect((await h.ask({ action: 'unlink', ...mine }, h.as(added))).status).toBe(409)
    for (const other of [{ email: 'bob@example.test' }, { signIn: 'bob' }, { email: 'nobody@example.test' }]) {
      expect(await h.ask({ action: 'unlink', ...other }, h.as(added))).toEqual({ status: 404, body: { error: 'not-found', message: 'you have no such sign-in' } })
    }
    for (const bad of [{}, { email: 'x' }, { signIn: 7 }]) expect((await h.ask({ action: 'unlink', ...bad }, h.as(added))).status).toBe(400)
    expect(await signInsOf(h.store, ada)).toEqual(['ada', added])
    expect(h.calls).toEqual([])
  })

  test('a weaker sign-in can’t remove a stronger one, nor one that isn’t authorised one that is', async () => {
    const h = harness()
    const ada = await h.person('ada', { providers: GOOGLE, email: 'ada@example.test' })
    await h.link(h.as('ada', 'provider'), 'old@example.test')
    const old = h.uidOf('old@example.test')
    // The forgotten throwaway address, taken over (D34's own case).
    expect((await h.ask({ action: 'unlink', signIn: 'ada' }, h.as(old, 'basic'))).status).toBe(403)
    expect(await signInsOf(h.store, ada)).toEqual(['ada', old])
    // The other way round it goes.
    expect((await h.ask({ action: 'unlink', email: 'old@example.test' }, h.as('ada', 'provider'))).body).toEqual({ unlinked: true })

    // An admin's own address is authorised; the address added to it isn't.
    const second = await twoWays(['admin'])
    expect((await second.h.store.get('system:sign-in/ada')).data.authorised).toBeString()
    expect((await second.h.ask({ action: 'unlink', signIn: 'ada' }, second.h.as(second.added, 'basic'))).status).toBe(403)
  })

  test('a paired device goes by its id, from any of your own sign-ins', async () => {
    const h = harness()
    const ada = await h.person('ada', { providers: EMAIL, email: 'ada@example.test' })
    await h.pair('ada', 'tablet')
    expect((await h.ask({ action: 'unlink', signIn: 'tablet' }, h.as('ada'))).body).toEqual({ unlinked: true })
    expect(h.calls).toEqual(['end tablet', 'delete tablet'])
    expect(await signInsOf(h.store, ada)).toEqual(['ada'])
  })

  test('someone who can use a role must have signed in within minutes', async () => {
    const { h, added } = await twoWays(['author'])
    const r = await h.ask({ action: 'unlink', signIn: added }, h.as('ada', 'basic', HOUR))
    expect([r.status, r.body.requires]).toEqual([403, { level: 'basic', fresh: true }])
    expect((await h.ask({ action: 'unlink', signIn: added }, h.as('ada', 'basic'))).body).toEqual({ unlinked: true })
  })
})

describe('which may use your strong roles (authorise, withdraw)', () => {
  /** An owner with two Google accounts, the first authorised by use. */
  const owner = async () => {
    const h = harness()
    const ada = await h.person('ada', { providers: GOOGLE, email: 'ada@example.test' }, ['owner'])
    await h.rolesOf(h.as('ada', 'provider'))
    h.users.set('work', { providers: GOOGLE, email: 'work@example.test', verified: true })
    await h.link(h.as('ada', 'provider'), 'work@example.test')
    return { h, ada }
  }
  const strong = (h: ReturnType<typeof harness>, uid: string) => h.as(uid, 'provider')

  test('the added one gets the role when the first says so, and loses it again', async () => {
    const { h } = await owner()
    expect(await h.rolesOf(strong(h, 'work'))).toEqual([])
    expect(await h.ask({ action: 'authorise', signIn: 'work' }, strong(h, 'ada'))).toEqual({ status: 200, body: { authorised: true } })
    expect(await h.rolesOf(strong(h, 'work'))).toEqual(['owner'])
    // Still only at the level the role needs.
    expect(await h.rolesOf(h.as('work', 'basic'))).toEqual([])
    expect(await h.ask({ action: 'withdraw', signIn: 'work' }, strong(h, 'ada'))).toEqual({ status: 200, body: { withdrawn: true } })
    expect(await h.rolesOf(strong(h, 'work'))).toEqual([])
    expect(await h.rolesOf(strong(h, 'ada'))).toEqual(['owner'])
  })

  test('one that isn’t authorised can’t do either, whatever its strength', async () => {
    const { h } = await owner()
    const before = await h.snapshot()
    for (const ask of [{ action: 'authorise', signIn: 'work' }, { action: 'withdraw', signIn: 'ada' }]) {
      expect(await h.ask(ask, strong(h, 'work'))).toEqual({ status: 403, body: { error: 'forbidden', message: NOT_THIS_SIGNIN } })
    }
    expect(await h.snapshot()).toBe(before)
  })

  test('the last one can’t be withdrawn: the role would be out of reach', async () => {
    const { h } = await owner()
    expect((await h.ask({ action: 'withdraw', signIn: 'ada' }, strong(h, 'ada'))).status).toBe(409)
    await h.ask({ action: 'authorise', signIn: 'work' }, strong(h, 'ada'))
    expect((await h.ask({ action: 'withdraw', signIn: 'ada' }, strong(h, 'ada'))).body).toEqual({ withdrawn: true })
    expect(await h.rolesOf(strong(h, 'work'))).toEqual(['owner'])
  })

  test('both need a provider sign-in from the last few minutes, of everyone alike: role or none', async () => {
    const { h } = await owner()
    await h.person('bob', { providers: GOOGLE, email: 'bob@example.test' })
    for (const action of ['authorise', 'withdraw']) {
      for (const [level, ago] of [['basic', 0], ['provider', HOUR]] as const) {
        const ask = (uid: string, signIn: string) => h.ask({ action, signIn }, h.as(uid, level, ago))
        const answer = await ask('ada', 'work')
        expect([answer.status, answer.body.requires]).toEqual([403, { level: 'provider', fresh: true }])
        expect(await ask('bob', 'bob')).toEqual(answer)
      }
    }
  })

  test('when none is yet, the strongest chooses (D34: the first time)', async () => {
    const h = harness()
    await h.person('ada', { providers: EMAIL, email: 'ada@example.test' })
    h.users.set('work', { providers: GOOGLE, email: 'work@example.test', verified: true })
    await h.link(h.as('ada'), 'work@example.test')
    // Made the owner with two ways in: neither has the role until one is chosen.
    const ada = await personOf(h.store, 'ada')
    await h.store.set('role/late', { name: 'Ada', roles: ['owner'], persons: [ada], contacts: [], _created: 'x' })
    expect(await h.rolesOf(strong(h, 'work'))).toEqual([])
    expect((await h.ask({ action: 'authorise', signIn: 'work' }, strong(h, 'work'))).body).toEqual({ authorised: true })
    expect(await h.rolesOf(strong(h, 'work'))).toEqual(['owner'])
  })

  test('a paired device never is', async () => {
    const { h } = await owner()
    await h.pair('ada', 'tablet')
    const r = await h.ask({ action: 'authorise', signIn: 'tablet' }, strong(h, 'ada'))
    expect(r).toEqual({ status: 409, body: { error: 'conflict', message: "a paired device can't be authorised: sign in on it yourself" } })
    expect((await h.store.get('system:sign-in/tablet')).data.authorised).toBeUndefined()
  })
})

describe('listing them (sign-ins)', () => {
  test('each with how it signs in, a masked address or the device, and which is yours now', async () => {
    const h = harness()
    await h.person('ada', { providers: GOOGLE, email: 'ada@example.test' })
    await h.pair('ada', 'tablet', 'Safari on iPadOS')
    await h.link(h.as('ada'), 'new@example.test')
    const { signIns } = (await h.ask({ action: 'sign-ins' }, h.as('ada'))).body as { signIns: Array<Record<string, unknown>> }
    const seen = signIns.map(({ since, ...rest }) => (expect(since).toBeString(), rest)).sort((a, b) => String(a.how).localeCompare(String(b.how)))
    expect(seen).toEqual([
      { id: h.uidOf('new@example.test'), how: 'email', address: 'n…@example.test', current: false },
      { id: 'ada', how: 'Google', address: 'a…@example.test', current: true },
      { id: 'tablet', how: 'paired device', device: 'Safari on iPadOS', current: false },
    ])
    expect(masked('x@example.test')).toBe('x…@example.test')
  })

  test('which are authorised shows only to one that is (D35)', async () => {
    const h = harness()
    await h.person('ada', { providers: GOOGLE, email: 'ada@example.test' }, ['owner'])
    await h.rolesOf(h.as('ada', 'provider'))
    await h.link(h.as('ada', 'provider'), 'new@example.test')
    const list = async (session: string) => ((await h.ask({ action: 'sign-ins' }, session)).body as { signIns: Array<Record<string, unknown>> }).signIns
    expect((await list(h.as('ada', 'provider'))).map((s) => [s.how, s.authorised]).sort()).toEqual([['Google', true], ['email', false]])
    for (const s of await list(h.as(h.uidOf('new@example.test')))) expect(s).not.toHaveProperty('authorised')
  })

  test('someone with nothing here yet has nothing to list', async () => {
    const h = harness()
    h.users.set('new', { providers: GOOGLE })
    expect((await h.ask({ action: 'sign-ins' }, h.as('new'))).body).toEqual({ signIns: [] })
  })
})

describe('who may', () => {
  const everything = [
    { action: 'send', email: 'new@example.test', link: true },
    { action: 'verify', email: 'new@example.test', code: '123456', link: true },
    ...OWN_SIGN_IN_ACTIONS.map((action) => ({ action, signIn: 'ada', email: 'ada@example.test' })),
  ]

  test('not a paired device: a phished one could let itself back in, or shut its owner out', async () => {
    const h = harness()
    await h.person('ada', { providers: GOOGLE, email: 'ada@example.test' }, ['owner'])
    await h.pair('ada', 'tablet')
    const before = await h.snapshot()
    // Whatever its token says: one given an address of its own signs in at `basic`.
    for (const level of ['paired', 'basic', 'provider'] as const) {
      for (const ask of everything) {
        const r = await h.ask(ask, h.as('tablet', level))
        expect([level, ask.action, r.status, r.body.message]).toEqual([level, ask.action, 403, NOT_THIS_SIGNIN])
      }
    }
    expect(await h.snapshot()).toBe(before)
    expect([h.outbox, h.calls]).toEqual([[], []])
  })

  test('an unsigned caller gets the one answer (D35, #5065)', async () => {
    const h = harness()
    for (const ask of everything) expect(await h.ask(ask)).toEqual({ status: SIGNIN_ONE_ANSWER.status, body: SIGNIN_ONE_ANSWER.body as never })
    expect(h.outbox).toEqual([])
  })

  test('a host whose identity provider can’t manage accounts says so', async () => {
    const h = harness({ manages: false })
    await h.person('ada', { providers: GOOGLE })
    for (const action of OWN_SIGN_IN_ACTIONS) expect((await h.ask({ action, signIn: 'ada' }, h.as('ada'))).status).toBe(404)
  })
})

describe('an account made for an address its maker never proved, once the address’s holder comes', () => {
  const holderSignsIn = async (h: ReturnType<typeof harness>, email: string) => {
    await h.ask({ action: 'send', email })
    return h.ask({ action: 'verify', email, code: h.code() })
  }

  test('devices its maker paired to it are removed', async () => {
    const h = harness()
    const made = await h.person('squatted', { providers: EMAIL, email: 'vic@example.test', verified: false })
    await h.pair('squatted', 'squatter-phone')
    expect((await holderSignsIn(h, 'vic@example.test')).body).toEqual({ customToken: 'token-for-squatted' })
    expect(await signInsOf(h.store, made)).toEqual(['squatted'])
    expect(h.calls).toEqual(['end squatter-phone', 'delete squatter-phone'])
    expect((await h.store.get('system:sessions-ended/squatter-phone')).exists).toBe(true)
  })

  test('a maker who proved an address of their own keeps their person, and the holder starts with nothing: neither gets the other’s', async () => {
    const h = harness()
    const maker = await h.person('typo', { providers: EMAIL, email: 'vic@example.test', verified: false }, ['author'])
    await h.link(h.as('typo'), 'maker@example.test')
    const own = h.uidOf('maker@example.test')
    expect((await holderSignsIn(h, 'vic@example.test')).status).toBe(200)
    expect(await signInsOf(h.store, maker)).toEqual([own])
    expect(await personOf(h.store, 'typo')).toBeNull()
    expect(await h.rolesOf(h.as('typo'))).toEqual([])
    expect(await h.rolesOf(h.as(own))).toEqual(['author'])
    expect(h.calls).toEqual([])
  })
})
