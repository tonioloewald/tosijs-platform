import { expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { orThrow, refusalMessage } from './service-result'

test('a refusal is thrown, in the host’s words; anything else comes back as it was', () => {
  const refused = new Error(
    JSON.stringify({
      error: 'forbidden',
      message: 'sign in again, then try',
      requires: { fresh: true },
    })
  )
  expect(() => orThrow(refused)).toThrow(/^sign in again, then try$/)
  for (const answer of [undefined, null, 0, '', [], { message: 'data' }]) {
    expect(orThrow(answer)).toBe(answer as never)
  }
})

test('an answer that isn’t the host’s shape still says something', () => {
  expect(refusalMessage('<html>502</html>')).toBe('<html>502</html>')
  expect(refusalMessage('{"error":"internal"}')).toBe('{"error":"internal"}')
  expect(refusalMessage('')).toContain('did not say why')
})

// It said "Role updated" about a change the host had refused.
test('the role editor checks every answer it gets', () => {
  const source = readFileSync(join(import.meta.dir, 'role-manager.ts'), 'utf8')
  const calls = source.match(/fb\.service\.\w+\.\w+\(/g) ?? []
  expect(calls).toHaveLength(4)
  expect(
    source.match(/orThrow\(\s*await fb\.service\.\w+\.\w+\(/g)
  ).toHaveLength(calls.length)
})
