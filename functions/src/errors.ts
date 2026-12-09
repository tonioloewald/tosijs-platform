/**
 * One error shape (#20).
 *
 * Errors came back in two shapes from the same route — bare text for some
 * refusals, JSON for others, and the JSON used `error` for PROSE. So a client
 * had to try `JSON.parse` on every failure, fall back to the text, and then
 * match on wording to tell an idempotent no-op ("already exists") from a stop
 * ("forbidden"). The first consumer did exactly that, with a regex, which
 * would have broken the day somebody improved a sentence.
 *
 *     { "error": "<stable code>", "message": "<prose>", "details"?: [...] }
 *
 * `error` is the code a client switches on and is part of the contract. The
 * prose is for humans and may be reworded freely — that separation is the
 * whole point, and it only works if nothing ever switches on `message`.
 *
 * ## Opaque denials stay opaque
 *
 * `not-found` is returned both for a document that is missing and for one the
 * caller may not see. That is deliberate: a distinct code for "exists but
 * forbidden" would re-create, in the body, exactly the enumeration the 404
 * exists to prevent.
 *
 * ## Answers never expose the rules (D35, #5061)
 *
 * The owner, 2026-12-09: "the key principle is not to expose our security
 * rules to someone who is violating them", and "an untrusted caller should
 * get as little information about a failed request as possible". So:
 *
 * - an unsigned caller's legitimate request gets its legitimate answer (a
 *   public query that finds nothing says so), but a failed one gets the
 *   endpoint's one answer whatever went wrong: malformed or hostile input,
 *   refused, or crashed look the same, a generic error or not-found;
 * - a signed-in caller gets the stable code and what it can act on: an
 *   expired code, a limit it can meet, a field to fix in its own data. A
 *   failure of the platform's own is a bare 500, and a refusal a privilege
 *   causes looks like any other;
 * - no answer names a role, says which rule refused, names the host's
 *   configuration, or passes on an internal error, unless the caller is
 *   trusted: it holds a role AND signed in at D34's `two-factor` or
 *   `passkey` (owner, 2026-12-10). That decides only what an error says,
 *   never what a role may do, and nobody is trusted until the platform can
 *   see sign-in levels (#5030);
 * - no answer, even to a trusted caller, says who holds a role or whether
 *   an address has an account;
 * - a collection may relax the first point explicitly, for its own
 *   validation problems (not built yet).
 *
 * Which rule, role or failure it was goes to the server's log. D35's status
 * says how much of this is built. Not yet: `/doc`, `/docs`, `/blob` and `/esm`
 * still answer a privileged caller 403 where others get 404 (`denyOpaquely`,
 * `rejectionStatus` below); #5069 puts them behind the one trusted check. An
 * unsigned caller's failures still differ (#5064, #5065).
 * `answer-doors.test.ts` reads every answer site and lists each one still
 * open with the card that closes it (#5070).
 */

import type { Response } from 'express'

/**
 * The closed set. Adding one is a contract change and should be deliberate;
 * reusing a near-miss is worse, because a client's `switch` then silently
 * takes the wrong branch.
 */
export const ERROR_CODES = [
  'bad-request',
  'unauthenticated',
  'forbidden',
  'not-found',
  'exists',
  'missing',
  'schema',
  'validate',
  'unique',
  'unattributed',
  'immutable',
  'refused',
  'conflict',
  'not-sequenced',
  'rate-limited',
  'too-large',
  'unsupported-type',
  'internal',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

export interface ErrorBody {
  error: ErrorCode
  message: string
  [extra: string]: unknown
}

/**
 * Mark a response uncacheable by any shared cache (#27).
 *
 * Behind Firebase Hosting, a function response WITHOUT `Cache-Control` gets
 * `max-age=600` added, and the CDN keys on the URL alone — not on
 * `Authorization`. So one caller's error was served to every other caller of
 * that URL for ten minutes, whatever their credentials, and no request header
 * could opt out. The worst case is a cached 401: a client that treats 401 as
 * "your token was refused" drops a valid token because someone else's was bad.
 *
 * An API answer is about the caller who asked. Nothing here is shareable.
 */
export function noStore(res: Response): void {
  res.set('Cache-Control', 'no-store')
}

/** Send one. Returns nothing — the response is finished. */
export function fail(
  res: Response,
  status: number,
  error: ErrorCode,
  message: string,
  extra: Record<string, unknown> = {}
): void {
  // Every error sent through here, on any endpoint — including the SSR ones
  // that DO want CDN caching for their successes. An error is never someone
  // else's answer. (Some SSR error paths still write raw responses and bypass
  // this — tracked on the virta board as #1175.)
  noStore(res)
  res.status(status).json({ error, message, ...extra })
}

/**
 * The opaque denial, in the shared shape.
 *
 * Carries no detail on purpose: every branch that reaches it must be
 * indistinguishable from every other, or the body becomes the oracle the
 * status code refuses to be.
 */
export function notFound(res: Response, status = 404): void {
  noStore(res)
  res.status(status).json({ error: 'not-found', message: 'not found' })
}

/**
 * The HTTP status for a write-pipeline refusal — ONE map for /doc and /docs.
 *
 * They had drifted: a `unique` or `validate` refusal was 400 from /doc and
 * 403 from a /docs batch (0.2.0 review). These are post-authorization
 * refusals, so none is the opaque 404:
 *   - the request is malformed or breaks a rule about its content → 400;
 *   - it contradicts what is stored or who is asking → 403;
 *   - it conflicts with an immutable stored document → 409;
 *   - the document would be over the 1 MiB limit → 413.
 * Exhaustive over the pipeline's reasons, so a new one will not compile here
 * until it has a status.
 */
export type RejectionReason =
  | 'schema'
  | 'validate'
  | 'unique'
  | 'exists'
  | 'missing'
  | 'unattributed'
  | 'immutable'
  | 'forbidden'
  | 'too-large'

export function rejectionStatus(reason: RejectionReason): number {
  switch (reason) {
    // A restricted write grant refused (#4449): opaque, like the access gate
    // (callers with a privileged role get 403 from `denyOpaquely`).
    case 'forbidden':
      return 404
    case 'schema':
    case 'validate':
    case 'unique':
      return 400
    case 'exists':
    case 'missing':
    case 'unattributed':
      return 403
    case 'immutable':
      return 409
    // Over Firestore's 1 MiB document limit, enforced on every store (#5052).
    case 'too-large':
      return 413
  }
}
