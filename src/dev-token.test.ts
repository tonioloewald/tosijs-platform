/**
 * The client reads a dev identity token's claims in the format the local host
 * signs (0.5.0 re-review: after S7 signed the tokens, the client's decode of
 * the whole remainder threw, and every claim came out undefined).
 */
import { test, expect } from 'bun:test'
import { devTokenClaims } from '../functions/shared/dev-token'
import { devToken } from '../functions/src/adapters/local/identity'

test('the claims of a signed token, and nothing from anything else', () => {
  const token = devToken({ sub: 'ada', email: 'ada@example.invalid', name: 'Ada' })
  expect(token.split('.')).toHaveLength(3)
  // A dev token signs in at `basic` unless it says otherwise (#5030).
  expect(devTokenClaims(token)).toEqual({
    sub: 'ada',
    email: 'ada@example.invalid',
    name: 'Ada',
    firebase: { sign_in_provider: 'google.com' },
    auth_time: expect.any(Number),
  })
  for (const bad of ['', 'dev.', 'dev.!!!.x', 'Bearer x', `dev.${btoa('[1]')}.x`]) expect(devTokenClaims(bad)).toBeNull()
})
