/**
 * A host that serves dev identities answers only to this machine's browsers.
 *
 * Dev identities are unsigned (identity.ts): whoever can send a request with
 * one is whoever it names, the owner included. serve.ts already refuses to
 * listen anywhere but loopback, but listening on loopback does not keep web
 * pages out. Any site the developer visits can send requests to
 * `127.0.0.1:5001`, and with DNS rebinding a site's own name can resolve to
 * `127.0.0.1`, which makes its requests same-origin. So `CORS: *` plus a
 * loopback bind let any page act as the owner and read `/__dev/login`'s list
 * of every role's uid and email (0.4.0 review M3), against a host that may hold
 * a copy of production loaded by `import:local`.
 *
 * The rule, for every request and socket on such a host:
 *   - the `Host` header must name loopback (`localhost`, `*.localhost`,
 *     `127.x.x.x`, `[::1]`): a rebound name is refused;
 *   - an `Origin`, when sent, must name loopback too, on any port or scheme,
 *     so the dev site (`https://localhost:8020`) keeps working;
 *   - CORS answers that origin, never `*`.
 */
import type { NextFunction, Request, Response } from 'express'
import type { IncomingMessage } from 'http'
import { fail, noStore } from '../../errors'

const LOOPBACK_NAME = /^(?:localhost|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])$/i

/** Whether a host name (no port) is this machine. */
export const isLoopbackName = (hostname: string): boolean => LOOPBACK_NAME.test(hostname)

/** Whether a `Host` header (name and optional port) names this machine. */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d+$/, '')
  return isLoopbackName(name)
}

/** Whether an `Origin` header is a page served from this machine. `null` is not. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackName(url.hostname)
  } catch {
    return false
  }
}

/** Why a request or socket handshake is refused, or null if it may proceed. */
export function loopbackProblem(req: IncomingMessage): string | null {
  if (!isLoopbackHost(req.headers.host)) {
    return 'this host serves dev identities, so it answers only to a loopback name (localhost, 127.0.0.1)'
  }
  const origin = req.headers.origin
  if (origin !== undefined && !isLoopbackOrigin(origin)) {
    return 'this host serves dev identities, so only pages served from this machine may call it'
  }
  return null
}

/** Express middleware: refuse what `loopbackProblem` refuses; CORS names the caller, never `*`. */
export function loopbackOnly(req: Request, res: Response, next: NextFunction): void {
  const problem = loopbackProblem(req)
  if (problem) {
    noStore(res)
    return fail(res, 403, 'forbidden', problem)
  }
  const origin = req.headers.origin
  res.vary('Origin')
  // Handlers set `Access-Control-Allow-Origin: *` (utilities.ts optionsResponse);
  // as the headers are written, answer the loopback page that asked instead.
  const writeHead = res.writeHead.bind(res) as (...a: unknown[]) => Response
  res.writeHead = ((...args: unknown[]) => {
    if (res.getHeader('access-control-allow-origin') !== undefined) {
      if (origin) res.setHeader('Access-Control-Allow-Origin', origin)
      else res.removeHeader('Access-Control-Allow-Origin')
    }
    return writeHead(...args)
  }) as typeof res.writeHead
  next()
}
