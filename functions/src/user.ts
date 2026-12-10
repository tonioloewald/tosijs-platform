import type { Handler } from './http'
import compression from 'compression'

import { optionsResponse, getUserRoles } from './utilities'
import type { UserRoles } from './collections/roles'
import { noStore } from './errors'
import { accountTokenFor } from './account-token'
import { dataStore } from './datastore'
import { log } from './log'

const compressResponse = compression()

/**
 * What `GET /user` tells a caller about itself (D35, #5069): its grant's name,
 * its own roles (which the blog's admin screens read; the owner, 2026-12-09:
 * a caller's own information is allowed), who signed in, and the token it
 * presented, if any.
 *
 * Never the role document's `userIds` or `contacts`: a document may be shared,
 * and those are the other holders' accounts and addresses, which no caller is
 * told, a trusted one included. Nor the document's id.
 */
export function ownView(userRoles: UserRoles): Record<string, unknown> {
  const { name, roles, principal, token } = userRoles
  return {
    name,
    roles,
    ...(principal ? { principal } : {}),
    ...(token ? { token } : {}),
  }
}

export const handleUser: Handler = async (req, res) => {
  // A platform API response is about the caller who asked — never shared
  // by a CDN (#27). Set FIRST, so it also covers an uncaught throw and the
  // rate-limit / method refusals inside optionsResponse. A handler that is
  // genuinely public may override it.
  noStore(res)
  if (optionsResponse(req, res)) {
    return
  }
  const userRoles = await getUserRoles(req)
  // A signed-in caller also gets their account's token, the UUID an app sets
  // as StoreKit's appAccountToken (#4842). Minted on first ask; a failure to
  // mint leaves it out rather than failing the roles.
  const uid = userRoles.principal?.uid
  let accountToken: string | undefined
  if (uid) {
    try {
      accountToken = await accountTokenFor(uid, dataStore)
    } catch (e) {
      log.error('user: could not read or mint the account token', e)
    }
  }
  compressResponse(req, res, () => {
    const mine = ownView(userRoles)
    res.json(accountToken ? { ...mine, accountToken } : mine)
  })
}
