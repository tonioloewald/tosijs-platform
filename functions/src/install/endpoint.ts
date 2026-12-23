/**
# /install endpoint — putting a library onto a host

## methods
- `GET` lists what is installed (grants, versions, capabilities)
- `POST` installs or upgrades; body `{ manifest, approving? }`
- `DELETE ?name=<namespace>` revokes

Requires the `configurator` role — and specifically NOT `owner`. Owner's power
is the datastore (D3), not an in-system bypass; an owner who wants to install
grants themselves `configurator` through `role`, and that grant is visible in
the collection everyone can audit.

Every decision is in `apply.ts` and is pure. This file authenticates, reads what
the decision needs, and commits what it returns. The rule for anything added
here later: if it is a judgement, it belongs in `apply.ts` where it can be
tested without Firebase.

## Why the commit is one batch

The three records are not independent. The grant is what takes effect; the
manifest is the diff basis every FUTURE upgrade's additive-only check reads;
the epoch is how other instances find out. A partial commit is worse than a
failed one in each direction — a grant without a manifest means the next
upgrade has nothing to compare against and sails through, and a config change
without an epoch bump means warm instances enforce the old rules indefinitely
rather than for a few seconds.
*/

import { PAGE_HEADERS } from '../page-csp'
import type { Handler } from '../http'
import { log } from '../log'
import { randomBytes } from 'crypto'
import { unenforcedKeywords } from 'tosijs-schema'
import { denialLogEntry, denied, proposalState, reasonOf, type Proposal } from './proposal'
import { approveProposal, proposeManifest, type InstallResult, type ProposalStore } from './proposal-handler'
import { storeSweepable } from '../sweep'
import { proposalDetails, proposalPage } from './proposal-page'

import {
  optionsResponse,
  getUser,
  getUserRoles,
  AuthenticatedRequest,
} from '../utilities'
import { Response } from 'express'
import { ROLES } from '../collections/roles'
import {
  decideInstall,
  decideRevoke,
  type Grant,
  type InstallRecords,
} from './apply'
import {
  unenforcedCapabilities,
  supersededCapabilities,
  validateManifest,
  type Manifest,
  type CapabilityDeclaration,
} from './manifest'
import { sourceHash } from '../procedures/declaration'
import { reviewPack } from './review-pack'
import { ManifestConflict } from './manifest-identity'
import { commitInstall, updateProposalIf } from './install-store'
import { createDocument, newDocId } from '../collections/store'
import { dataStore } from '../datastore'
import { fail, noStore } from '../errors'
import { refusedAct } from '../requirements'

const MANIFESTS = 'manifest'
const GRANTS = 'grant'

/**
 * One grant as GET /install lists it, procedures included (D30). Tolerant of a
 * record written some other way: one malformed entry must not fail the whole
 * listing (#4913).
 */
export function installedEntry(g: Grant) {
  return {
    name: g.name,
    version: g.activeVersion,
    status: g.status,
    capabilities: g.capabilities ?? [],
    procedures: Object.fromEntries(
      Object.entries(g.procedures ?? {}).map(([key, p]) => [
        key.replace(/^procedure /, ''),
        {
          capabilities: Array.isArray(p?.capabilities) ? p.capabilities : [],
          invoke: Array.isArray(p?.invoke) ? p.invoke.map((r) => String(r?.role ?? '?')) : [],
          fuel: p?.fuel,
          sourceHash: typeof p?.source === 'string' ? sourceHash(p.source) : null,
        },
      ])
    ),
  }
}

const validateOptions = {
  unenforced: (schema: unknown) =>
    unenforcedKeywords(schema as never) as string[],
  knownRoles: Object.values(ROLES),
}

const readGrant = async (name: string): Promise<Grant | null> => {
  const doc = await dataStore.get(`${GRANTS}/${name}`)
  return doc.exists ? (doc.data as unknown as Grant) : null
}

const readManifest = async (
  name: string,
  version: string | null
): Promise<Manifest | null> => {
  if (!version) return null
  const doc = await dataStore.get(`${MANIFESTS}/${name}@${version}`)
  return doc.exists ? (doc.data as unknown as Manifest) : null
}

/** The records, the manifest check and the epoch bump, in one transaction (install-store.ts). */
const commit = (records: InstallRecords): Promise<void> =>
  commitInstall(dataStore, records, new Date().toJSON())

/** Only present when there is something to say, so existing responses are unchanged. */
const superseded = (m: Manifest) => {
  const list = supersededCapabilities(m)
  return list.length ? { superseded: list } : {}
}

export type { InstallResult }

/**
 * Install (or upgrade) a manifest as `principal`: the ONE code path, used by
 * `POST /install` and by an approved proposal (board #2490). `dryRun` decides
 * everything and commits nothing, so the approval page can show exactly what
 * would happen before anyone clicks.
 *
 * Throws ManifestConflict (a published version re-posted with other content).
 */
export async function runInstall(input: {
  manifest: unknown
  approving?: Record<string, CapabilityDeclaration>
  principal: { uid: string; roles: readonly string[] }
  dryRun?: boolean
  /** Why, kept in the ledger entry (#4921). */
  reason?: string
}): Promise<InstallResult> {
  const { manifest, approving, principal, dryRun, reason } = input
  // Read the grant BEFORE trusting the manifest's own name for anything
  // else — `decideInstall` refuses a grant/manifest namespace mismatch.
  const name = (manifest as Manifest | null)?.name
  if (typeof name !== 'string') {
    return {
      httpStatus: 400,
      error: 'refused',
      message: 'manifest has no name',
      extra: { problems: ['manifest has no name'] },
    }
  }
  const existing = await readGrant(name)
  const previousManifest = await readManifest(name, existing?.activeVersion ?? null)

  // D12: a procedure is installed only when its own tests pass. They run here,
  // before anything is decided, and only on a manifest that is otherwise valid
  // (the gate needs its capabilities to make sense).
  const m = manifest as Manifest
  if (m.procedures && validateManifest(manifest, validateOptions).length === 0) {
    // On first use: the gate loads tjs-lang's VM (0.7.0 review M4).
    const { procedureGate } = await import('../procedures/install')
    const failing = await procedureGate(m)
    if (failing.length) {
      return {
        httpStatus: 400,
        error: 'refused',
        message: "the manifest's procedures failed their own tests",
        extra: { problems: failing },
      }
    }
  }

  const decision = decideInstall({
    manifest,
    existing,
    previousManifest,
    principal,
    nowIso: new Date().toJSON(),
    logId: newDocId(),
    validate: validateOptions,
    approving,
    reason,
  })

  if (decision.status === 'refused') {
    return {
      httpStatus: 400,
      error: 'refused',
      message: 'the manifest was refused',
      extra: { problems: decision.problems },
    }
  }

  const from = existing && existing.status !== 'revoked' ? existing.activeVersion : null

  if (decision.status === 'needs-approval') {
    if (!dryRun) {
      await commit(decision.records)
      log.info(
        `install: ${name} parked pending approval of ${decision.added.length} capability or procedure change(s)`
      )
    }
    // 202: recorded, deliberately not applied. The grant still names the
    // OLD version with the OLD capabilities.
    return {
      httpStatus: 202,
      body: {
        status: 'needs-approval',
        name,
        added: decision.added,
        // Says plainly which of these this host cannot yet enforce. An
        // approval prompt that overstates what it is asking about is how
        // people learn to stop reading them.
        unenforced: unenforcedCapabilities(manifest as Manifest),
        ...superseded(manifest as Manifest),
        ...(dryRun ? { from } : {}),
        note:
          'nothing changed. re-POST with `approving` set to exactly these ' +
          'capabilities and procedures ("procedure <name>": stored code) to apply the upgrade.',
      },
    }
  }

  if (!dryRun) {
    await commit(decision.records)
    log.info(
      `install: ${decision.status} ${name}@${(manifest as Manifest).version} by ${principal.uid}`
    )
  }
  return {
    httpStatus: 200,
    body: {
      status: decision.status,
      name,
      version: (manifest as Manifest).version,
      unenforced: unenforcedCapabilities(manifest as Manifest),
      ...superseded(manifest as Manifest),
      ...(dryRun ? { from } : {}),
    },
  }
}

const PROPOSALS = 'system:install-proposal'

const VALID_ID = /^[A-Za-z0-9-]{8,64}$/

const logFailure = (what: string, e: unknown) => log.error(`install: ${what} failed`, e)

/** Install proposals in Firestore (the flow that uses this is proposal-handler.ts). */
const proposalStore = (): ProposalStore => ({
  ...storeSweepable(dataStore, PROPOSALS),
  async create(proposal) {
    // create, never set: a proposal id can never be overwritten.
    const id = newDocId()
    await createDocument(dataStore, `${PROPOSALS}/${id}`, proposal as unknown as Record<string, unknown>)
    return id
  },
  async read(id) {
    if (!VALID_ID.test(id)) return null
    const doc = await dataStore.get(`${PROPOSALS}/${id}`)
    return doc.exists ? (doc.data as unknown as Proposal) : null
  },
  async updateIf(id, allow, change) {
    if (!VALID_ID.test(id)) return false
    return updateProposalIf(dataStore, `${PROPOSALS}/${id}`, allow, change)
  },
})

const readProposal = (id: string): Promise<Proposal | null> => proposalStore().read(id)

/**
 * Propose / view / poll / preview / approve an install (see proposal.ts).
 * Returns true when it answered the request.
 */
async function handleProposal(
  req: AuthenticatedRequest,
  response: Response,
  userRoles: Awaited<ReturnType<typeof getUserRoles>>
): Promise<boolean> {
  const action = String(req.query.action ?? '')
  const requestId = String(req.query.request ?? req.body?.requestId ?? '')

  // The page: every GET that names a request and no action.
  if (req.method === 'GET' && req.query.request && !action) {
    const proposal = await readProposal(requestId)
    response.set(PAGE_HEADERS)
    response
      .status(proposal ? 200 : 404)
      .type('html')
      .send(proposalPage(proposal, proposalState(proposal, Date.now()), requestId))
    return true
  }

  // The review pack (#4921): the manifest and the platform's rules as Markdown,
  // for another reviewer. Only while the proposal is pending, and only for a
  // configurator: the link alone shows nothing of what it would install.
  if (req.method === 'GET' && action === 'review') {
    if (!userRoles.roles.includes(ROLES.configurator)) {
      fail(response, 403, 'forbidden', "this sign-in can't read install requests on this host")
      return true
    }
    const proposal = await readProposal(requestId)
    if (!proposal || proposalState(proposal, Date.now()) !== 'pending') {
      fail(response, 404, 'not-found', 'no pending install request with that id')
      return true
    }
    noStore(response)
    response.set('X-Content-Type-Options', 'nosniff')
    response.status(200).type('text/markdown; charset=utf-8').send(reviewPack(proposal.manifest, { expiresAt: proposal.expiresAt }))
    return true
  }

  // What the CLI polls. Says only what the proposer already knows, plus the outcome.
  if (req.method === 'GET' && action === 'status') {
    const proposal = await readProposal(requestId)
    const state = proposalState(proposal, Date.now())
    response.status(proposal ? 200 : 404).json({ status: state, ...(proposal?.result ? { result: proposal.result } : {}) })
    return true
  }

  if (req.method !== 'POST' || !['propose', 'preview', 'approve', 'details'].includes(action)) return false

  if (action === 'propose') {
    // No credentials: a proposal is inert until a configurator approves it.
    const outcome = await proposeManifest({ store: proposalStore(), onError: logFailure }, req.body?.manifest, Date.now(), randomBytes(8))
    if (outcome.status !== 'ok') {
      fail(
        response,
        outcome.reason === 'too-large' ? 413 : 400,
        outcome.reason === 'too-large' ? 'too-large' : 'bad-request',
        outcome.reason === 'too-large' ? 'the manifest is too large to propose' : 'expected { manifest } in the body'
      )
      return true
    }
    const host = req.headers['x-forwarded-host'] ?? req.headers.host
    response.json({
      requestId: outcome.id,
      code: outcome.proposal.code,
      url: `https://${host}/install?request=${outcome.id}`,
      expiresAt: outcome.proposal.expiresAt,
    })
    return true
  }

  const proposal = await readProposal(requestId)
  const state = proposalState(proposal, Date.now())
  // Why the decision was made, in the decider's words (#4921).
  const reason = reasonOf(req.body?.reason)
  if (reason instanceof Error) {
    fail(response, 400, 'bad-request', reason.message)
    return true
  }

  // Denying needs no sign-in: it can only ever stop an install.
  if (action === 'approve' && req.body?.approve === false) {
    if (proposal && state === 'pending') {
      // Conditional on it STILL being pending: an approval that took it in the
      // meantime must not be overwritten as denied while its install runs.
      const nowIso = new Date().toJSON()
      const took = await proposalStore().updateIf(
        requestId,
        (current) => proposalState(current, Date.now()) === 'pending',
        denied(nowIso)
      )
      // The ledger keeps a CONFIGURATOR's denial too, with the reason: why a
      // version was refused matters as much as what was installed. Anyone may
      // deny, and anyone may propose, so an anonymous denial stops the install
      // but writes nothing: otherwise propose-then-deny would let a stranger
      // fill a permanent ledger with text of their choosing.
      if (took && userRoles.roles.includes(ROLES.configurator)) {
        const who = await getUser(req).catch(() => null)
        if (who) {
          await createDocument(dataStore, `install-log/${newDocId()}`, denialLogEntry(proposal.manifest, who.uid, reason, nowIso)).catch(
            (e) => logFailure('recording a denial', e)
          )
        }
      }
    }
    response.json({ status: 'denied' })
    return true
  }

  if (!userRoles.roles.includes(ROLES.configurator)) {
    fail(response, 403, 'forbidden', "this sign-in can't install on this host")
    return true
  }
  const user = await getUser(req)
  if (!user) {
    fail(response, 401, 'unauthenticated', 'authentication required')
    return true
  }
  if (!proposal || state !== 'pending') {
    fail(response, 404, 'not-found', 'no pending install request with that id')
    return true
  }
  const principal = { uid: user.uid, roles: userRoles.roles as readonly string[] }

  const answer = (r: InstallResult) => {
    if (r.error) fail(response, r.httpStatus, r.error as never, r.message ?? '', r.extra ?? {})
    else response.status(200).json(r.body)
  }

  if (action === 'details') {
    // What it would install, for the configurator who signed in (the page
    // shows only its name until then).
    noStore(response)
    response.status(200).json({ html: proposalDetails(proposal) })
    return true
  }

  if (action === 'preview') {
    // Decide everything, commit nothing.
    answer(await runInstall({ manifest: proposal.manifest, principal, dryRun: true }))
    return true
  }
  // Before it is taken: a refusal here leaves the proposal to approve again (D34, #5037).
  if (refusedAct(response, 'approve-install', userRoles)) return true
  // approve: the flow (single use, ask, approve, record) is proposal-handler.ts.
  answer(
    await approveProposal(
      {
        store: proposalStore(),
        install: (input) => runInstall(input as Parameters<typeof runInstall>[0]),
        conflictMessage: (e) => (e instanceof ManifestConflict ? e.message : null),
        onError: logFailure,
      },
      { id: requestId, principal, nowMs: Date.now(), reason }
    )
  )
  return true
}

export const handleInstall: Handler = async (request, response: Response) => {
  // A platform API response is about the caller who asked — never shared
  // by a CDN (#27). Set FIRST, so it also covers an uncaught throw and the
  // rate-limit / method refusals inside optionsResponse. A handler that is
  // genuinely public may override it.
  noStore(response)
  const req = request as AuthenticatedRequest
  if (optionsResponse(req, response, ['OPTIONS', 'GET', 'POST', 'DELETE'])) {
    return
  }

  const userRoles = await getUserRoles(req)

  // Install proposals (board #2490): propose without credentials, approve in
  // the browser. Handled before the configurator-only paths below.
  if (await handleProposal(req, response, userRoles)) return

  // `GET ?name=<namespace>` — "is this library installed, and at which
  // version?" (#19).
  //
  // Answerable by ANY authenticated principal, tokens included, because the
  // alternative leaves an agent with no way to ask. `configurator` can never
  // be carried by a token (rightly), so the full listing is closed to one —
  // and a collection that is missing and a collection outside the token's
  // caveats both answer an opaque 404, so the agent cannot tell "not
  // installed" from "not mine". That is a diagnosis it has to be able to
  // make: the alternative is a schema rejection three requests later.
  //
  // It discloses only what a caller could already infer by writing to the
  // collection: name, version, status. Nothing about capabilities, nothing
  // about other libraries.
  if (req.method === 'GET' && req.query.name) {
    if (!userRoles.roles.length) {
      fail(response, 401, 'unauthenticated', 'authentication required')
      return
    }
    const name = String(req.query.name)
    const grant = await readGrant(name)
    if (!grant || grant.status === 'revoked') {
      fail(response, 404, 'not-found', `nothing installed as "${name}"`)
      return
    }
    response.json({
      name: grant.name,
      version: grant.activeVersion,
      status: grant.status,
    })
    return
  }

  if (!userRoles.roles.includes(ROLES.configurator)) {
    // Checked here so the HTTP status is honest, and again inside
    // `decideInstall` so the invariant holds for every caller of the decision,
    // including tests and any future non-HTTP path.
    fail(response, 403, 'forbidden', "this sign-in can't install on this host")
    return
  }
  // The uid comes from the TOKEN, never from the role document, which names
  // everyone it grants: reading its first holder attributed an install to
  // whoever happened to be first.
  // The ledger's entire value is saying who did it.
  const user = await getUser(req)
  if (!user) {
    fail(response, 401, 'unauthenticated', 'authentication required')
    return
  }
  const uid = user.uid
  const principal = { uid, roles: userRoles.roles as readonly string[] }
  if (req.method !== 'GET' && refusedAct(response, 'approve-install', userRoles)) return

  try {
    switch (req.method) {
      case 'GET': {
        const grants = await dataStore.query(GRANTS, { orderBy: '~' })
        response.json({ installed: grants.map((d) => installedEntry(d.data as unknown as Grant)) })
        return
      }

      case 'POST': {
        const manifest = req.body?.manifest as unknown
        const approving = req.body?.approving as
          | Record<string, CapabilityDeclaration>
          | undefined
        if (!manifest) {
          fail(response, 400, 'bad-request', 'expected { manifest } in the body')
          return
        }
        const reason = reasonOf(req.body?.reason)
        if (reason instanceof Error) {
          fail(response, 400, 'bad-request', reason.message)
          return
        }
        const result = await runInstall({ manifest, approving, principal, reason })
        if (result.error) {
          fail(response, result.httpStatus, result.error as never, result.message ?? '', result.extra ?? {})
          return
        }
        response.status(result.httpStatus).json(result.body)
        return
      }

      case 'DELETE': {
        const name = String(req.query.name ?? '')
        if (!name) {
          fail(response, 400, 'bad-request', 'expected ?name=<namespace>')
          return
        }
        const existing = await readGrant(name)
        if (!existing) {
          fail(response, 404, 'not-found', `nothing installed as "${name}"`)
          return
        }

        const decision = decideRevoke(
          existing,
          principal,
          new Date().toJSON(),
          newDocId()
        )
        if (decision.status === 'refused') {
          fail(response, 403, 'refused', 'the revoke was refused', {
            problems: decision.problems,
          })
          return
        }

        await commit(decision.records)
        log.info(`install: revoked ${name} by ${uid}`)
        // Says what it did NOT do, because "uninstall" reads as "delete my
        // data" and this deliberately is not that.
        response.json({
          status: 'revoked',
          name,
          note: `collections are no longer reachable; no documents were deleted`,
        })
        return
      }

      default:
        fail(response, 400, 'bad-request', 'bad request type')
    }
  } catch (e) {
    if (e instanceof ManifestConflict) {
      log.warn(`install: ${e.message}`)
      fail(response, 409, 'conflict', e.message)
      return
    }
    log.error(`install: ${req.method} failed`, e)
    fail(response, 500, 'internal', 'install failed')
  }
}
