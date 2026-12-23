/**
 * Stored procedures (D30, #4842): declaring them, the install gate (D12),
 * approval, the App Store and entitlement capabilities, and `/run`.
 *
 * The Apple path runs Apple's own verifier against a certificate chain made
 * here, with Apple's OIDs, so a signature, a chain and a bundle id are really
 * checked. Only the root differs from production (and online checks are off).
 */
import { describe, expect, test } from 'bun:test'
import { sign as cryptoSign } from 'crypto'
import { KJUR, KEYUTIL } from 'jsrsasign'
import { unenforcedKeywords } from 'tosijs-schema'
import { MemoryStore } from '../collections/store'
import { ROLES, type UserRoles } from '../collections/roles'
import { validateManifest, type Manifest } from '../install/manifest'
import { decideInstall, type Grant } from '../install/apply'
import { procedureApprovals, procedureGate } from './install'
import { approvalName } from './declaration'
import { APPLE_ROOT_CA_G3_SHA256, appleRoots, appleVerifier, fingerprintOf, type AppStoreVerifier } from './appstore'
import { procedureAtoms } from './atoms'
import { entitlementPath, entitlementWriter } from './entitlement'
import { accountTokenFor, personForAccountToken } from '../account-token'
import { procedureNameOf, runHandler } from './run-endpoint'
import { purchaseClaims } from './purchase-claim'
import type { HttpRequest, HttpResponse } from '../http'

const opts = { unenforced: (s: Record<string, unknown>) => unenforcedKeywords(s as never) as string[], knownRoles: Object.values(ROLES) }

const SOURCE = `
function entitlementFor(productId) {
  if (productId === 'unlimited_shows') { return 'unlimited' }
  if (productId === 'cloud_yearly') { return 'cloud' }
  return ''
}
function notification({ input: { signedPayload: '' }, caller: null }) {
  let n = appstoreNotification({ signedPayload: input.signedPayload })
  let entitlement = entitlementFor(n.productId)
  if (entitlement === '') { return { ignored: 'not a product this app sells' } }
  let action = 'grant'
  if (n.notificationType === 'REFUND' || n.notificationType === 'REVOKE' || n.notificationType === 'EXPIRED') { action = 'revoke' }
  let r = entitlementApply({ handle: n.handle, entitlement, action })
  return { entitlement, action, applied: r.applied }
}`

// The purchase-time post (#4871): a purchase made before sign-in has no token,
// so the signed-in app claims it, then records the entitlement.
const PURCHASE = `
function entitlementFor(productId) {
  if (productId === 'unlimited_shows') { return 'unlimited' }
  if (productId === 'cloud_yearly') { return 'cloud' }
  return ''
}
function purchase({ input: { signedTransaction: '' }, caller: null }) {
  let t = appstoreTransaction({ signedTransaction: input.signedTransaction })
  let entitlement = entitlementFor(t.productId)
  if (entitlement === '') { return { ignored: true } }
  let claimed = false
  let reason = ''
  if (t.account === false) {
    let c = entitlementClaim({ handle: t.handle })
    claimed = c.claimed
    if (c.claimed === false) { reason = c.reason }
  }
  let r = entitlementApply({ handle: t.handle, entitlement, action: 'grant' })
  return { entitlement, claimed, reason, applied: r.applied }
}`

const FACTS = {
  environment: 'Production',
  notificationType: 'DID_RENEW',
  subtype: null,
  notificationUUID: 'n-1',
  signedDate: 1_800_000_000_000,
  productId: 'cloud_yearly',
  type: 'Auto-Renewable Subscription',
  originalTransactionId: '100',
  transactionId: '101',
  purchaseDate: 1_790_000_000_000,
  expiresDate: 1_830_000_000_000,
  revocationDate: null,
  revocationReason: null,
  inAppOwnershipType: 'PURCHASED',
  autoRenewStatus: 1,
  account: true,
}

const TESTS = [
  {
    name: 'a renewal grants cloud',
    input: { signedPayload: 'x' },
    given: { appstoreNotification: [FACTS] },
    expect: { result: { entitlement: 'cloud', action: 'grant', applied: true }, calls: { entitlementApply: [{ entitlement: 'cloud', action: 'grant' }] } },
  },
  {
    name: 'a refund revokes unlimited',
    input: { signedPayload: 'x' },
    given: { appstoreNotification: [{ ...FACTS, notificationType: 'REFUND', productId: 'unlimited_shows', revocationDate: 1_800_000_000_000 }] },
    expect: { calls: { entitlementApply: [{ entitlement: 'unlimited', action: 'revoke' }] } },
  },
  {
    name: 'another product is ignored',
    input: { signedPayload: 'x' },
    given: { appstoreNotification: [{ ...FACTS, productId: 'tip_jar' }] },
    expect: { result: { ignored: 'not a product this app sells' }, calls: { entitlementApply: [] } },
  },
  {
    name: 'a payload that does not verify fails the run',
    input: { signedPayload: 'x' },
    given: { appstoreNotification: [{ refused: 'VERIFICATION_FAILURE' }] },
    expect: { error: 'did not verify' },
  },
]

// A non-consumable bought before sign-in: no token, no account yet.
const TX = {
  ...FACTS,
  notificationType: null,
  notificationUUID: null,
  productId: 'unlimited_shows',
  type: 'Non-Consumable',
  originalTransactionId: '500',
  transactionId: '500',
  expiresDate: null,
  autoRenewStatus: null,
  hasAccountToken: false,
  account: false,
}

const PURCHASE_TESTS = [
  {
    name: 'a purchase from before sign-in is claimed by the signed-in caller',
    input: { signedTransaction: 'x' },
    caller: { uid: 'uid-bob' },
    given: { appstoreTransaction: [TX] },
    expect: {
      result: { entitlement: 'unlimited', claimed: true, reason: '', applied: true },
      calls: { entitlementClaim: [{}], entitlementApply: [{ entitlement: 'unlimited', action: 'grant' }] },
    },
  },
  {
    name: 'anonymous, it cannot be claimed',
    input: { signedTransaction: 'x' },
    given: { appstoreTransaction: [TX] },
    expect: { result: { entitlement: 'unlimited', claimed: false, reason: 'not-signed-in', applied: false } },
  },
  {
    name: 'someone else claimed it first',
    input: { signedTransaction: 'x' },
    caller: { uid: 'uid-eve' },
    given: { appstoreTransaction: [TX], entitlementClaim: [{ claimed: false, reason: 'claimed' }] },
    expect: { result: { entitlement: 'unlimited', claimed: false, reason: 'claimed', applied: false } },
  },
  {
    name: "a family member's shared purchase is claimed by them",
    input: { signedTransaction: 'x' },
    caller: { uid: 'uid-kid' },
    given: { appstoreTransaction: [{ ...TX, inAppOwnershipType: 'FAMILY_SHARED', hasAccountToken: true }] },
    expect: { result: { entitlement: 'unlimited', claimed: true, reason: '', applied: true } },
  },
  {
    name: 'a purchase with its token needs no claim',
    input: { signedTransaction: 'x' },
    caller: { uid: 'uid-bob' },
    given: { appstoreTransaction: [{ ...TX, hasAccountToken: true, account: true }] },
    expect: { result: { entitlement: 'unlimited', claimed: false, reason: '', applied: true }, calls: { entitlementApply: [{ entitlement: 'unlimited', action: 'grant' }] } },
  },
]
const manifest = (over: Record<string, unknown> = {}, procedure: Record<string, unknown> = {}): Manifest =>
  ({
    manifest: 1,
    name: 'shop',
    version: '1.0.0',
    collections: {
      'shop:entitlement': {
        schema: { type: 'object', properties: { person: { type: 'string' } } },
        access: [
          {
            role: ROLES.public,
            read: { visible: { field: 'person', op: 'eq', principal: 'person' } },
            list: { visible: { field: 'person', op: 'eq', principal: 'person' } },
          },
        ],
      },
    },
    capabilities: {
      'shop:appstore': { kind: 'appstore', bundleId: 'com.example.shop', appAppleId: 123456789, environments: ['Production', 'Sandbox'] },
      'shop:entitlements': { kind: 'entitlement', collection: 'shop:entitlement', names: ['unlimited', 'cloud'] },
    },
    procedures: {
      'shop:appstore-notification': {
        source: SOURCE,
        capabilities: ['shop:appstore', 'shop:entitlements'],
        invoke: [{ role: 'public' }],
        tests: TESTS,
        ...procedure,
      },
      'shop:appstore-purchase': {
        source: PURCHASE,
        capabilities: ['shop:appstore', 'shop:entitlements'],
        invoke: [{ role: 'public' }],
        tests: PURCHASE_TESTS,
      },
    },
    ...over,
  }) as unknown as Manifest

const problemsOf = (m: unknown) => validateManifest(m, opts).map((e) => e.message).join('\n')

describe('declaring procedures and their capabilities', () => {
  test('a well-formed manifest passes', () => {
    expect(problemsOf(manifest())).toBe('')
  })

  test('a procedure must be its namespace, and say who may call it, what it holds, and how it is tested', () => {
    const p = problemsOf(
      manifest({}, { invoke: [], capabilities: ['shop:nope'], tests: [], source: '', extra: 1 })
    )
    for (const expected of ['.source:', 'not a capability this manifest declares', '.invoke:', '.tests: at least one', '.extra: not a procedure field']) {
      expect(p).toContain(expected)
    }
    const elsewhere = { 'other:x': manifest().procedures?.['shop:appstore-notification'] }
    expect(problemsOf(manifest({ procedures: elsewhere }))).toContain('may not declare "other:x"')
  })

  test('only procedure kinds, one of each; source capped at 8 KB; fuel capped', () => {
    const m = manifest(
      { capabilities: { ...manifest().capabilities, 'shop:mail': { kind: 'email' } } },
      { capabilities: ['shop:mail'], source: 'x'.repeat(8193), fuel: 9999 }
    )
    const p = problemsOf(m)
    expect(p).toContain('which a procedure cannot hold')
    expect(p).toContain('over the 8192-byte limit')
    expect(p).toContain('.fuel:')
  })

  test('outbound (D32): held only in the form that says what it reads', () => {
    const reads = { kind: 'outbound', accept: ['rss'], maxBytes: 1000, perHostPerMinute: 10, access: [{ role: 'public', use: 'ALL' }] }
    const held = problemsOf(manifest({ capabilities: { ...manifest().capabilities, 'shop:feeds': reads } }, { capabilities: ['shop:feeds'], tests: [{ name: 't', input: {}, given: { feedItem: [] }, expect: { result: {} } }] }))
    expect(held).not.toContain('shop:feeds')
    const ahead = problemsOf(manifest({ capabilities: { ...manifest().capabilities, 'shop:feeds': { kind: 'outbound' } } }, { capabilities: ['shop:feeds'] }))
    expect(ahead).toContain('declared ahead of time and grants nothing')
  })

  test("a test's given and calls name only atoms the procedure holds, and expect something", () => {
    const p = problemsOf(manifest({}, { capabilities: ['shop:appstore'], tests: [{ name: 't', input: {}, given: { entitlementApply: [] }, expect: {} }] }))
    expect(p).toContain('given.entitlementApply: not an atom this procedure holds')
    expect(p).toContain('expects nothing')
  })

  test('appstore: a bundle id, environments, and the Apple ID for Production; never access', () => {
    const p = problemsOf(manifest({ capabilities: { ...manifest().capabilities, 'shop:appstore': { kind: 'appstore', bundleId: 'nope', environments: ['Production', 'Xcode'], access: [] } } }))
    expect(p).toContain('.bundleId:')
    expect(p).toContain('.environments:')
    expect(p).toContain('.appAppleId: required to accept Production')
    expect(p).toContain(".access: a appstore capability is exercised only by the procedures")
  })

  test('entitlement: its own collection, which nobody else may write', () => {
    const writable = manifest()
    ;(writable.collections['shop:entitlement'].access as unknown[]).push({ role: ROLES.author, write: 'ALL' })
    expect(problemsOf(writable)).toContain('grants write to author')
    const p = problemsOf(manifest({ capabilities: { ...manifest().capabilities, 'shop:entitlements': { kind: 'entitlement', collection: 'shop:missing', names: ['Bad Name'] } } }))
    expect(p).toContain('.names:')
    expect(p).toContain('.collection: a collection this manifest declares')
  })
})

describe('the install gate (D12): a procedure installs only when its own tests pass', () => {
  test('the example passes', async () => {
    expect(await procedureGate(manifest())).toEqual([])
  })

  test('a failing test refuses, saying which and why', async () => {
    const bad = { ...TESTS[0], expect: { result: { entitlement: 'unlimited', action: 'grant', applied: true } } }
    const problems = await procedureGate(manifest({}, { tests: [bad] }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('test "a renewal grants cloud"')
    expect(problems[0]).toContain('expected {"entitlement":"unlimited"')
  })

  test('source that does not compile refuses', async () => {
    const problems = await procedureGate(manifest({}, { source: 'function f({ input, caller }) { return nope }' }))
    expect(problems[0]).toContain('.source:')
  })

  test('facts that are not the real shape fail the test, even when the procedure catches the throw', async () => {
    const catches = `
function f({ input, caller }) {
  try {
    let n = appstoreNotification({ signedPayload: 'x' })
  } catch (e) {
    return { ok: true }
  }
  return { ok: true }
}`
    const problems = await procedureGate(
      manifest({}, { source: catches, tests: [{ name: 'bad facts', input: {}, given: { appstoreNotification: [{ productId: 5 }] }, expect: { result: { ok: true } } }] })
    )
    expect(problems[0]).toContain('given.appstoreNotification[0]')
    expect(problems[0]).toContain('productId')
  })

  test('a runaway procedure runs out of fuel instead of installing', async () => {
    const loop = 'function f({ input, caller }) {\n  let i = 0\n  while (true) { i = i + 1 }\n  return { i }\n}'
    const problems = await procedureGate(manifest({}, { source: loop, fuel: 50, tests: [{ name: 'spins', input: {}, expect: { result: { i: 1 } } }] }))
    expect(problems[0]).toMatch(/fuel/i)
  })

  test('a procedure has no clock, random source or network', async () => {
    for (const body of ['let t = Date.now()', 'let r = Math.random()', "let x = httpFetch({ url: 'https://example.com' })"]) {
      const source = `function f({ input, caller }) {\n  ${body}\n  return { ok: true }\n}`
      const problems = await procedureGate(manifest({}, { source, capabilities: [], tests: [{ name: 'reach', input: {}, expect: { result: { ok: true } } }] }))
      expect(problems).toHaveLength(1)
    }
  })
})

describe('a procedure holds only its capabilities: no core atom that keeps state outside the run (0.7.0 review B1)', () => {
  test("the VM's atoms are the pure core atoms and the platform's, and every other core atom refuses", async () => {
    const { AgentVM } = await import('tjs-lang/vm-ast')
    const { PURE_CORE_ATOMS, procedureVmAtoms, isRefusal } = await import('./vm')
    const held = (await import('./install')).heldFor(['shop:appstore', 'shop:entitlements'], manifest().capabilities ?? {})
    const platform = procedureAtoms(held, { appstore: () => stubVerifier({}), personForAccountToken: async () => null, person: async () => null, entitlements: async () => ({ applied: true }), claims: purchaseClaims(new MemoryStore(), 'shop') })
    const vm = new AgentVM(procedureVmAtoms(platform))
    const callable = Object.entries(vm.atoms).filter(([, a]) => !isRefusal(a)).map(([k]) => k).sort()
    expect(callable).toEqual([...PURE_CORE_ATOMS, ...Object.keys(platform)].sort())
    for (const op of ['storeProcedure', 'releaseProcedure', 'clearExpiredProcedures', 'agentRun', 'runCode', 'transpileCode', 'storeGet', 'storeSet', 'memoize', 'cache', 'httpFetch', 'llmPredict', 'random', 'uuid', 'consoleLog']) {
      expect([op, isRefusal((vm.atoms as Record<string, unknown>)[op])]).toEqual([op, true])
    }
  })

  test('a procedure that stores or runs code by token is refused at its tests, and at run time', async () => {
    const source = `
function f({ input, caller }) {
  let token = storeProcedure({ ast: { op: 'seq', steps: [] }, ttl: 999999999, maxSize: 999999999 })
  let r = agentRun({ agentId: token, input: {} })
  return { token }
}`
    const problems = await procedureGate(manifest({}, { source, capabilities: [], tests: [{ name: 'stores', input: {}, expect: { result: { token: 'x' } } }] }))
    expect(problems[0]).toContain('storeProcedure is not available to a procedure')
    const { compileProcedure, runProcedure } = await import('./vm')
    const out = compileProcedure(source, [])
    if ('error' in out) throw new Error(out.error)
    const run = await runProcedure(out.ast, { input: {}, caller: { uid: null, roles: [] } }, {})
    expect(run.error).toContain('storeProcedure is not available to a procedure')
  })
})

describe('every platform atom has a per-run call quota (0.7.0 re-review m5)', () => {
  test('derived from PROCEDURE_ATOMS, so a new atom without one fails here', async () => {
    const { PROCEDURE_ATOMS } = await import('./declaration')
    const { PROCEDURE_QUOTAS } = await import('./vm')
    const missing = Object.values(PROCEDURE_ATOMS).flat().filter((atom) => !(atom in PROCEDURE_QUOTAS))
    expect(missing).toEqual([])
  })
})

describe('approval (D30): procedures are approved by content, as capabilities are', () => {
  const principal = { uid: 'conf', roles: [ROLES.configurator] }
  const decide = (m: Manifest, existing: Grant | null, previous: Manifest | null, approving?: Record<string, unknown>) =>
    decideInstall({ manifest: m, existing, previousManifest: previous, principal, nowIso: '2026-12-06T00:00:00Z', logId: 'l', validate: opts, approving: approving as never })

  test('a first install approves them, and the grant holds what was approved', () => {
    const d = decide(manifest(), null, null)
    expect(d.status).toBe('installed')
    const grant = (d as { records: { grant: { data: Grant } } }).records.grant.data
    expect(grant.procedures?.[approvalName('shop:appstore-notification')]).toMatchObject({ kind: 'procedure', source: SOURCE, fuel: 1000 })
  })

  test('an upgrade that changes a procedure waits for approval of exactly that; tests alone do not', () => {
    const first = (decide(manifest(), null, null) as { records: { grant: { data: Grant } } }).records.grant.data
    const changed = manifest({ version: '1.1.0' }, { source: SOURCE.replace("'cloud_yearly'", "'cloud_monthly'") })
    const parked = decide(changed, first, manifest())
    expect(parked.status).toBe('needs-approval')
    expect((parked as { added: Array<{ name: string }> }).added.map((a) => a.name)).toEqual([approvalName('shop:appstore-notification')])
    const parkedGrant = (parked as { records: { grant: { data: Grant } } }).records.grant.data
    expect(parkedGrant.procedures).toEqual(first.procedures)

    const approved = decide(changed, first, manifest(), procedureApprovals(changed.procedures))
    expect(approved.status).toBe('upgraded')

    const testsOnly = manifest({ version: '1.1.0' }, { tests: [TESTS[0]] })
    expect(decide(testsOnly, first, manifest()).status).toBe('upgraded')
  })

  test("a proposer's description explains and grants nothing, so rewording it needs no approval (#4921)", () => {
    const first = (decide(manifest(), null, null) as { records: { grant: { data: Grant } } }).records.grant.data
    const reworded = manifest(
      {
        version: '1.1.0',
        capabilities: {
          ...manifest().capabilities,
          'shop:appstore': { ...(manifest().capabilities?.['shop:appstore'] as object), description: 'Checks what Apple signed.' } as never,
        },
      },
      { description: 'Turns Apple\'s notifications into entitlements.' }
    )
    expect(problemsOf(reworded)).toBe('')
    expect(decide(reworded, first, manifest()).status).toBe('upgraded')
  })

  test('a description is plain text, and capped', () => {
    expect(problemsOf(manifest({}, { description: 42 }))).toContain('.description: plain text')
    expect(problemsOf(manifest({}, { description: 'x'.repeat(2001) }))).toContain('.description: plain text')
    const cap = manifest({ capabilities: { ...manifest().capabilities, 'shop:entitlements': { kind: 'entitlement', collection: 'shop:entitlement', names: ['cloud'], description: '' } } })
    expect(problemsOf(cap)).toContain('["shop:entitlements"].description')
  })
})

// --- Apple ------------------------------------------------------------------

describe('Apple Root CA - G3 is pinned', () => {
  test("the vendored root is the one Apple publishes", () => {
    expect(fingerprintOf(appleRoots()[0])).toBe(APPLE_ROOT_CA_G3_SHA256)
  })
})

function testChain() {
  const cert = (subject: string, issuer: string, pub: unknown, key: unknown, ext: unknown[]) =>
    new KJUR.asn1.x509.Certificate({
      version: 3,
      serial: { int: 1 + Math.floor(Math.random() * 1e9) },
      issuer: { str: issuer },
      subject: { str: subject },
      notbefore: '200101000000Z',
      notafter: '400101000000Z',
      sbjpubkey: pub,
      ext,
      sigalg: 'SHA256withECDSA',
      cakey: key,
    } as never)
  const gen = () => KEYUTIL.generateKeypair('EC', 'secp256r1') as { prvKeyObj: unknown; pubKeyObj: unknown }
  const [root, inter, leaf] = [gen(), gen(), gen()]
  const rootC = cert('/CN=Test Root', '/CN=Test Root', root.pubKeyObj, root.prvKeyObj, [{ extname: 'basicConstraints', cA: true }])
  const interC = cert('/CN=Test Intermediate', '/CN=Test Root', inter.pubKeyObj, root.prvKeyObj, [
    { extname: 'basicConstraints', cA: true },
    { extname: '1.2.840.113635.100.6.2.1', extn: '0500' },
  ])
  const leafC = cert('/CN=Test Leaf', '/CN=Test Intermediate', leaf.pubKeyObj, inter.prvKeyObj, [{ extname: '1.2.840.113635.100.6.11.1', extn: '0500' }])
  const der = (c: { getEncodedHex(): string }) => Buffer.from(c.getEncodedHex(), 'hex')
  const x5c = [leafC, interC, rootC].map((c) => der(c).toString('base64'))
  const key = KEYUTIL.getPEM(leaf.prvKeyObj as never, 'PKCS8PRV')
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  const sign = (payload: unknown, chain = x5c) => {
    const head = `${b64({ alg: 'ES256', x5c: chain })}.${b64(payload)}`
    return `${head}.${cryptoSign('sha256', Buffer.from(head), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
  }
  return { root: der(rootC), sign, x5c }
}

describe('appstore: verified with Apple\'s library', () => {
  const chain = testChain()
  const cap = { kind: 'appstore' as const, bundleId: 'com.example.shop', appAppleId: 123456789, environments: ['Production', 'Sandbox'] as Array<'Production' | 'Sandbox'> }
  const verifier = appleVerifier(cap, { roots: [chain.root], online: false })
  const now = 1_800_000_000_000
  const transaction = (over: Record<string, unknown> = {}) =>
    chain.sign({
      transactionId: '101', originalTransactionId: '100', bundleId: 'com.example.shop', productId: 'cloud_yearly', purchaseDate: now - 1000,
      expiresDate: now + 1e10, type: 'Auto-Renewable Subscription', inAppOwnershipType: 'PURCHASED', signedDate: now, environment: 'Sandbox',
      appAccountToken: '7e3fb20b-4cdb-47cc-936d-99d65f608138', ...over,
    })
  const notification = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) =>
    chain.sign({
      notificationType: 'DID_RENEW', notificationUUID: 'n-1', version: '2.0', signedDate: now,
      data: { bundleId: 'com.example.shop', appAppleId: 123456789, environment: 'Sandbox', signedTransactionInfo: transaction(), status: 1, ...data },
      ...over,
    })

  test('a notification, with its transaction, in the environment it came from', async () => {
    const v = await verifier.notification(notification())
    expect(v).toMatchObject({ environment: 'Sandbox', notificationType: 'DID_RENEW', notificationUUID: 'n-1', signedDate: now })
    expect(v.transaction).toMatchObject({ productId: 'cloud_yearly', originalTransactionId: '100', appAccountToken: '7e3fb20b-4cdb-47cc-936d-99d65f608138' })
  })

  test('a transaction posted at purchase', async () => {
    const v = await verifier.transaction(transaction({ environment: 'Production' }))
    expect(v).toMatchObject({ environment: 'Production', notificationType: null, signedDate: now })
  })

  test('refused: another app, another root, a tampered payload, a broken chain, an environment not accepted', async () => {
    const refused = async (p: Promise<unknown>, reason: string) => expect(p).rejects.toThrow(reason)
    await refused(verifier.notification(notification({}, { bundleId: 'com.example.other' })), 'INVALID_APP_IDENTIFIER')
    await refused(appleVerifier(cap, { roots: appleRoots(), online: false }).notification(notification()), 'VERIFICATION_FAILURE')
    const [h, , s] = notification().split('.')
    const forged = Buffer.from(JSON.stringify({ notificationType: 'DID_RENEW', signedDate: now, data: { bundleId: 'com.example.shop', environment: 'Sandbox' } })).toString('base64url')
    await refused(verifier.notification(`${h}.${forged}.${s}`), 'VERIFICATION_FAILURE')
    await refused(verifier.notification(chain.sign({ notificationType: 'TEST', signedDate: now, data: { bundleId: 'com.example.shop', environment: 'Sandbox' } }, chain.x5c.slice(0, 2))), 'INVALID_CERTIFICATE')
    const sandboxOnlyNot = appleVerifier({ ...cap, environments: ['Production'] }, { roots: [chain.root], online: false })
    await refused(sandboxOnlyNot.notification(notification()), 'INVALID_ENVIRONMENT')
  })
})

// --- the entitlement record and the account token ---------------------------

describe('account tokens', () => {
  test('minted once per person and app, found again by the token in any case', async () => {
    const store = new MemoryStore()
    const t = await accountTokenFor('person-ada', 'shop', store)
    expect(t).toMatch(/^[0-9a-f-]{36}$/)
    expect(await accountTokenFor('person-ada', 'shop', store)).toBe(t)
    expect(await accountTokenFor('person-bob', 'shop', store)).not.toBe(t)
    expect(await personForAccountToken(t.toUpperCase(), 'shop', store)).toBe('person-ada')
    expect(await personForAccountToken('not-a-uuid', 'shop', store)).toBeNull()
    expect(await personForAccountToken('00000000-0000-4000-8000-000000000000', 'shop', store)).toBeNull()
  })

  test("each app has its own, and one app's token names nobody in another (D34)", async () => {
    const store = new MemoryStore()
    const shop = await accountTokenFor('person-ada', 'shop', store)
    const radio = await accountTokenFor('person-ada', 'radio', store)
    expect(radio).not.toBe(shop)
    expect(await accountTokenFor('person-ada', 'shop', store)).toBe(shop)
    expect([await personForAccountToken(radio, 'radio', store), await personForAccountToken(radio, 'shop', store)]).toEqual(['person-ada', null])
  })
})

const stubVerifier = (answers: Record<string, Awaited<ReturnType<AppStoreVerifier['notification']>>>): AppStoreVerifier => ({
  notification: async (p) => {
    if (!(p in answers)) throw new (await import('./appstore')).AppStoreRefusal('VERIFICATION_FAILURE')
    return answers[p]
  },
  transaction: async (p) => {
    if (!(p in answers)) throw new (await import('./appstore')).AppStoreRefusal('VERIFICATION_FAILURE')
    return answers[p]
  },
})

const verified = (over: Record<string, unknown> = {}, tx: Record<string, unknown> = {}) => ({
  environment: 'Production' as const,
  notificationType: 'DID_RENEW',
  subtype: null,
  notificationUUID: 'n-1',
  signedDate: 1_800_000_000_000,
  transaction: {
    appAccountToken: null as string | null,
    productId: 'cloud_yearly',
    type: 'Auto-Renewable Subscription',
    originalTransactionId: '100',
    transactionId: '101',
    purchaseDate: 1_790_000_000_000,
    expiresDate: 1_830_000_000_000,
    revocationDate: null,
    revocationReason: null,
    inAppOwnershipType: 'PURCHASED',
    ...tx,
  },
  renewal: { autoRenewStatus: 1 },
  ...over,
})

// --- /run ---------------------------------------------------------------------

/** A signed-in caller with no roles: it gets what it can act on (D35). */
const SIGNED = 'uid-tester'

function call(handler: ReturnType<typeof runHandler>, { path = '/run/shop:appstore-notification', body = { signedPayload: 'renew' } as unknown, method = 'POST' } = {}) {
  const sent = { status: 200, headers: {} as Record<string, string>, body: undefined as unknown }
  return new Promise<typeof sent>((resolve) => {
    const res = {
      set(name: string, value: string) {
        sent.headers[name.toLowerCase()] = value
        return res
      },
      removeHeader(name: string) {
        delete sent.headers[name.toLowerCase()]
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
      end() {
        resolve(sent)
        return res
      },
    }
    const req = { method, path, body, query: {}, headers: {}, ip: '192.0.2.77', get: () => undefined }
    void handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
  })
}

async function runHarness({ roles = [] as string[], uid = null as string | null, invoke = [{ role: 'public' }], status = 'active', source = '', failWrites = false } = {}) {
  const as = { uid, roles }
  const store = new MemoryStore()
  const decided = decideInstall({
    manifest: manifest({}, { invoke, ...(source ? { source } : {}) }),
    existing: null,
    previousManifest: null,
    principal: { uid: 'conf', roles: [ROLES.configurator] },
    nowIso: '2026-12-06T00:00:00Z',
    logId: 'l',
    validate: opts,
  }) as { records: { grant: { data: Grant } } }
  await store.set('grant/shop', { ...decided.records.grant.data, status } as unknown as Record<string, unknown>)
  const token = await accountTokenFor('person-ada', 'shop', store)
  const answers = {
    renew: verified({}, { appAccountToken: token }),
    stranger: verified({}, { appAccountToken: '00000000-0000-4000-8000-000000000000' }),
    older: verified({ signedDate: 1_700_000_000_000, notificationType: 'REFUND' }, { appAccountToken: token, revocationDate: 1_700_000_000_000 }),
    refund: verified({ signedDate: 1_810_000_000_000, notificationType: 'REFUND' }, { appAccountToken: token, revocationDate: 1_805_000_000_000 }),
    // Unlimited, bought before sign-in (#4871): no token.
    bought: verified({ notificationType: null, notificationUUID: null }, { productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '500', transactionId: '500', expiresDate: null }),
    boughtRefund: verified({ signedDate: 1_820_000_000_000, notificationType: 'REFUND' }, { productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '500', transactionId: '500', expiresDate: null, revocationDate: 1_815_000_000_000 }),
    // A family member's copy of Ada's Unlimited: its own ids, and (to be safe) Ada's token on it.
    shared: verified({ notificationType: null }, { appAccountToken: token, inAppOwnershipType: 'FAMILY_SHARED', productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '600', transactionId: '600', expiresDate: null }),
    sharedRevoke: verified({ signedDate: 1_830_000_000_000, notificationType: 'REVOKE' }, { appAccountToken: token, inAppOwnershipType: 'FAMILY_SHARED', productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '600', transactionId: '600', expiresDate: null, revocationDate: 1_829_000_000_000 }),
    // F1: Apple's refund lands while the purchase is unclaimed; the buyer later posts the pre-refund JWS.
    refundFirst: verified({ signedDate: 1_810_000_000_000, notificationType: 'REFUND' }, { productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '700', transactionId: '700', expiresDate: null, revocationDate: 1_805_000_000_000 }),
    preRefund: verified({ notificationType: null, notificationUUID: null, signedDate: 1_800_000_000_000 }, { productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '700', transactionId: '700', expiresDate: null }),
    familyRevokeFirst: verified({ signedDate: 1_810_000_000_000, notificationType: 'REVOKE' }, { inAppOwnershipType: 'FAMILY_SHARED', productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '800', transactionId: '800', expiresDate: null, revocationDate: 1_809_000_000_000 }),
    familyPreRevoke: verified({ notificationType: null, notificationUUID: null, signedDate: 1_800_000_000_000 }, { inAppOwnershipType: 'FAMILY_SHARED', productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '800', transactionId: '800', expiresDate: null }),
    // m3: Ada's own Unlimited (her token), and a family copy she claims on the same account.
    adaOwn: verified({ notificationType: null, notificationUUID: null, signedDate: 1_800_000_000_000 }, { appAccountToken: token, productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '900', transactionId: '900', expiresDate: null }),
    copyForAda: verified({ notificationType: null, notificationUUID: null, signedDate: 1_801_000_000_000 }, { inAppOwnershipType: 'FAMILY_SHARED', productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '901', transactionId: '901', expiresDate: null }),
    copyRevoke: verified({ signedDate: 1_820_000_000_000, notificationType: 'REVOKE' }, { inAppOwnershipType: 'FAMILY_SHARED', productId: 'unlimited_shows', type: 'Non-Consumable', originalTransactionId: '901', transactionId: '901', expiresDate: null, revocationDate: 1_819_000_000_000 }),
  }
  const handler = runHandler({
    store,
    roles: async () => ({ name: '', contacts: [], roles: as.roles, ...(as.uid ? { principal: { uid: as.uid } } : {}) }) as unknown as UserRoles,
    atoms: (held, caller, unavailable) =>
      procedureAtoms(
        held,
        {
          appstore: () => stubVerifier(answers),
          personForAccountToken: (t) => personForAccountToken(t, 'shop', store),
          // Nobody here has a person until they first claim something.
          person: async () => as.uid?.replace('uid-', 'person-') ?? null,
          entitlements: failWrites
            ? async () => {
                throw new Error('the store is down')
              }
            : entitlementWriter(store),
          claims: purchaseClaims(store, 'shop'),
          unavailable,
          now: () => '2026-12-06T12:00:00.000Z',
        },
        caller
      ),
  })
  const row = async (who = 'person-ada', entitlement = 'cloud') => (await store.get(entitlementPath('shop:entitlement', who, entitlement))).data
  const signIn = (who: string | null) => {
    as.uid = who
  }
  return { store, handler, row, signIn }
}

describe('a purchase made before sign-in is claimed by the first signed-in caller (#4871)', () => {
  const purchase = (signedTransaction: string) => ({ path: '/run/shop:appstore-purchase', body: { signedTransaction } })

  test('claimed, recorded, and later notifications follow the claim', async () => {
    const { handler, row, signIn } = await runHarness()
    signIn('uid-bob')
    const r = await call(handler, purchase('bought'))
    expect([r.status, r.body]).toEqual([200, { entitlement: 'unlimited', claimed: true, reason: '', applied: true }])
    expect(await row('person-bob', 'unlimited')).toMatchObject({ person: 'person-bob', originalTransactionId: '500', revokedAt: null })

    // Posting it again is harmless: it is already Bob's, so there is nothing to claim.
    expect((await call(handler, purchase('bought'))).body).toEqual({ entitlement: 'unlimited', claimed: false, reason: '', applied: true })

    // Apple's refund carries no token either; the claim says whose it is.
    signIn(null)
    const refund = await call(handler, { body: { signedPayload: 'boughtRefund' } })
    expect(refund.body).toEqual({ entitlement: 'unlimited', action: 'revoke', applied: true })
    expect((await row('person-bob', 'unlimited')).revokedAt).toBe(new Date(1_815_000_000_000).toISOString())
  })

  test("a family member's shared transaction is theirs to claim, whatever token it carries, and its notifications follow them", async () => {
    const { handler, row, signIn } = await runHarness()
    signIn('uid-kid')
    const r = await call(handler, purchase('shared'))
    expect(r.body).toEqual({ entitlement: 'unlimited', claimed: true, reason: '', applied: true })
    expect(await row('person-kid', 'unlimited')).toMatchObject({ person: 'person-kid', originalTransactionId: '600' })
    expect((await row('person-ada', 'unlimited'))).toEqual({})
    // The purchaser stops sharing: Apple REVOKEs the member's transaction, under its own id.
    signIn(null)
    expect((await call(handler, { body: { signedPayload: 'sharedRevoke' } })).body).toEqual({ entitlement: 'unlimited', action: 'revoke', applied: true })
    expect((await row('person-kid', 'unlimited')).revokedAt).not.toBeNull()
  })

  test('a refund that lands before the claim is remembered: claiming the pre-refund transaction grants nothing (0.7.0 re-review F1)', async () => {
    const { handler, row, signIn } = await runHarness()
    expect((await call(handler, { body: { signedPayload: 'refundFirst' } })).body).toEqual({ entitlement: 'unlimited', action: 'revoke', applied: false })
    signIn('uid-bob')
    const r = await call(handler, purchase('preRefund'))
    expect(r.body).toEqual({ entitlement: 'unlimited', claimed: true, reason: '', applied: false })
    expect(await row('person-bob', 'unlimited')).toMatchObject({ originalTransactionId: '700', revokedAt: new Date(1_805_000_000_000).toISOString() })
  })

  test("a family REVOKE that lands before the member's claim is remembered too (F1)", async () => {
    const { handler, row, signIn } = await runHarness()
    await call(handler, { body: { signedPayload: 'familyRevokeFirst' } })
    signIn('uid-kid')
    const r = await call(handler, purchase('familyPreRevoke'))
    expect(r.body).toMatchObject({ claimed: true, applied: false })
    expect((await row('person-kid', 'unlimited')).revokedAt).toBe(new Date(1_809_000_000_000).toISOString())
  })

  test("a family copy claimed on the purchaser's own account never revokes the purchaser's own purchase (0.7.0 re-review m3)", async () => {
    const { handler, row, signIn } = await runHarness()
    signIn('uid-ada')
    expect((await call(handler, purchase('adaOwn'))).body).toMatchObject({ applied: true })
    expect((await call(handler, purchase('copyForAda'))).body).toEqual({ entitlement: 'unlimited', claimed: true, reason: '', applied: false })
    signIn(null)
    expect((await call(handler, { body: { signedPayload: 'copyRevoke' } })).body).toEqual({ entitlement: 'unlimited', action: 'revoke', applied: false })
    expect(await row('person-ada', 'unlimited')).toMatchObject({ originalTransactionId: '900', revokedAt: null })
  })

  test("the first claim wins: someone else posting the same purchase records it for its owner, never for themselves", async () => {
    const { handler, row, signIn, store } = await runHarness()
    signIn('uid-bob')
    await call(handler, purchase('bought'))
    signIn('uid-eve')
    const eve = await call(handler, purchase('bought'))
    expect(eve.body).toEqual({ entitlement: 'unlimited', claimed: false, reason: '', applied: true })
    expect((await store.get(entitlementPath('shop:entitlement', 'person-eve', 'unlimited'))).exists).toBe(false)
    expect((await row('person-bob', 'unlimited')).person).toBe('person-bob')
    // The claim says whose it is, and in which app.
    expect((await store.query('system:purchase-claim', { orderBy: '~' })).map((d) => [d.data.person, d.data.app])).toEqual([['person-bob', 'shop']])
  })

  test('refused: anonymous, a notification, a purchase with its token', async () => {
    const { handler, signIn, store } = await runHarness()
    const anonymous = await call(handler, purchase('bought'))
    expect(anonymous.body).toEqual({ entitlement: 'unlimited', claimed: false, reason: 'not-signed-in', applied: false })
    expect(await store.query('system:purchase-claim', { orderBy: '~' })).toEqual([])

    signIn('uid-bob')
    // Ada's renewal has her token: the claim is refused and it stays hers.
    const claimNotification = `
function f({ input, caller }) {
  let n = appstoreNotification({ signedPayload: input.p })
  let c = entitlementClaim({ handle: n.handle })
  return { c }
}`
    const tokened = `
function f({ input, caller }) {
  let t = appstoreTransaction({ signedTransaction: input.p })
  let c = entitlementClaim({ handle: t.handle })
  return { c }
}`
    const { compileProcedure, runProcedure } = await import('./vm')
    const caps = (await import('./install')).heldFor(['shop:appstore', 'shop:entitlements'], manifest().capabilities ?? {})
    const adaToken = await accountTokenFor('person-ada', 'shop', store)
    const run = async (source: string, p: string) => {
      const out = compileProcedure(source, Object.keys(caps))
      if ('error' in out) throw new Error(out.error)
      const atoms = procedureAtoms(caps, {
        appstore: () => stubVerifier({ renew: verified({}, { appAccountToken: adaToken }), bought: verified({ notificationType: null }, { originalTransactionId: '500' }) }),
        personForAccountToken: (t) => personForAccountToken(t, 'shop', store),
        person: async () => 'person-bob',
        entitlements: entitlementWriter(store),
        claims: purchaseClaims(store, 'shop'),
      }, { uid: 'uid-bob', person: null, roles: [] })
      return (await runProcedure(out.ast, { input: { p }, caller: { uid: 'uid-bob', person: null, roles: [] } }, atoms)).result
    }
    expect(await run(claimNotification, 'bought')).toEqual({ c: { claimed: false, reason: 'not-a-transaction' } })
    expect(await run(tokened, 'renew')).toEqual({ c: { claimed: false, reason: 'has-token' } })
    expect(await store.query('system:purchase-claim', { orderBy: '~' })).toEqual([])
  })
})

describe('POST /run', () => {
  test('the name comes from the path or ?p=', () => {
    expect(procedureNameOf('/run/shop:appstore-notification', {})).toBe('shop:appstore-notification')
    expect(procedureNameOf('/shop:appstore-notification', {})).toBe('shop:appstore-notification')
    expect(procedureNameOf('/run', { p: 'shop:x' })).toBe('shop:x')
    for (const bad of ['/run', '/run/nonamespace', '/run/shop:a/b', '/run/%E0%A4%A']) expect(procedureNameOf(bad, {})).toBeNull()
  })

  test("a notification records the entitlement, from Apple's facts alone", async () => {
    const { handler, row } = await runHarness()
    const r = await call(handler)
    expect([r.status, r.body]).toEqual([200, { entitlement: 'cloud', action: 'grant', applied: true }])
    expect(await row()).toEqual({
      person: 'person-ada', entitlement: 'cloud', source: 'appstore', environment: 'Production', productId: 'cloud_yearly',
      originalTransactionId: '100', transactionId: '101', expiresAt: new Date(1_830_000_000_000).toISOString(), revokedAt: null,
      asOf: new Date(1_800_000_000_000).toISOString(), _created: '2026-12-06T12:00:00.000Z', _modified: '2026-12-06T12:00:00.000Z', _by: 'shop:entitlements',
    })
  })

  test('repeats are harmless, older news is stale, newer news wins', async () => {
    const { handler, row } = await runHarness()
    await call(handler)
    expect((await call(handler)).body).toEqual({ entitlement: 'cloud', action: 'grant', applied: true })
    expect((await call(handler, { body: { signedPayload: 'older' } })).body).toEqual({ entitlement: 'cloud', action: 'revoke', applied: false })
    expect((await row()).revokedAt).toBeNull()
    await call(handler, { body: { signedPayload: 'refund' } })
    expect((await row()).revokedAt).toBe(new Date(1_805_000_000_000).toISOString())
  })

  test('a token that names nobody here records nothing', async () => {
    const { handler, store } = await runHarness()
    const r = await call(handler, { body: { signedPayload: 'stranger' } })
    expect(r.body).toEqual({ entitlement: 'cloud', action: 'grant', applied: false })
    expect(await store.query('shop:entitlement', { orderBy: '~' })).toEqual([])
  })

  test("the status says what happened, not what the author's message says (#4885)", async () => {
    const says = (message: string) => `
function f({ input, caller }) {
  let e = Error('${message}')
  return { e }
}`
    for (const message of ['the store is down; try again', 'Input validation failed: not really']) {
      const { handler } = await runHarness({ source: says(message), uid: SIGNED })
      const r = await call(handler, { body: { signedPayload: 'renew' } })
      expect([message, r.status]).toEqual([message, 422])
      expect(r.headers['retry-after']).toBeUndefined()
    }
    const down = await runHarness({ failWrites: true, uid: SIGNED })
    const r = await call(down.handler, { body: { signedPayload: 'renew' } })
    expect([r.status, r.headers['retry-after']]).toEqual([503, '60'])
  })

  test('an unsigned caller gets one answer for every failure, the author\'s message included (D35, #5065)', async () => {
    const one = (r: { status: number; body: unknown; headers: Record<string, string> }) =>
      JSON.stringify([r.status, r.body, r.headers['cache-control'] ?? null, r.headers['retry-after'] ?? null])
    const ONE = JSON.stringify([404, { error: 'not-found', message: 'not found' }, 'no-store', null])
    const says = `
function f({ input, caller }) {
  let e = Error('the store is down; try again')
  return { e }
}`
    const { handler } = await runHarness()
    const answers = {
      unknown: await call(handler, { path: '/run/shop:nope' }),
      noName: await call(handler, { path: '/run/' }),
      badBody: await call(handler, { body: [] }),
      badInput: await call(handler, { body: { wrong: 1 } }),
      unverified: await call(handler, { body: { signedPayload: 'forged' } }),
      authorsError: await call((await runHarness({ source: says })).handler),
      capabilityDown: await call((await runHarness({ failWrites: true })).handler),
      notYours: await call((await runHarness({ invoke: [{ role: ROLES.admin }] })).handler),
      revoked: await call((await runHarness({ status: 'revoked' })).handler),
    }
    for (const [what, r] of Object.entries(answers)) expect(`${what}: ${one(r)}`).toBe(`${what}: ${ONE}`)
    // A legitimate call is still answered: Apple's notifications come unsigned.
    expect((await call(handler, { body: { signedPayload: 'stranger' } })).status).toBe(200)
  })

  test('refusals: unknown, not invoked, bad body, failed verification, revoked grant', async () => {
    const { handler } = await runHarness({ uid: SIGNED })
    expect((await call(handler, { path: '/run/shop:nope' })).status).toBe(404)
    expect((await call(handler, { body: { wrong: 1 } })).status).toBe(400)
    expect((await call(handler, { body: [] })).status).toBe(400)
    const unverified = await call(handler, { body: { signedPayload: 'forged' } })
    expect(unverified.status).toBe(422)
    expect(String((unverified.body as { message: string }).message)).toContain('did not verify')
    expect((await call(handler, { method: 'GET' })).status).toBe(403)

    // Not the caller's to call answers exactly as not installed: no 403 that
    // says it exists, no list of the roles that may (#5061).
    const adminsOnly = await runHarness({ invoke: [{ role: ROLES.admin }], uid: SIGNED })
    const notYours = await call(adminsOnly.handler)
    const missing = await call(adminsOnly.handler, { path: '/run/shop:nope' })
    expect(notYours.status).toBe(404)
    expect(JSON.stringify(notYours.body).replace('appstore-notification', 'nope')).toBe(JSON.stringify(missing.body))
    expect(JSON.stringify(notYours.body)).not.toMatch(/admin|owner|configurator|developer|editor|author/)
    const admin = await runHarness({ invoke: [{ role: ROLES.admin }], roles: [ROLES.admin], uid: 'uid-root' })
    expect((await call(admin.handler)).status).toBe(200)

    const revoked = await runHarness({ status: 'revoked', uid: SIGNED })
    expect((await call(revoked.handler)).status).toBe(404)
  })

  // The exact answers, so an old wording can't come back with the suite green
  // (#5070; the answer-doors test checks the sites, these check the words).
  test('exact bodies: not installed, and the 500s say only that it cannot run (D35)', async () => {
    expect((await call((await runHarness({ uid: SIGNED })).handler, { path: '/run/shop:nope' })).body).toEqual({ error: 'not-found', message: 'no procedure "shop:nope" is installed here' })

    // Each harness is changed before its first call: /run caches the grant.
    const broken = async (change: (grant: Grant) => Grant) => {
      const { handler, store } = await runHarness({ uid: SIGNED })
      const grant = (await store.get('grant/shop')).data as unknown as Grant
      await store.set('grant/shop', change(grant) as unknown as Record<string, unknown>)
      const r = await call(handler)
      return [r.status, r.body]
    }
    const cantRun = [500, { error: 'internal', message: `"shop:appstore-notification" can't run on this host right now` }]
    // A capability its grant no longer holds as approved.
    expect(await broken((grant) => ({ ...grant, capabilities: {} }))).toEqual(cantRun)
    // A source that doesn't compile.
    const key = approvalName('shop:appstore-notification')
    expect(await broken((grant) => ({ ...grant, procedures: { ...grant.procedures, [key]: { ...grant.procedures?.[key], source: 'function broken( {' } } }))).toEqual(cantRun)
  })
})

test('/run gives feedItem a reader, as the docs say (0.8.0 review m1: it never did)', async () => {
  const { readFileSync } = await import('fs')
  const src = readFileSync(new URL('./run-endpoint.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const real = src.slice(src.indexOf('export const handleRun'))
  expect(real).toMatch(/feeds:\s*runFeeds/)
  expect(src).toMatch(/const runFeeds = feedReader\(/)
})
