/**
 * What each capability kind can and cannot do, in the platform's words (#4921).
 *
 * The approval page and the review pack show this beside a proposer's own
 * `description`, so an approver reads a claim and the truth side by side. It is
 * written from the code that enforces each kind; when that code changes, this
 * changes with it.
 */
import { isOutboundRead } from './outbound-capability'
import { SUPERSEDED_CAPABILITY_KINDS } from './manifest'

const list = (v: unknown): string => (Array.isArray(v) && v.length ? v.map(String).join(', ') : 'none')

/** The platform's statement of what this declaration grants, as plain text. */
export function platformStatement(cap: Record<string, unknown>): string {
  const kind = String(cap.kind ?? '')
  if (kind === 'outbound') {
    if (!isOutboundRead(cap)) return 'Declared ahead of time. This host does not enforce it, so it grants nothing.'
    const refuse = (cap.refuse ?? {}) as Record<string, unknown>
    return (
      `Fetches one public URL per request for whoever its access rules admit, through GET /outbound. ` +
      `Only http or https on ports 80 and 443, only public addresses, at most 5 redirects, and every redirect ` +
      `is checked again against the host pin, the access rules, the refuse list and the per-host limit. ` +
      `It answers only a body that is one of: ${list(cap.accept)} (sniffed, not taken from the Content-Type), ` +
      `up to ${String(cap.maxBytes)} bytes, as inert text with no CORS header, and keeps no copy. ` +
      `Each target host is asked at most ${String(cap.perHostPerMinute)} times a minute. ` +
      (cap.host ? `Pinned to ${String(cap.host)}. ` : 'Any public host. ') +
      `Never fetched: hosts ${list(refuse.hosts)}; query names containing ${list(refuse.queryNames)}; path segments ${list(refuse.pathSegments)}. ` +
      `A procedure that holds it can read a feed through it (feedItem) with these same checks, for the procedure's caller, ` +
      `and gets back only the show's and one item's title and image.`
    )
  }
  if (kind === 'appstore') {
    return (
      `Lets a procedure that declares it verify what the App Store signed (a notification or a transaction) for ` +
      `the app ${String(cap.bundleId)}${cap.appAppleId ? ` (Apple ID ${String(cap.appAppleId)})` : ''}, ` +
      `in ${list(cap.environments)}, against Apple Root CA G3, with Apple's own library. It returns the ` +
      `facts Apple signed and a handle. It writes nothing, and contacts only Apple's certificate-revocation ` +
      `service. Nobody calls it directly.`
    )
  }
  if (kind === 'entitlement') {
    return (
      `Lets a procedure that declares it write entitlement rows (${list(cap.names)}) to ${String(cap.collection)}, ` +
      `only from a payload an appstore capability verified in the same run: the account, product, expiry and ` +
      `environment come from what Apple signed, and the procedure chooses only which entitlement and whether ` +
      `to grant or revoke. It can also give a purchase made before sign-in to the signed-in caller, first claim ` +
      `winning. No role may write that collection directly. An account's rows are deleted with the account.`
    )
  }
  if (kind in SUPERSEDED_CAPABILITY_KINDS) return `Grants nothing. ${SUPERSEDED_CAPABILITY_KINDS[kind]}.`
  return 'Recognised but not enforced by this host: it grants nothing.'
}

/** What a link preview is, in the platform's words (D32). */
export const PREVIEW_STATEMENT =
  'When the site\'s Hosting sends this route to the preview function, it answers the site\'s own index.html with ' +
  'Open Graph tags for link previews (title, description, an https image, the page\'s own URL). The procedure runs as ' +
  'nobody in particular, with the route and the query as text; the host writes and escapes every tag, so what it ' +
  'returns is never markup. Anything short of a preview is the plain page.'

/** What a procedure can do, in the platform's words. */
export const PROCEDURE_STATEMENT =
  'Stored ajs (D30). It runs on tjs-lang\'s VM with only the capabilities listed for it: no clock, no random ' +
  'source, no network but a feed read through an outbound capability it holds, no model, and none of tjs-lang\'s ' +
  'atoms that keep state outside the run. Each run is ' +
  'fuel-metered and has a deadline. The host installs it only if its own tests pass (D12). The caller is ' +
  'passed in as data ({ uid, person, roles }) and adds nothing to what it can do; who may call it is its invoke list.'
