/**
 * `/signin` (#4840): emailed codes that end in a custom token, against an
 * in-memory store, a stub sender and a stub identity provider.
 */
import { describe, expect, test } from 'bun:test'
import { MemoryStore } from './collections/store'
import {
  checkCode,
  issueCode,
  normaliseEmail,
  signinHandler,
  CODE_TTL_MS,
  MAX_ATTEMPTS,
  MAX_SENDS_PER_HOUR,
  SIGNIN_COLLECTION,
} from './signin'
import { emailSenderFrom, OUTBOX_COLLECTION, type EmailMessage, type EmailSender } from './email'
import type { IdentityProvider } from './identity'
import type { HttpRequest, HttpResponse } from './http'

describe('normaliseEmail', () => {
  test('trimmed and lower-cased; anything else is not an address', () => {
    expect(normaliseEmail('  Ada@Example.TEST ')).toBe('ada@example.test')
    for (const bad of ['', 'ada', 'ada@', '@example.test', 'ada@example', 'a b@example.test', 'ada@example..test', 42, null, `${'a'.repeat(250)}@example.test`]) {
      expect(normaliseEmail(bad)).toBeNull()
    }
  })
})

describe('codes: once, for five minutes, five tries, five an hour', () => {
  const at = (ms: number) => ({ now: () => ms })

  test('the right code works once', async () => {
    const store = new MemoryStore()
    const code = await issueCode('ada@example.test', { store, ...at(0), newCode: () => '123456' })
    expect(code).toBe('123456')
    expect(await checkCode('ada@example.test', '123456', { store, ...at(1000) })).toBe('ok')
    expect(await checkCode('ada@example.test', '123456', { store, ...at(2000) })).toBe('expired')
  })

  test('only a salted hash is kept, under a hash of the address', async () => {
    const store = new MemoryStore()
    await issueCode('ada@example.test', { store, ...at(0), newCode: () => '123456' })
    const docs = await store.query(SIGNIN_COLLECTION, { orderBy: '~' })
    expect(docs).toHaveLength(1)
    const text = JSON.stringify(docs)
    expect(text).not.toContain('123456')
    expect(text).not.toContain('ada@example.test')
  })

  test('it expires after five minutes', async () => {
    const store = new MemoryStore()
    await issueCode('ada@example.test', { store, ...at(0), newCode: () => '123456' })
    expect(await checkCode('ada@example.test', '123456', { store, ...at(CODE_TTL_MS) })).toBe('expired')
  })

  test('five wrong tries use it up, the right code included', async () => {
    const store = new MemoryStore()
    await issueCode('ada@example.test', { store, ...at(0), newCode: () => '123456' })
    const results = []
    for (let i = 0; i < MAX_ATTEMPTS; i++) results.push(await checkCode('ada@example.test', '000000', { store, ...at(1) }))
    expect(results).toEqual(['wrong', 'wrong', 'wrong', 'wrong', 'exhausted'])
    expect(await checkCode('ada@example.test', '123456', { store, ...at(2) })).toBe('exhausted')
  })

  test('a new code replaces the last; codes are per address', async () => {
    const store = new MemoryStore()
    await issueCode('ada@example.test', { store, ...at(0), newCode: () => '111111' })
    await issueCode('ada@example.test', { store, ...at(1), newCode: () => '222222' })
    expect(await checkCode('ada@example.test', '111111', { store, ...at(2) })).toBe('wrong')
    expect(await checkCode('bob@example.test', '222222', { store, ...at(3) })).toBe('expired')
    expect(await checkCode('ada@example.test', '222222', { store, ...at(4) })).toBe('ok')
  })

  test('five codes an hour to one address', async () => {
    const store = new MemoryStore()
    for (let i = 0; i < MAX_SENDS_PER_HOUR; i++) expect(await issueCode('ada@example.test', { store, ...at(i * 1000) })).not.toBeNull()
    expect(await issueCode('ada@example.test', { store, ...at(10_000) })).toBeNull()
    expect(await issueCode('bob@example.test', { store, ...at(10_000) })).not.toBeNull()
    expect(await issueCode('ada@example.test', { store, ...at(3_600_001) })).not.toBeNull()
  })
})

describe('email senders', () => {
  test('EMAIL_SENDER=test keeps messages in system:outbox; unset or unknown sends nothing', async () => {
    const store = new MemoryStore()
    expect(emailSenderFrom({}, store)).toBeNull()
    expect(emailSenderFrom({ EMAIL_SENDER: 'carrier-pigeon' }, store)).toBeNull()
    const sender = emailSenderFrom({ EMAIL_SENDER: 'test' }, store)
    await sender?.send({ to: 'ada@example.test', subject: 's', text: 't' })
    const [doc] = await store.query(OUTBOX_COLLECTION, { orderBy: '~' })
    expect(doc.data).toMatchObject({ to: 'ada@example.test', subject: 's', text: 't', sender: 'test' })
  })
})

// --- the endpoint ----------------------------------------------------------

function call(handler: ReturnType<typeof signinHandler>, body: unknown, method = 'POST') {
  const sent = { status: 200, headers: {} as Record<string, string>, body: undefined as unknown }
  return new Promise<typeof sent>((resolve) => {
    const res = {
      set(name: string, value: string) {
        sent.headers[name.toLowerCase()] = value
        return res
      },
      status(code: number) {
        sent.status = code
        return res
      },
      json(b: unknown) {
        sent.body = b
        resolve(sent)
        return res
      },
      send(b: unknown) {
        sent.body = b
        resolve(sent)
        return res
      },
    }
    const req = { method, body, query: {}, headers: {}, ip: '198.51.100.7' }
    void handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
  })
}

function harness({ sender = true, mints = true, disabled = false, linkPage = null as string | null } = {}) {
  const store = new MemoryStore()
  const outbox: EmailMessage[] = []
  const signedIn: string[] = []
  const testSender: EmailSender = { name: 'stub', send: async (m) => void outbox.push(m) }
  const provider = {
    verifyIdToken: async () => ({ uid: 'x' }),
    customClaims: async () => ({}),
    setCustomClaims: async () => undefined,
    webConfig: async () => ({}),
    ...(mints
      ? {
          signInByEmail: async (email: string) => {
            if (disabled) throw Object.assign(new Error('disabled'), { code: 'auth/user-disabled' })
            signedIn.push(email)
            return { uid: `uid-${email}`, customToken: `token-for-${email}`, created: true }
          },
        }
      : {}),
  } as IdentityProvider
  const handler = signinHandler({ store, sender: () => (sender ? testSender : null), identity: () => provider, appName: 'Longtime', linkPage })
  const lastCode = () => /code is (\d{6})/.exec(outbox.at(-1)?.text ?? '')?.[1] ?? ''
  return { handler, outbox, signedIn, lastCode }
}

describe('POST /signin', () => {
  test('send, then verify: a custom token for the address, as typed or not', async () => {
    const { handler, outbox, signedIn, lastCode } = harness()
    const sent = await call(handler, { action: 'send', email: 'Ada@Example.test' })
    expect([sent.status, sent.body]).toEqual([200, { sent: true, expiresInSeconds: 300 }])
    expect(outbox[0]).toMatchObject({ to: 'ada@example.test', subject: 'Longtime: your sign-in code' })
    expect(outbox[0].subject).not.toMatch(/\d{6}/)
    const verified = await call(handler, { action: 'verify', email: 'ada@example.test', code: lastCode() })
    expect([verified.status, verified.body]).toEqual([200, { customToken: 'token-for-ada@example.test' }])
    expect(signedIn).toEqual(['ada@example.test'])
    const again = await call(handler, { action: 'verify', email: 'ada@example.test', code: lastCode() })
    expect(again.status).toBe(400)
  })

  test('a wrong code, a malformed one, too many', async () => {
    const { handler, lastCode, signedIn } = harness()
    await call(handler, { action: 'send', email: 'ada@example.test' })
    const wrong = lastCode() === '000000' ? '111111' : '000000'
    expect((await call(handler, { action: 'verify', email: 'ada@example.test', code: wrong })).status).toBe(400)
    expect((await call(handler, { action: 'verify', email: 'ada@example.test', code: '12345' })).status).toBe(400)
    expect((await call(handler, { action: 'verify', email: 'ada@example.test', code: 123456 })).status).toBe(400)
    for (let i = 0; i < MAX_ATTEMPTS - 2; i++) await call(handler, { action: 'verify', email: 'ada@example.test', code: wrong })
    expect((await call(handler, { action: 'verify', email: 'ada@example.test', code: wrong })).status).toBe(429)
    expect((await call(handler, { action: 'verify', email: 'ada@example.test', code: lastCode() })).status).toBe(429)
    expect(signedIn).toEqual([])
  })

  test('send answers the same whether or not the address has an account: it never asks the identity provider (#5061)', async () => {
    const asked: string[] = []
    const recorded = (name: string) => async () => {
      asked.push(name)
      throw new Error(`send asked the identity provider: ${name}`)
    }
    const provider = Object.fromEntries(
      ['verifyIdToken', 'customClaims', 'setCustomClaims', 'webConfig', 'signInByEmail', 'tokenFor', 'endSessions', 'deleteUser'].map((name) => [name, recorded(name)])
    ) as unknown as IdentityProvider
    const outbox: EmailMessage[] = []
    const handler = signinHandler({ store: new MemoryStore(), sender: () => ({ name: 'stub', send: async (m) => void outbox.push(m) }), identity: () => provider })
    const known = await call(handler, { action: 'send', email: 'has-an-account@example.test' })
    const unknown = await call(handler, { action: 'send', email: 'nobody@example.test' })
    expect([known.status, known.body]).toEqual([200, { sent: true, expiresInSeconds: 300 }])
    expect([unknown.status, unknown.body]).toEqual([known.status, known.body])
    expect(asked).toEqual([])
    expect(outbox).toHaveLength(2)
  })

  test('the sixth code in an hour is refused', async () => {
    const { handler, outbox } = harness()
    for (let i = 0; i < MAX_SENDS_PER_HOUR; i++) expect((await call(handler, { action: 'send', email: 'ada@example.test' })).status).toBe(200)
    const sixth = await call(handler, { action: 'send', email: 'ada@example.test' })
    expect(sixth.status).toBe(429)
    expect(outbox).toHaveLength(MAX_SENDS_PER_HOUR)
  })

  test('a disabled account is refused after the code', async () => {
    const { handler, lastCode } = harness({ disabled: true })
    await call(handler, { action: 'send', email: 'ada@example.test' })
    expect((await call(handler, { action: 'verify', email: 'ada@example.test', code: lastCode() })).status).toBe(403)
  })

  test('off unless set up: no sender, or an identity provider that cannot mint tokens', async () => {
    for (const setup of [{ sender: false }, { mints: false }]) {
      const { handler, outbox } = harness(setup)
      const r = await call(handler, { action: 'send', email: 'ada@example.test' })
      expect(r.status).toBe(404)
      // Off, and not why: the reason names the host's configuration (#5061).
      expect((r.body as { message: string }).message).toBe('email sign-in is not available on this host')
      expect(outbox).toEqual([])
    }
  })

  test('the request shape, and CORS for a page in a shell (no cookies, so any origin)', async () => {
    const { handler } = harness()
    expect((await call(handler, { action: 'send', email: 'nope' })).status).toBe(400)
    expect((await call(handler, { action: 'dance', email: 'ada@example.test' })).status).toBe(400)
    expect((await call(handler, undefined)).status).toBe(400)
    expect((await call(handler, {}, 'GET')).status).toBe(403)
    const preflight = await call(handler, {}, 'OPTIONS')
    expect(preflight.status).toBe(204)
    expect(preflight.headers['access-control-allow-origin']).toBe('*')
    expect(preflight.headers['access-control-allow-methods']).toContain('POST')
  })
})

describe('the sign-in link (SIGNIN_LINK_PAGE)', () => {
  test('the email carries the code and, when the host names its page, a link with both in the fragment', async () => {
    const { handler, outbox, lastCode, signedIn } = harness({ linkPage: 'https://app.example/code' })
    await call(handler, { action: 'send', email: 'Ada+pods@Example.test' })
    const code = lastCode()
    expect(outbox[0].text).toContain(`https://app.example/code#email=ada%2Bpods%40example.test&code=${code}`)
    expect(outbox[0].text).toContain('for 5 minutes')
    // The page sends what the fragment holds to verify, like a typed code, and it is used up.
    const fragment = new URLSearchParams(/#(.*)$/m.exec(outbox[0].text.split('\n').find((l) => l.includes('#email=')) ?? '')?.[1] ?? '')
    const verified = await call(handler, { action: 'verify', email: fragment.get('email'), code: fragment.get('code') })
    expect(verified.status).toBe(200)
    expect(signedIn).toEqual(['ada+pods@example.test'])
    expect((await call(handler, { action: 'verify', email: 'ada+pods@example.test', code })).status).toBe(400)
  })

  test('without a page, the code alone, as before', async () => {
    const { handler, outbox } = harness()
    await call(handler, { action: 'send', email: 'ada@example.test' })
    expect(outbox[0].text).not.toContain('http')
  })

  test('the page is an https URL of its own: no query, no fragment, no credentials', async () => {
    const { signinLinkPage } = await import('./signin')
    expect(signinLinkPage('https://app.example/code')).toBe('https://app.example/code')
    for (const bad of [undefined, '', 'http://app.example/code', 'https://app.example/code?x=1', 'https://app.example/code#x', 'https://u:p@app.example/code', 'https://localhost/code', 'not a url']) {
      expect(signinLinkPage(bad)).toBeNull()
    }
  })
})

describe('a page setting that is set but unusable says so (0.8.0 review F4)', () => {
  test('unset reads as unset; malformed reads as set but invalid, never as unset', async () => {
    const { pageSettingProblem } = await import('./signin')
    expect(pageSettingProblem('SIGNIN_PAIR_PAGE', undefined)).toBe('no SIGNIN_PAIR_PAGE')
    expect(pageSettingProblem('SIGNIN_PAIR_PAGE', 'https://app.example/pair')).toBeNull()
    expect(pageSettingProblem('SIGNIN_PAIR_PAGE', 'http://app.example/pair')).toContain('set but invalid')
    expect(pageSettingProblem('SIGNIN_LINK_PAGE', 'https://app.example/code?x=1')).toContain('set but invalid')
  })
})
