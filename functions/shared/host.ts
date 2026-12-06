/**
 * What a host owns in its Firebase project (#4845).
 *
 * A host made for its own project owns all of it: the default Firestore
 * database, the default bucket, the `default` functions codebase and the
 * default Hosting site, and needs none of these settings.
 *
 * A host that SHARES a project with an app must own none of the app's. Our
 * rules are deny-all, so deploying them over the app's cuts its clients off,
 * and a `--force` deploy deletes every function in its codebase and every
 * index in its database that our source does not name. So a shared host
 * names its own of each, in the same `functions/.env` file as its region:
 *
 *   HOST_DATABASE  a named Firestore database (in the app's region)
 *   HOST_BUCKET    its own Cloud Storage bucket
 *   HOST_CODEBASE  its own functions codebase
 *   HOST_SITE      `none` (no Hosting), or a second Hosting site
 *
 * All four or none: a half-shared host is the dangerous case (a named database
 * with the default codebase still deletes the app's functions), so it is
 * refused, not defaulted.
 *
 * One exception, which is not sharing (D31): `HOST_SITE=none` ALONE is a host
 * that owns its project's database, bucket and codebase, and leaves Hosting to
 * an app whose clients use only Auth and this host. It deploys the platform's
 * functions, rules and indexes, and never a site. That is how an app's own
 * project hosts its backend without a second tenant (#4905).
 */

import { regionFrom } from './region'

export const DEFAULT_DATABASE = '(default)'
export const DEFAULT_CODEBASE = 'default'
export const NO_SITE = 'none'

export interface HostSettings {
  region: string
  /** `(default)`, or a shared host's named database. */
  database: string
  /** null: the project's default bucket. */
  bucket: string | null
  codebase: string
  /** null: the project's default site. `none`: no Hosting at all. */
  site: string | null
  /** Does this host share its project, and so own named resources only? */
  shared: boolean
}

const DATABASE = /^[a-z][a-z0-9-]{2,61}[a-z0-9]$/
const BUCKET = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/
const CODEBASE = /^[a-z0-9_-]{1,63}$/
const SITE = /^[a-z0-9][a-z0-9-]{0,62}$/

const SHARED_KEYS = ['HOST_DATABASE', 'HOST_BUCKET', 'HOST_CODEBASE', 'HOST_SITE'] as const

/** A host's settings from an environment. Throws on a malformed or half-set one. */
export function hostSettings(env: Record<string, string | undefined>): HostSettings {
  const region = regionFrom(env)
  const value = (key: string) => env[key]?.trim() || undefined
  const set = SHARED_KEYS.filter((key) => value(key) !== undefined)
  if (!set.length) {
    return { region, database: DEFAULT_DATABASE, bucket: null, codebase: DEFAULT_CODEBASE, site: null, shared: false }
  }
  if (set.length === 1 && set[0] === 'HOST_SITE' && value('HOST_SITE') === NO_SITE) {
    return { region, database: DEFAULT_DATABASE, bucket: null, codebase: DEFAULT_CODEBASE, site: NO_SITE, shared: false }
  }
  const missing = SHARED_KEYS.filter((key) => value(key) === undefined)
  if (missing.length) {
    throw new Error(
      `a host sharing its project names all of ${SHARED_KEYS.join(', ')}; ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} missing. ` +
        "Half-shared is the dangerous case: the app's functions, indexes or rules would be ours to replace"
    )
  }
  const database = value('HOST_DATABASE') as string
  const bucket = value('HOST_BUCKET') as string
  const codebase = value('HOST_CODEBASE') as string
  const site = value('HOST_SITE') as string
  const bad = (key: string, why: string) => new Error(`${key} ${JSON.stringify(value(key))} ${why}`)
  if (!DATABASE.test(database)) throw bad('HOST_DATABASE', 'is not a database id (4-63 lowercase letters, digits and hyphens, starting with a letter)')
  if (!BUCKET.test(bucket)) throw bad('HOST_BUCKET', 'is not a bucket name')
  if (!CODEBASE.test(codebase)) throw bad('HOST_CODEBASE', 'is not a codebase name (lowercase letters, digits, - and _)')
  if (site !== NO_SITE && !SITE.test(site)) throw bad('HOST_SITE', `is neither "${NO_SITE}" nor a site id`)
  if (codebase === DEFAULT_CODEBASE) throw bad('HOST_CODEBASE', "is the app's codebase: a deploy of it would delete the app's functions")
  return { region, database, bucket, codebase, site, shared: true }
}
