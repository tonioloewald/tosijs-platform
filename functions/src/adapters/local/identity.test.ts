/**
 * Dev identity tokens are signed by the process that runs the host (0.4.0
 * review S7): one made up elsewhere, or kept from an earlier start, is refused.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { spawnSync } from 'child_process'
import { join } from 'path'
import { devIdentities, devSignIn, devToken, DEV_TOKEN_PREFIX } from './identity'
import { SIGN_IN_LEVELS, signInLevel } from '../../auth/sign-in-level'

const ids = devIdentities()
const unsigned = (claims: object) => DEV_TOKEN_PREFIX + Buffer.from(JSON.stringify(claims)).toString('base64url')

describe('dev identity tokens', () => {
  test("this process's token verifies, with its claims", async () => {
    const who = await ids.verifyIdToken(devToken({ sub: 'alice', email: 'alice@example.invalid' }))
    expect(who.uid).toBe('alice')
    expect(who.email).toBe('alice@example.invalid')
  })

  test('a dev token signs in at the level asked for, and at provider when none is (#5030, #5037)', async () => {
    for (const level of SIGN_IN_LEVELS) {
      const who = await ids.verifyIdToken(devToken({ sub: 'alice', ...devSignIn(level) }))
      expect([level, signInLevel(who).level]).toEqual([level, level])
    }
    const plain = await ids.verifyIdToken(devToken({ sub: 'alice' }))
    expect(signInLevel(plain).level).toBe('provider')
    expect(signInLevel(plain).at).toBeGreaterThan(Date.now() - 60_000)
  })

  test('an unsigned token, the old format, is refused', async () => {
    await expect(ids.verifyIdToken(unsigned({ sub: 'alice' }))).rejects.toThrow(/malformed/)
  })

  test('changing the claims breaks the signature', async () => {
    const [, mac] = devToken({ sub: 'alice' }).slice(DEV_TOKEN_PREFIX.length).split('.')
    const forged = `${unsigned({ sub: 'owner' })}.${mac}`
    await expect(ids.verifyIdToken(forged)).rejects.toThrow(/not signed by this host/)
  })

  test("another process's token is refused: the key is made at start", async () => {
    const identity = join(import.meta.dir, 'identity.ts')
    const r = spawnSync(
      'bun',
      ['-e', `import { devToken } from ${JSON.stringify(identity)}; console.log(devToken({ sub: 'alice' }))`],
      { encoding: 'utf8' }
    )
    expect(r.status).toBe(0)
    const elsewhere = r.stdout.trim()
    expect(elsewhere.startsWith(DEV_TOKEN_PREFIX)).toBe(true)
    await expect(ids.verifyIdToken(elsewhere)).rejects.toThrow(/not signed by this host/)
  })
})
