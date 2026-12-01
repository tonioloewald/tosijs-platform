/**
 * Which Host and Origin headers a dev-identity host answers (0.4.0 review M3).
 *
 * Run: cd functions && bun test src/adapters/local/loopback-guard.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { isLoopbackHost, isLoopbackOrigin, loopbackProblem } from './loopback-guard'
import type { IncomingMessage } from 'http'

describe('the Host header', () => {
  test('loopback names, with or without a port, are this machine', () => {
    for (const h of ['localhost', 'localhost:5001', '127.0.0.1:5001', '127.1.2.3', '[::1]', '[::1]:5001', 'app.localhost:5001', 'LOCALHOST']) {
      expect([h, isLoopbackHost(h)]).toEqual([h, true])
    }
  })

  test('any other name is refused, including ones that merely start like loopback', () => {
    for (const h of [undefined, '', 'rebind.attacker.example', 'rebind.attacker.example:5001', 'localhost.attacker.example', '127.0.0.1.attacker.example', 'localhostx', '10.0.0.5:5001', '0.0.0.0:5001', '[::2]:5001', '::1']) {
      expect([h, isLoopbackHost(h)]).toEqual([h, false])
    }
  })
})

describe('the Origin header', () => {
  test('a page served from this machine, on any port or scheme, may call', () => {
    for (const o of ['https://localhost:8020', 'http://127.0.0.1:5001', 'http://[::1]:3000', 'http://app.localhost']) {
      expect([o, isLoopbackOrigin(o)]).toEqual([o, true])
    }
  })

  test('another site, a null origin and a non-web scheme may not', () => {
    for (const o of ['https://evil.example', 'http://localhost.evil.example', 'null', 'file://', 'chrome-extension://abc', '']) {
      expect([o, isLoopbackOrigin(o)]).toEqual([o, false])
    }
  })
})

describe('a request', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage

  test('needs a loopback Host, and a loopback Origin when it sends one', () => {
    expect(loopbackProblem(req({ host: '127.0.0.1:5001' }))).toBeNull()
    expect(loopbackProblem(req({ host: 'localhost:5001', origin: 'https://localhost:8020' }))).toBeNull()
    expect(loopbackProblem(req({ host: 'rebind.attacker.example:5001' }))).toContain('loopback name')
    expect(loopbackProblem(req({ host: '127.0.0.1:5001', origin: 'https://evil.example' }))).toContain('this machine')
  })
})
