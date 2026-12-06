import type { Handler } from './http'
import compression from 'compression'

import { optionsResponse, getUserRoles } from './utilities'
import { noStore } from './errors'
import { accountTokenFor } from './account-token'
import { dataStore } from './datastore'
import { log } from './log'

const compressResponse = compression()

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
    res.json(accountToken ? { ...userRoles, accountToken } : userRoles)
  })
}
