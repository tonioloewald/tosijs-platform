import type { Handler } from './http'
import compression from 'compression'

import { optionsResponse, getUserRoles, timestamp } from './utilities'
import { noStore } from './errors'

const compressResponse = compression()

/**
 * A liveness check: the deploy check and the tests ask it whether a host
 * answers, and `signedIn` says whether it accepted the caller's credential.
 *
 * It used to return the caller's whole role record (with its co-holders'
 * userIds and contacts) and echo the request's headers, which behind Cloud
 * Functions carry the platform's own (D35, #5069). The caller's own roles
 * come from `GET /user`.
 */
export const handleHello: Handler = async (req, res) => {
  // A platform API response is about the caller who asked — never shared
  // by a CDN (#27). Set FIRST, so it also covers an uncaught throw and the
  // rate-limit / method refusals inside optionsResponse. A handler that is
  // genuinely public may override it.
  noStore(res)
  if (optionsResponse(req, res)) {
    return
  }
  const signedIn = Boolean((await getUserRoles(req)).principal)
  const name = typeof req.query.name === 'string' ? req.query.name : 'to you'

  compressResponse(req, res, () => {
    res.json({
      result: `hello ${name} too!`,
      timestamp: timestamp(),
      signedIn,
      version: 3,
    })
  })
}
