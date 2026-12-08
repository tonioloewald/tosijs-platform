/**
 * end-all leaves no minted token behind (0.8.0 review M2): a custom token the
 * platform minted before an account ended its sessions can't start a session.
 *
 * Run: cd functions && bun test src/sessions-ended.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { identity, setIdentityProvider, type IdentityProvider } from './identity'
import { getUserRoles, type AuthenticatedRequest } from './utilities'
import { setDataStoreProvider, type DataStoreProvider } from './datastore'
import { MemoryStore } from './collections/store'
import { MINTED_AT, forgetSessionsEnded, mintedBeforeEnd, recordSessionsEnded, sessionsEndedAt } from './sessions-ended'

describe('a token minted before its account ended its sessions', () => {
  test('is refused; one minted after, or not minted by the platform, is judged by revocation alone', () => {
    expect(mintedBeforeEnd({ [MINTED_AT]: 1_000 }, 2_000)).toBe(true)
    expect(mintedBeforeEnd({ [MINTED_AT]: 3_000 }, 2_000)).toBe(false)
    expect(mintedBeforeEnd({ [MINTED_AT]: 1_000 }, null)).toBe(false)
    expect(mintedBeforeEnd({}, 2_000)).toBe(false)
  })

  test('role resolution treats it as anonymous, end to end', async () => {
    forgetSessionsEnded()
    const store = new MemoryStore()
    let claims: Record<string, unknown> = {}
    const saved = identity()
    setIdentityProvider({ ...saved, verifyIdToken: async () => ({ uid: 'ada', ...claims }) as never, customClaims: async () => ({}) } as IdentityProvider)
    const previous = setDataStoreProvider({ store, storeFor: () => store, computedBackend: () => ({}) } as unknown as DataStoreProvider)
    const who = async () => (await getUserRoles({ headers: { authorization: 'Bearer t' } } as unknown as AuthenticatedRequest)).principal?.uid ?? null
    try {
      claims = { [MINTED_AT]: 1_000 }
      expect(await who()).toBe('ada')
      await recordSessionsEnded(store, 'ada', 2_000)
      expect(await sessionsEndedAt(store, 'ada')).toBe(2_000)
      // The token minted at 1 000 (a pairing an attacker took, say) no longer signs anyone in...
      expect(await who()).toBeNull()
      // ...one minted after the end does, and so does a sign-in the platform didn't mint.
      claims = { [MINTED_AT]: 3_000 }
      expect(await who()).toBe('ada')
      claims = {}
      expect(await who()).toBe('ada')
    } finally {
      setIdentityProvider(saved)
      setDataStoreProvider(previous)
      forgetSessionsEnded()
    }
  })
})
