/**
 * This release's new store paths, on Firestore (the emulator), not only SQLite
 * and memory (0.8.0 review: "verified only on SQLite and in memory"):
 * account deletion's equality queries with no order, pairing's single-use
 * steps, and the preview's grant scan. Skips, saying so, without an emulator.
 *
 * Run: cd functions && TEST_FIRESTORE_EMULATOR_HOST=127.0.0.1:8181 bun test src/adapters/firebase/account-paths.integration.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect, beforeAll, afterAll } from 'bun:test'
import { firestoreStoreFor } from './firestore-store'
import type { CollectionMap } from '../../collections/access'
import { deleteAccountData } from '../../account-delete'
import { approvePairing, createPairing, forgetAccountPairings, redeemPairing } from '../../pairing'

const HOST = process.env.FIRESTORE_EMULATOR_HOST ?? ''
const PROJECT = process.env.GCLOUD_PROJECT ?? ''
// Refuse outright rather than trust the preload: this suite WRITES.
if (!/^127\.0\.0\.1:\d+$/.test(HOST) || !PROJECT.startsWith('demo-')) {
  throw new Error('account paths: not pointed at the Firestore emulator; is test-setup.ts preloaded?')
}
const CLEAR = `http://${HOST}/emulator/v1/projects/${PROJECT}/databases/(default)/documents`

let running = false
try {
  const res = await fetch(`http://${HOST}/v1/projects/${PROJECT}/databases/(default)/documents/probe/probe`, { signal: AbortSignal.timeout(2000) })
  running = (res.headers.get('content-type') ?? '').includes('application/json')
} catch {
  running = false
}

if (!running) {
  test('account paths on Firestore', () => {
    console.log(`   [SKIPPED] Firestore emulator not running at ${HOST}: account deletion and pairing NOT verified on Firestore`)
  })
} else {
  const store = firestoreStoreFor({} as CollectionMap)
  const TOKEN = '11111111-1111-4111-8111-111111111111'
  beforeAll(async () => {
    await fetch(CLEAR, { method: 'DELETE' })
  })
  afterAll(async () => {
    await fetch(CLEAR, { method: 'DELETE' })
  })

  test('deleting an account on Firestore: its rows go (no _created on any of them), its claim is released, another account stays', async () => {
    await store.set('grant/shop', { name: 'shop', activeVersion: '1.0.0', status: 'active', capabilities: { 'shop:ent': { kind: 'entitlement', collection: 'shop:ent', names: ['pro'] } } })
    await store.set('manifest/shop@1.0.0', { name: 'shop', version: '1.0.0', collections: { 'shop:library': { account: 'owner' } } })
    await store.set('shop:library/a1', { owner: 'person-a' })
    await store.set('shop:library/b1', { owner: 'person-b' })
    await store.set('shop:ent/person-a_pro', { person: 'person-a' })
    await store.set('system:account/person-a', { tokens: { shop: TOKEN } })
    await store.set(`system:account-token/${TOKEN}`, { person: 'person-a', app: 'shop' })
    await store.set('system:purchase-claim/appstore-production-1', { person: 'person-a', app: 'shop', at: 'x', revoked: { pro: { revokedAt: 'r', asOf: 'r' } } })
    expect(await deleteAccountData(store, { person: 'person-a', signIns: ['uid-a'] })).toBeGreaterThanOrEqual(2)
    for (const gone of ['shop:library/a1', 'shop:ent/person-a_pro', 'system:account/person-a', `system:account-token/${TOKEN}`]) expect((await store.get(gone)).exists).toBe(false)
    expect((await store.get('shop:library/b1')).exists).toBe(true)
    const claim = (await store.get('system:purchase-claim/appstore-production-1')).data
    expect(claim.person).toBeUndefined()
    expect(claim.revoked).toEqual({ pro: { revokedAt: 'r', asOf: 'r' } })
  })

  test('pairing on Firestore: approved once, redeemed once, and an account\'s approved pairings are found to forget', async () => {
    const deps = { store }
    const a = await createPairing(deps, 'Safari on macOS')
    expect(await approvePairing(deps, { code: a.code.replace('-', '') }, 'uid-ada')).toBe('approved')
    expect(await approvePairing(deps, { key: a.key }, 'uid-eve')).toBe('gone')
    expect(await redeemPairing(deps, a.key, a.redeem)).toMatchObject({ status: 'approved', approver: 'uid-ada' })
    expect(await redeemPairing(deps, a.key, a.redeem)).toBe('gone')
    const b = await createPairing(deps, 'Chrome on Android')
    await approvePairing(deps, { key: b.key }, 'uid-ada')
    expect(await forgetAccountPairings(store, 'uid-ada')).toBeGreaterThanOrEqual(1)
    expect(await redeemPairing(deps, b.key, b.redeem)).toBe('none')
  })

  test("the preview's grant scan finds grants with no _created", async () => {
    const grants = await store.query('grant', { orderBy: '~', limit: 500 })
    expect(grants.map((g) => g.path)).toContain('grant/shop')
  })
}
