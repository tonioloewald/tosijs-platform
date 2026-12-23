/**
 * `preview`: the host's own page, with a link preview in its head (D32).
 *
 * A host's Hosting rewrites a route an installed manifest declares in
 * `previews` (say `/play`) to this function. It answers the site's
 * `index.html` (the same app), with og/twitter tags its stored procedure
 * describes, so a link pasted into Messages or Slack shows what it points at.
 *
 *   GET /play?show=…&episode=…  → index.html, its head carrying the preview
 *
 * - **The page is the site's own,** read from `https://<SITE_HOST>/` (the
 *   host's configured address, never one from the request), no redirects
 *   followed, and cached for five minutes. Without SITE_HOST the function
 *   answers 503: it has no page. `/`, not `/index.html`: with Hosting's
 *   common `cleanUrls`, /index.html answers 301 to / (found on the first app
 *   to use this). Hosting serves a static index.html for / before any rewrite.
 * - **It can't call itself.** The read carries `PAGE_MARKER` in its query; if
 *   a site sends / to this function (no static index.html, and a rewrite of /
 *   or `**` here), the request with the marker is refused at once, without a
 *   read of its own, so a misconfigured site gets a 502, not an endless chain.
 * - **Anything short of a preview is the plain page,** unchanged: no route, two
 *   manifests claiming one, a procedure that fails or returns no title, a feed
 *   that won't read, a client over the rate limit, or no answer within
 *   `PREVIEW_TIMEOUT_MS`. Never an error page, never a redirect.
 * - **The procedure** runs as the public caller with `{ path, query }`, its
 *   capabilities as approved (outbound only, preview/declaration.ts).
 * - **Cached by the CDN** per URL, a preview for an hour and the plain page for
 *   five minutes, or for thirty seconds when the reason may pass (a feed that
 *   didn't answer or was asked too often, a run that failed or timed out, a
 *   client over the rate limit): an unfurler keeps the card it got when the
 *   link was shared, so the next one should get the real card (#4960).
 * - **No record of what was previewed:** this code logs the route and the
 *   procedure, never the query, and the request log is excluded at the
 *   project's sink like /outbound's (`UNLOGGED_FUNCTIONS`).
 */
import type { Handler } from '../http'
import { dataStore, type DataStore } from '../datastore'
import { overRateLimit } from '../utilities'
import { fail, noStore } from '../errors'
import { log } from '../log'
import { fetchPublic, readCapped, type FetchPublicOptions } from '../egress'
import type { Grant } from '../install/apply'
import { approvalName, type ProcedureApproval } from '../procedures/declaration'
import { heldFor } from '../procedures/approvals'
import { procedureAtoms, type FeedSource } from '../procedures/atoms'
import { compiledProcedure, runProcedure, sourceHash } from '../procedures/vm'
import { PREVIEW_CALLER, previewInput, previewOf, type PreviewDeclaration } from './declaration'
import { withPreview } from './head'
import { feedReader } from './feed-reader'

/** The whole run, feed read included; past it, the plain page. */
export const PREVIEW_TIMEOUT_MS = 6_000
const PAGE_TTL_MS = 5 * 60_000
/** The query the page read carries, so this function knows its own read. */
export const PAGE_MARKER = '__preview'
const PAGE_MAX_BYTES = 1_000_000
const ROUTES_TTL_MS = 30_000
const PREVIEW_CACHE = 'public, max-age=300, s-maxage=3600'
const PLAIN_CACHE = 'public, max-age=60, s-maxage=300'
/** The plain page when the reason may pass, so the next unfurl gets the card (#4960). */
const BRIEF_CACHE = 'public, max-age=30, s-maxage=30'
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

export interface PreviewDeps {
  store: Pick<DataStore, 'query'>
  /** The site's host (SITE_HOST), e.g. `example.com`. */
  siteHost: () => string | undefined
  feeds: FeedSource
  /** Tests stub the page and the clock; deployed, fetchPublic and Date.now. */
  fetchOptions?: Pick<FetchPublicOptions, 'lookup' | 'fetch'>
  now?: () => number
}

/** The site's origin from SITE_HOST, or null when it is not a plain host name. */
export function siteOriginFrom(raw: string | undefined): string | null {
  const host = (raw ?? '').trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '')
  return HOSTNAME.test(host) ? `https://${host}` : null
}

interface Route {
  namespace: string
  grant: Grant
  declaration: PreviewDeclaration
}

export function previewHandler(deps: PreviewDeps): Handler {
  const now = deps.now ?? Date.now
  let page: { origin: string; at: number; html: Promise<string> } | null = null
  let routes: { at: number; grants: Promise<Grant[]> } | null = null

  const pageFor = (origin: string): Promise<string> => {
    const at = now()
    if (page && page.origin === origin && at - page.at < PAGE_TTL_MS) return page.html
    const html = (async () => {
      // No redirects: one could drop the marker on its way to a rewrite here.
      const res = await fetchPublic(`${origin}/?${PAGE_MARKER}=page`, { ...deps.fetchOptions, ports: [443], maxRedirects: 0, timeoutMs: 5_000 })
      if (!res.ok) throw new Error(`the site's page answered ${res.status}`)
      return readCapped(res, PAGE_MAX_BYTES)
    })()
    page = { origin, at, html }
    // A failed read is not kept: the next request tries again.
    html.catch(() => {
      if (page?.html === html) page = null
    })
    return html
  }

  const liveGrants = (): Promise<Grant[]> => {
    const at = now()
    if (routes && at - routes.at < ROUTES_TTL_MS) return routes.grants
    const grants = deps.store.query('grant', { orderBy: '~', limit: 500 }).then((docs) =>
      docs.map((d) => d.data as unknown as Grant).filter((g) => g && (g.status === 'active' || g.status === 'pending') && g.previews)
    )
    routes = { at, grants }
    grants.catch(() => {
      if (routes?.grants === grants) routes = null
    })
    return grants
  }

  const routeFor = async (path: string): Promise<Route | null> => {
    const matches = (await liveGrants()).flatMap((grant) => {
      const declaration = grant.previews?.[path]
      return declaration ? [{ namespace: grant.name, grant, declaration }] : []
    })
    if (matches.length > 1) {
      log.error(`preview: ${path} is declared by ${matches.map((m) => m.namespace).join(' and ')}, so neither is served`)
      return null
    }
    return matches[0] ?? null
  }

  type Described = { preview: ReturnType<typeof previewOf>; passing: boolean }
  const none: Described = { preview: null, passing: false }

  /** The preview's tags for this request (null for the plain page), and whether a plain page's reason may pass. */
  const describe = async (route: Route, path: string, query: unknown): Promise<Described> => {
    const { grant, declaration } = route
    const approved: ProcedureApproval | undefined = grant.procedures?.[approvalName(declaration.procedure)]
    if (!approved || approved.kind !== 'procedure' || !approved.invoke.some((r) => r.role === 'public')) return none
    const held = heldFor(approved.capabilities, grant.capabilities ?? {})
    const kinds = Object.keys(held)
    // As approved, and reads only: a preview's procedure holds outbound and nothing else.
    if (kinds.length !== approved.capabilities.length || kinds.some((k) => k !== 'outbound')) return none
    const version = sourceHash(approved.source)
    let ast
    try {
      ast = compiledProcedure(approved.source, kinds)
    } catch (e) {
      log.error(`preview: ${declaration.procedure} (${version}) does not compile`, e)
      return none
    }
    // What the feeds answered this run: one that didn't answer may next time.
    const reasons: string[] = []
    const feeds: FeedSource = async (input) => {
      const answer = await deps.feeds(input)
      if ('reason' in answer) reasons.push(answer.reason)
      return answer
    }
    const writes = () => {
      throw new Error('a preview reads and never writes')
    }
    const atoms = procedureAtoms(
      held,
      { appstore: writes, personForAccountToken: writes, person: writes, entitlements: writes, claims: writes as never, feeds },
      PREVIEW_CALLER
    )
    const out = await runProcedure(ast, { input: previewInput(path, query), caller: PREVIEW_CALLER }, atoms, {
      fuel: approved.fuel,
      timeoutMs: PREVIEW_TIMEOUT_MS,
    })
    if (out.error !== undefined) {
      log.info(`preview: ${path} ${declaration.procedure} (${version}) failed, fuel ${Math.round(out.fuelUsed)}`)
      return { preview: null, passing: true }
    }
    return { preview: previewOf(out.result), passing: reasons.some((r) => r === 'unreachable' || r === 'limited') }
  }

  /**
   * The one answer when there is no page to show (D35, #5065). Its callers are
   * crawlers and link unfurlers, unsigned: whether SITE_HOST is missing, a
   * rewrite sends / here, or the site's page can't be read goes to the log.
   */
  const cantShow = (res: Parameters<Handler>[1]): void => {
    noStore(res)
    res.set('Retry-After', '30')
    fail(res, 503, 'internal', "this page can't be shown right now")
  }

  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // A page, not an API: no CORS. The deploy check knows it by this answer.
      noStore(res)
      res.set('Allow', 'GET, HEAD')
      fail(res, 405, 'refused', 'GET only')
      return
    }
    // Our own page read, sent here by the site's rewrites: answering it with a
    // read would read again, forever.
    if ((req.query as Record<string, unknown> | undefined)?.[PAGE_MARKER] !== undefined) {
      log.error("preview: the site sends / to the preview function, so it has no page to read: / must serve the site's static index.html")
      cantShow(res)
      return
    }
    const origin = siteOriginFrom(deps.siteHost())
    if (!origin) {
      log.error(
        deps.siteHost()?.trim()
          ? 'preview: SITE_HOST is set but invalid: link previews need the plain host name of the site, like example.com'
          : 'preview: link previews need SITE_HOST, the host name of the site whose page they write into'
      )
      cantShow(res)
      return
    }
    let html: string
    try {
      html = await pageFor(origin)
    } catch (e) {
      log.error(`preview: the site's page could not be read (${e instanceof Error ? e.name : typeof e})`)
      cantShow(res)
      return
    }
    const send = (body: string, cache: string) => {
      res.set('Content-Type', 'text/html; charset=utf-8')
      res.set('Cache-Control', cache)
      res.status(200).send(body)
    }

    const path = (req.path || '/').replace(/\/+$/, '') || '/'
    let described = none
    try {
      if (overRateLimit(req)) described = { preview: null, passing: true }
      else {
        const route = await routeFor(path)
        if (route) described = await describe(route, path, req.query)
      }
    } catch (e) {
      log.error(`preview: ${path} could not be described (${e instanceof Error ? e.name : typeof e})`)
      described = { preview: null, passing: true }
    }
    const { preview, passing } = described
    const written = preview ? withPreview(html, preview, `${origin}${req.originalUrl || req.url || path}`) : null
    if (written) send(written, PREVIEW_CACHE)
    else send(html, passing ? BRIEF_CACHE : PLAIN_CACHE)
  }
}

// Set but unusable is said once, as the instance starts, in the log, where only the host's owner reads it.
if (process.env.SITE_HOST?.trim() && !siteOriginFrom(process.env.SITE_HOST)) {
  log.error(`preview: SITE_HOST is set but invalid (${JSON.stringify(process.env.SITE_HOST.slice(0, 80))}): it needs a plain host name`)
}

export const handlePreview: Handler = previewHandler({
  store: dataStore,
  siteHost: () => process.env.SITE_HOST,
  feeds: feedReader({ deadlineMs: PREVIEW_TIMEOUT_MS - 1_000 }),
})
