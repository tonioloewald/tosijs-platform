import type { Handler } from './http'
import compression from 'compression'

import { optionsResponse, getUserRoles } from './utilities'
import type { UserRoles } from './collections/roles'
import { noStore } from './errors'
import { accountTokenFor } from './account-token'
import { withPerson } from './persons'
import { NAMESPACE_PATTERN } from './collections/namespace'
import type { Grant } from './install/apply'
import { dataStore } from './datastore'
import { log } from './log'

const compressResponse = compression()

/**
 * What `GET /user` tells a caller about itself (D35, #5069): its grant's name,
 * its own roles (which the blog's admin screens read; the owner, 2026-12-09:
 * a caller's own information is allowed), who signed in, and the token it
 * presented, if any.
 *
 * Never the role document's `persons` or `contacts`: a document may be shared,
 * and those are the other holders and their addresses, which no caller is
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

/** Is `name` an app installed here that sells through the App Store? */
async function sellsOnAppStore(name: string): Promise<boolean> {
  if (!NAMESPACE_PATTERN.test(name)) return false
  try {
    const doc = await dataStore.get(`grant/${name}`)
    const grant = doc.exists ? (doc.data as unknown as Grant) : null
    if (!grant || (grant.status !== 'active' && grant.status !== 'pending')) return false
    return Object.values(grant.capabilities ?? {}).some((c) => (c as { kind?: unknown }).kind === 'appstore')
  } catch (e) {
    log.error('user: could not read the app asked for', e)
    return false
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
  // `?app=<name>`, signed in: also the person's token in that app, the UUID it
  // sets as StoreKit's appAccountToken (#4842, #5033). Minted on first ask; a
  // failure to mint leaves it out rather than failing the roles. Asked for by
  // name, so a visitor to a host that sells nothing leaves no record.
  const app = req.query.app
  let accountToken: string | undefined
  if (typeof app === 'string' && userRoles.principal && (await sellsOnAppStore(app))) {
    try {
      const { person } = await withPerson(dataStore, userRoles)
      if (person) accountToken = await accountTokenFor(person, app, dataStore)
    } catch (e) {
      log.error('user: could not read or mint the account token', e)
    }
  }
  compressResponse(req, res, () => {
    const mine = ownView(userRoles)
    res.json(accountToken ? { ...mine, accountToken } : mine)
  })
}
