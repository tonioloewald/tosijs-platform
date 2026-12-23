/**
 * Pairing (D33): a signed-in device signs in another by QR code or a typed
 * code, through POST /signin.
 *
 * Run: cd functions && bun test src/pairing.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import type { HttpRequest, HttpResponse } from './http'
import type { IdentityProvider } from './identity'
import { MemoryStore } from './collections/store'
import type { SignInLevel } from './auth/sign-in-level'
import { PERSON_COLLECTION, SIGN_IN_COLLECTION, ensurePerson, signInsOf } from './persons'
import { NOT_THIS_SIGNIN, SIGNIN_ONE_ANSWER, signinHandler } from './signin'

/** An unsigned caller's every failure (D35, #5065). */
const ONE = { status: SIGNIN_ONE_ANSWER.status, body: SIGNIN_ONE_ANSWER.body }
import { PAIRING_MAX_WRONG_PER_HOUR, PAIRING_TTL_MS, deviceOf, newCode, normaliseCode } from './pairing'

describe('codes and devices', () => {
  test('eight Crockford characters from 40 bits, as XXXX-XXXX; typing is forgiving', () => {
    expect(newCode(Buffer.from([0, 0, 0, 0, 0]))).toBe('0000-0000')
    expect(newCode(Buffer.from([255, 255, 255, 255, 255]))).toBe('ZZZZ-ZZZZ')
    const code = newCode()
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(normaliseCode('k7f2 9qxm')).toBe('K7F29QXM')
    expect(normaliseCode('OIL1-0000')).toBe('0111' + '0000')
    for (const bad of ['K7F2-9QX', 'K7F2-9QXMM', 'K7F2-9QXU', 12345678, null]) expect(normaliseCode(bad)).toBeNull()
  })

  test("the approver sees a browser and a system, never the user agent", () => {
    expect(deviceOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15')).toBe('Safari on macOS')
    expect(deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 Edg/124.0')).toBe('Edge on Windows')
    expect(deviceOf('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36')).toBe('Chrome on Android')
    expect(deviceOf('Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0')).toBe('Firefox on Linux')
    expect(deviceOf('')).toBe('an unknown browser')
  })
})

type Sent = { status: number; headers: Record<string, string>; body: Record<string, unknown> }

/** A caller: signed in as `uid` (with an agent `token` when set), or anonymous. */
type Caller = { uid?: string; token?: boolean; ua?: string; ip?: string; roles?: string[]; claims?: Record<string, unknown>; level?: SignInLevel; person?: string }

// Each harness its own client address (198.18.0.0/15, the benchmarking block,
// which no other test uses): the pairing limit is counted per address,
// process-wide.
let harnesses = 0

function harness({ pairPage = 'https://app.example/pair' as string | null, mints = true, takeover = false, endGate = null as Promise<void> | null } = {}) {
  let whileMinting: (() => Promise<unknown>) | null = null
  const deleted: string[] = []
  const ip = `198.18.0.${10 + (harnesses++ % 200)}`
  const store = new MemoryStore()
  const ended: string[] = []
  const minted: string[] = []
  let clock = Date.parse('2026-12-07T12:00:00Z')
  const provider = {
    verifyIdToken: async () => ({ uid: 'x' }),
    customClaims: async () => ({}),
    setCustomClaims: async () => undefined,
    webConfig: async () => ({}),
    endSessions: async (uid: string) => {
      ended.push(uid)
      if (endGate) await endGate
    },
    // An emailed code proves the address of uid-ada's account; with `takeover`, that account was unverified.
    signInByEmail: async () => ({ uid: 'uid-ada', customToken: 'token-by-email', created: false, tookOver: takeover }),
    ...(mints
      ? {
          // A new identity each time, named for its approver here.
          pairDevice: async (approver: string) => {
            if (approver === 'disabled-uid') throw Object.assign(new Error('disabled'), { code: 'auth/user-disabled' })
            minted.push(approver)
            const uid = `${approver}-device-${minted.length}`
            if (whileMinting) await whileMinting()
            return { uid, customToken: `token-for-${uid}` }
          },
          deleteUser: async (uid: string) => void deleted.push(uid),
        }
      : {}),
  } as IdentityProvider
  const outbox: string[] = []
  const handler = signinHandler({
    store,
    sender: () => ({ name: 'stub', send: async (m: { text: string }) => void outbox.push(m.text) }) as never,
    identity: () => provider,
    pairPage,
    now: () => clock,
    claimsOf: async (req) => (req as unknown as { caller: Caller }).caller.claims ?? {},
    roles: async (req) => {
      const c = (req as unknown as { caller: Caller }).caller
      return {
        name: '',
        contacts: [],
        roles: c.roles ?? [],
        ...(c.uid ? { principal: { uid: c.uid }, signIn: { level: c.level ?? 'basic', at: 1 } } : {}),
        ...(c.person ? { person: c.person } : {}),
        ...(c.token ? { token: {} } : {}),
      } as never
    },
  })
  const call = (body: Record<string, unknown>, caller: Caller = {}): Promise<Sent> =>
    new Promise((resolve) => {
      const sent: Sent = { status: 200, headers: {}, body: {} }
      const res = {
        set(name: string, value: string) {
          sent.headers[name.toLowerCase()] = value
          return res
        },
        statusCode: 200,
        removeHeader(name: string) {
          delete (sent as { headers?: Record<string, string> }).headers?.[name.toLowerCase()]
        },
        status(code: number) {
          sent.status = code
          res.statusCode = code
          return res
        },
        json(b: Record<string, unknown>) {
          sent.body = b
          resolve(sent)
          return res
        },
        send(b: Record<string, unknown>) {
          sent.body = b
          resolve(sent)
          return res
        },
      }
      const req = { method: 'POST', body, query: {}, headers: { 'user-agent': caller.ua ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/17.4 Safari/605.1.15' }, ip: caller.ip ?? ip, caller }
      void handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
    })
  const lastCode = () => /code is (\d{6})/.exec(outbox.at(-1) ?? '')?.[1] ?? ''
  return { call, store, ended, minted, deleted, during: (f: () => Promise<unknown>) => (whileMinting = f), lastCode, tick: (ms: number) => (clock += ms), now: () => clock }
}

const ada: Caller = { uid: 'uid-ada' }

describe('POST /signin: pairing', () => {
  test('pair, inspect, approve, redeem: the new device gets a session for the approver, once', async () => {
    const h = harness()
    const pair = await h.call({ action: 'pair' })
    expect(pair.status).toBe(200)
    const { key, code, redeem, link, expiresInSeconds } = pair.body as Record<string, string>
    expect(link).toBe(`https://app.example/pair#k=${key}`)
    expect(expiresInSeconds).toBe(PAIRING_TTL_MS / 1000)
    expect(code).toMatch(/^.{4}-.{4}$/)

    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject({ status: 202, body: { pending: true } })
    const seen = await h.call({ action: 'inspect', key }, ada)
    expect(seen.body).toMatchObject({ requester: { device: 'Safari on macOS' }, expiresInSeconds: 180 })
    expect((await h.call({ action: 'approve', code: code.toLowerCase() }, ada)).body).toEqual({ approved: true })

    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject({ status: 200, body: { customToken: 'token-for-uid-ada-device-1' } })
    expect(h.minted).toEqual(['uid-ada'])
    // Spent: neither the requester nor anyone with the QR gets another.
    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject(ONE)
    expect((await h.call({ action: 'approve', key }, { uid: 'uid-eve' })).status).toBe(404)
    expect(h.minted).toEqual(['uid-ada'])
    // A sign-in of its own, on the approver's person, saying how it came to be (D34, #5063).
    const device = (await h.store.get(`${SIGN_IN_COLLECTION}/uid-ada-device-1`)).data
    expect(device).toMatchObject({ by: 'pairing', approvedBy: 'uid-ada' })
    expect(device.person).toBe((await h.store.get(`${SIGN_IN_COLLECTION}/uid-ada`)).data.person as string)
    expect((await h.store.get(`${PERSON_COLLECTION}/${device.person}`)).data.signIns).toEqual(['uid-ada', 'uid-ada-device-1'])
  })

  test('the QR and the code approve; only the page that asked can redeem', async () => {
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key }, ada)
    // Someone who saw the QR (the key) but not the page's redeem secret gets nothing.
    expect(await h.call({ action: 'redeem', key, redeem: 'x'.repeat(43) })).toMatchObject(ONE)
    expect((await h.call({ action: 'redeem', key, redeem })).status).toBe(200)
  })

  test('approved once: a second approver cannot take it over', async () => {
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key }, ada)
    expect((await h.call({ action: 'approve', key }, { uid: 'uid-eve' })).status).toBe(410)
    expect((await h.call({ action: 'redeem', key, redeem })).body).toEqual({ customToken: 'token-for-uid-ada-device-1' })
  })

  test('three minutes, then gone, approved or not', async () => {
    const h = harness()
    const a = (await h.call({ action: 'pair' })).body as Record<string, string>
    const b = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key: b.key }, ada)
    h.tick(PAIRING_TTL_MS)
    expect((await h.call({ action: 'approve', key: a.key }, ada)).status).toBe(410)
    expect(await h.call({ action: 'redeem', key: a.key, redeem: a.redeem })).toMatchObject(ONE)
    expect(await h.call({ action: 'redeem', key: b.key, redeem: b.redeem })).toMatchObject(ONE)
    expect(h.minted).toEqual([])
  })

  test('approving takes a person signed in: not nobody, and not an agent\'s token', async () => {
    const h = harness()
    const { key } = (await h.call({ action: 'pair' })).body as Record<string, string>
    expect(await h.call({ action: 'approve', key })).toMatchObject(ONE)
    expect(await h.call({ action: 'inspect', key })).toMatchObject(ONE)
    const agent = await h.call({ action: 'approve', key }, { uid: 'uid-ada', token: true })
    expect(agent.status).toBe(403)
    expect(agent.body.message).toBe(NOT_THIS_SIGNIN)
    // The words themselves, not just the constant (#5070): no role, no reason.
    expect(agent.body).toEqual({ error: 'forbidden', message: "this sign-in can't do that: sign in with your own account, on the device that needs it" })
  })

  test('holding a role is no bar: the device it lets in is a sign-in of its own (D34, #5063)', async () => {
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    const owner = { uid: 'uid-owner', roles: ['owner'] }
    expect((await h.call({ action: 'inspect', key }, owner)).body).toMatchObject({ requester: { device: 'Safari on macOS' } })
    expect((await h.call({ action: 'approve', key }, owner)).body).toEqual({ approved: true })
    expect((await h.call({ action: 'redeem', key, redeem })).body).toEqual({ customToken: 'token-for-uid-owner-device-1' })
  })

  test("a paired sign-in can't let in another (D34): the refusal an agent's token gets, whatever the key and whoever the person", async () => {
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    const agent = await h.call({ action: 'approve', key }, { uid: 'uid-ada', token: true })
    for (const level of ['paired', 'none'] as const) {
      for (const roles of [[], ['owner']]) {
        for (const action of ['inspect', 'approve']) {
          for (const by of [{ key }, { key: 'k'.repeat(43) }, { code: '2222-2222' }]) {
            const r = await h.call({ action, ...by }, { uid: 'uid-tablet', level, roles })
            expect([level, roles, action, r.status, r.body]).toEqual([level, roles, action, agent.status, agent.body])
          }
        }
      }
    }
    expect((await h.call({ action: 'redeem', key, redeem })).status).toBe(202)
  })

  test('wrong codes count against the approver: ten an hour, then refused even when right', async () => {
    const h = harness()
    const { code } = (await h.call({ action: 'pair' })).body as Record<string, string>
    const wrong = normaliseCode(code) === '00000000' ? '1111-1111' : '0000-0000'
    for (let i = 0; i < PAIRING_MAX_WRONG_PER_HOUR; i++) expect((await h.call({ action: 'inspect', code: wrong }, ada)).status).toBe(404)
    expect((await h.call({ action: 'approve', code }, ada)).status).toBe(429)
    // Someone else's tries are their own.
    expect((await h.call({ action: 'approve', code }, { uid: 'uid-bob' })).status).toBe(200)
  })

  test('a disabled approver gets no session, and the pairing is spent', async () => {
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key }, { uid: 'disabled-uid' })
    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject(ONE)
    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject(ONE)
  })

  test('starting pairings is limited per client: ten a minute', async () => {
    const h = harness()
    // Addresses no other test uses: rate limits are counted process-wide.
    const ip = '198.51.100.171'
    for (let i = 0; i < 10; i++) expect((await h.call({ action: 'pair' }, { ip })).status).toBe(200)
    expect((await h.call({ action: 'pair' }, { ip })).status).toBe(429)
  })

  test('off without SIGNIN_PAIR_PAGE, or a provider that cannot mint tokens; malformed input is refused', async () => {
    // Off, and not why: the reason names the host's configuration (#5061, exact for #5070).
    const off = [404, { error: 'not-found', message: 'signing in by pairing is not available on this host' }]
    for (const setup of [{ pairPage: null }, { mints: false }]) {
      // Signed in: off, and not why. Unsigned: the one answer (D35, #5065).
      const r = await harness(setup).call({ action: 'pair' }, ada)
      expect([setup, r.status, r.body]).toEqual([setup, ...off])
      expect(await harness(setup).call({ action: 'pair' })).toMatchObject(ONE)
    }
    const h = harness()
    expect((await h.call({ action: 'approve', code: 'nope' }, ada)).status).toBe(400)
    expect(await h.call({ action: 'redeem', key: 'short', redeem: 'x' })).toMatchObject(ONE)
    expect(await h.call({ action: 'dance' })).toMatchObject(ONE)
  })

  test('only hashes are kept: no key, code or redeem secret in the store', async () => {
    const h = harness()
    const { key, code, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    const dump = JSON.stringify([...(h.store as unknown as { docs: Map<string, unknown> }).docs?.entries?.() ?? []])
    expect(dump).toContain('system:pairing/')
    expect(dump).toContain('Safari on macOS')
    for (const secret of [key, redeem, normaliseCode(code) as string]) expect(dump.includes(secret)).toBe(false)
  })
})

describe('a takeover ends what the earlier holder left (0.8.0 re-review FB2)', () => {
  test('a pairing approved before the address was proven is spent, not redeemed', async () => {
    const h = harness({ takeover: true })
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    // The pre-hijacker, signed in to the unverified account, approves...
    await h.call({ action: 'approve', key }, ada)
    h.tick(1_000)
    // ...then the address's holder proves it, taking the account over.
    await h.call({ action: 'send', email: 'ada@example.test' })
    expect((await h.call({ action: 'verify', email: 'ada@example.test', code: h.lastCode() })).body).toEqual({ customToken: 'token-by-email' })
    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject(ONE)
    expect(h.minted).toEqual([])
  })

  test('the end is recorded as of before the sign-in: older tokens refused, the new holder\'s kept', async () => {
    const { mintedBeforeEnd, MINTED_AT } = await import('./sessions-ended')
    const h = harness({ takeover: true })
    await h.call({ action: 'send', email: 'ada@example.test' })
    const before = h.now()
    await h.call({ action: 'verify', email: 'ada@example.test', code: h.lastCode() })
    const at = (await h.store.get('system:sessions-ended/uid-ada')).data.at as number
    expect(at).toBe(before)
    expect(mintedBeforeEnd({ [MINTED_AT]: before - 1 }, at)).toBe(true)
    expect(mintedBeforeEnd({ [MINTED_AT]: before }, at)).toBe(false)
  })

  test('no takeover, no end recorded: a verified account signing in keeps its sessions', async () => {
    const h = harness({ takeover: false })
    await h.call({ action: 'send', email: 'ada@example.test' })
    await h.call({ action: 'verify', email: 'ada@example.test', code: h.lastCode() })
    expect((await h.store.get('system:sessions-ended/uid-ada')).exists).toBe(false)
  })
})

describe('end-all cannot be outlived (0.8.0 re-review R1)', () => {
  test('a token from before the end, on an instance whose cache hasn\'t heard, cannot approve a pairing', async () => {
    const { MINTED_AT, forgetSessionsEnded, sessionsEndedAt } = await import('./sessions-ended')
    forgetSessionsEnded()
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    // This instance has read "never ended" and cached it...
    expect(await sessionsEndedAt(h.store, 'uid-ada')).toBeNull()
    // ...then another instance ran end-all.
    await h.store.set('system:sessions-ended/uid-ada', { at: h.now() })
    const stale = { uid: 'uid-ada', claims: { [MINTED_AT]: h.now() - 60_000 } }
    expect((await h.call({ action: 'approve', key }, stale)).status).toBe(401)
    expect((await h.call({ action: 'redeem', key, redeem })).status).toBe(202)
    forgetSessionsEnded()
  })

  test('a session with no stamp, approving while end-all revokes, gets nothing redeemable', async () => {
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (open = resolve))
    const h = harness({ endGate: gate })
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    const signedInEarlier = { uid: 'uid-ada', claims: { auth_time: Math.floor(h.now() / 1000) - 3600 } }
    const ending = h.call({ action: 'end-all' }, ada)
    await new Promise((r) => setTimeout(r, 10))
    // Mid-revocation: the old session approves...
    expect((await h.call({ action: 'approve', key }, signedInEarlier)).body).toEqual({ approved: true })
    h.tick(5)
    open()
    expect((await ending).body).toEqual({ ended: true })
    // ...but the end is recorded after the revocation, so that approval is older.
    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject(ONE)
  })

  test('a session that began after the end approves as usual', async () => {
    const { MINTED_AT } = await import('./sessions-ended')
    const h = harness()
    await h.call({ action: 'end-all' }, ada)
    h.tick(2_000)
    const { key } = (await h.call({ action: 'pair' })).body as Record<string, string>
    expect((await h.call({ action: 'approve', key }, { uid: 'uid-ada', claims: { [MINTED_AT]: h.now() } })).body).toEqual({ approved: true })
    expect((await h.call({ action: 'inspect', key }, { uid: 'uid-ada', claims: { auth_time: Math.floor(h.now() / 1000) } })).status).toBe(410)
  })
})

describe('POST /signin: end-all', () => {
  test('keeps the wrong-code count: ten an hour still holds after it (0.8.0 re-review m1)', async () => {
    const h = harness()
    for (let i = 0; i < PAIRING_MAX_WRONG_PER_HOUR; i++) await h.call({ action: 'inspect', code: '0000-0000' }, ada)
    await h.call({ action: 'end-all' }, ada)
    const { code } = (await h.call({ action: 'pair' })).body as Record<string, string>
    expect((await h.call({ action: 'approve', code }, ada)).status).toBe(429)
  })

  test('an approved pairing not yet redeemed ends with the sessions (0.8.0 review F2)', async () => {
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key }, ada)
    expect((await h.call({ action: 'end-all' }, ada)).body).toEqual({ ended: true })
    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject(ONE)
    expect(h.minted).toEqual([])
  })

  test("ends every sign-in of the person, the paired devices' included, whichever one asks (D34)", async () => {
    const h = harness()
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key }, ada)
    await h.call({ action: 'redeem', key, redeem })
    const person = (await h.store.get(`${SIGN_IN_COLLECTION}/uid-ada`)).data.person as string
    h.tick(1_000)
    // From the paired device itself.
    expect((await h.call({ action: 'end-all' }, { uid: 'uid-ada-device-1', level: 'paired', person })).body).toEqual({ ended: true })
    expect([...h.ended].sort()).toEqual(['uid-ada', 'uid-ada-device-1'])
    for (const uid of h.ended) expect((await h.store.get(`system:sessions-ended/${uid}`)).data.at).toBe(h.now())
  })

  test('a device being paired while every session ends is refused or ended, never left in', async () => {
    // The approval was read as live; then every session ended, before the new sign-in was recorded.
    const h = harness()
    const person = await ensurePerson(h.store, 'uid-ada')
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key }, ada)
    h.tick(5)
    h.during(() => h.call({ action: 'end-all' }, { ...ada, person }))
    expect(await h.call({ action: 'redeem', key, redeem })).toMatchObject(ONE)
    expect(await signInsOf(h.store, person)).toEqual(['uid-ada'])
    expect((await h.store.get(`${SIGN_IN_COLLECTION}/uid-ada-device-1`)).exists).toBe(false)
    // The identity made for it goes again.
    expect(h.deleted).toEqual(['uid-ada-device-1'])
  })

  test('...and one recorded while the others were being revoked is ended with them, even when it made the person', async () => {
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (open = resolve))
    const h = harness({ endGate: gate })
    const { key, redeem } = (await h.call({ action: 'pair' })).body as Record<string, string>
    await h.call({ action: 'approve', key }, ada)
    const ending = h.call({ action: 'end-all' }, ada)
    await new Promise((r) => setTimeout(r, 10))
    expect((await h.call({ action: 'redeem', key, redeem })).status).toBe(200)
    h.tick(5)
    open()
    expect((await ending).body).toEqual({ ended: true })
    expect([...h.ended].sort()).toEqual(['uid-ada', 'uid-ada-device-1'])
    expect((await h.store.get('system:sessions-ended/uid-ada-device-1')).data.at).toBe(h.now())
  })

  test("ends every session of the caller's own account; a person only", async () => {
    const h = harness()
    expect((await h.call({ action: 'end-all' }, ada)).body).toEqual({ ended: true })
    // ...and records when, so a token minted before it can't start a session (M2).
    expect((await h.store.get('system:sessions-ended/uid-ada')).data.at).toBe(Date.parse('2026-12-07T12:00:00Z'))
    expect(h.ended).toEqual(['uid-ada'])
    expect(await h.call({ action: 'end-all' })).toMatchObject(ONE)
    expect((await h.call({ action: 'end-all' }, { uid: 'uid-ada', token: true })).status).toBe(403)
    expect(h.ended).toEqual(['uid-ada'])
  })
})
