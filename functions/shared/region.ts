/**
 * Where a host's functions run (#4844).
 *
 * A host names its region once, as `HOST_REGION` in its `functions/.env.<alias>`
 * (the provisioner's `--functions-region` writes it). The functions deploy
 * there, the client's base URL names it, and every script finds the host
 * through it. Unset means us-central1, where every host made before #4844
 * runs, so they need no change.
 *
 * Hosting needs nothing: a rewrite that names a function without a region goes
 * to wherever the same deploy put it. Moving a LIVE host to another region is
 * a different operation: the deploy deletes the functions in the old region and
 * creates them in the new one, so their URLs change under every client. So the
 * provisioner refuses to change a region it already wrote.
 */

export const DEFAULT_REGION = 'us-central1'

const REGION = /^[a-z]+-[a-z]+[0-9]+$/

export const isRegion = (value: unknown): value is string => typeof value === 'string' && REGION.test(value)

/**
 * The region an environment names. A malformed one throws, so a typo fails the
 * deploy instead of putting the functions somewhere nobody chose.
 */
export function regionFrom(env: Record<string, string | undefined>): string {
  const region = env.HOST_REGION?.trim()
  if (!region) return DEFAULT_REGION
  if (!isRegion(region)) throw new Error(`HOST_REGION ${JSON.stringify(region)} is not a region (for example europe-west1)`)
  return region
}

/** The base URL of a project's functions in a region. */
export const functionsBase = (projectId: string, region: string = DEFAULT_REGION): string =>
  `https://${region}-${projectId}.cloudfunctions.net`

/**
 * The region a client config's `PRODUCTION_BASE` (`//<region>-<project>.cloudfunctions.net/`)
 * names, or the default when it names none (a custom domain, say).
 */
export function regionOfBase(base: string, projectId: string): string {
  const host = base.replace(/^(https?:)?\/\//, '').split('/')[0] ?? ''
  const suffix = `-${projectId}.cloudfunctions.net`
  const region = host.endsWith(suffix) ? host.slice(0, -suffix.length) : ''
  return isRegion(region) ? region : DEFAULT_REGION
}
