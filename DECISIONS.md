<!--{"pin": "bottom", "order": 2, "description": "Numbered, dated architectural decisions: why the platform is shaped the way it is."}-->

# Decisions

Numbered, dated, self-contained architectural decisions. **ROADMAP.md is a plan and will be
rewritten; this file is a ledger and is append-only.** When a decision is superseded, the entry
stays and gains a `Superseded by` line — the reasoning is worth more than the conclusion, and a
retracted decision that vanishes teaches nobody.

Each entry names **where it lands**, because several of these constrain repos that do not exist yet
(`tosijs-blog`, `tosijs-assets`) or belong to another leg (`tosijs-ui`, `tjs-lang`). At extraction
time, carry the entry with the code.

| # | decision | lands in |
|---|---|---|
| [D1](#d1) | Three legs; this repo is the service layer | all |
| [D2](#d2) | ajs rules stay pure predicates; transforms → ajs once the host exists | this repo |
| [D3](#d3) | The real root of trust is datastore access | this repo |
| [D4](#d4) | `owner`/`super` add authority over rules, not power | this repo |
| [D5](#d5) | Access is a lattice: boolean visibility × schema projection | this repo |
| [D6](#d6) | Field-level access is a schema, not a field map | this repo |
| [D7](#d7) | Filter before limit | this repo |
| [D8](#d8) | Route contributions replace prefetch/sitemap endpoints | this repo + tosijs-ui + components |
| [D9](#d9) | Libraries as a service vend docs/examples/LLMs.txt | this repo + tosijs-ui |
| [D10](#d10) | SSR is public | this repo + every route contributor |
| [D11](#d11) | One definition of "published" | tosijs-blog |
| [D12](#d12) | Endpoints self-gate on their own tests | this repo |
| [D13](#d13) | Build on demand; validate the design against what is unbuilt | all |
| [D14](#d14) | Collections are data; no compiled authority, not even for owner | this repo |
| [D15](#d15) | Namespaces use `:`; a manifest may declare only its own | this repo |
| [D16](#d16) | Bootstrap by proving datastore access, not by a first-run secret | this repo |
| [D17](#d17) | Install v1 is declarative; `functions` is refused, not ignored | this repo |
| [D18](#d18) | Consumer order: virta, then the tjs-lang platform, then loewald.com | all |
| [D19](#d19) | loewald.com moves ahead of the tjs-lang backend (amends D18) | all |
| [D20](#d20) | An admin suite: data, rules, roles, assets; prompts are documents; RSS | this repo + tosijs-ui + tosijs-blog |
| [D21](#d21) | Files live in storage areas: collections with blob limits | this repo |
| [D22](#d22) | Setup: as few human steps as security allows; IAM only from code | this repo |
| [D23](#d23) | Render on store: SSR pages, nav, blog index, sitemap and RSS are rendered when content is written, served as stored files | this repo (renderers → stored ajs later) |
| [D24](#d24) | A post always names its author: the server fills an empty one from the writer, or refuses the write | this repo + tosijs-blog |
| [D25](#d25) | Server HTML of content is written fresh from an allowlist, never a parser's serialization | this repo (renderers → stored ajs later) |
| [D26](#d26) | Game rooms: one room interface, two backends (our own host, and Firebase as an option whose scale is unproven); relay-only first | this repo + the room client + Manta |
| [D27](#d27) | Rooms v1: our host only, on the preview box, with host-issued guest tokens; Firebase deferred (amends D26) | this repo + tosijs-rooms |
| [D28](#d28) | The blog and asset manager are installable extensions of the core, built and published from this repo (amends D1) | this repo |
| [D29](#d29) | Search for agents: `/.well-known/search` is a core feature, returning exactly what an anonymous listing returns | this repo (mechanism) + each extension (its searchable collections) |
| [D30](#d30) | A stored procedure runs with the capabilities its manifest declares and a configurator approved; the caller is an input, not a source of authority (amends UNIVERSAL-ENDPOINT §2.1 for procedures) | this repo |
| [D31](#d31) | Avoid shared hosts: a production host has a project of its own, or is its project's only backend; a shared host (low-risk or development only) runs as its own service account | this repo |
| [D32](#d32) | Link previews: a manifest names a page route and the stored procedure that describes it, and the platform writes the tags | this repo |
| [D33](#d33) | A signed-in device signs in another by QR code (pairing), and a person can end every session | this repo |
| [D34](#d34) | A person is not a sign-in: sign-ins are a person's ways in, and what a person has (authority on the host, each app's records) are separate holdings, removed separately | this repo |
| [D35](#d35) | A failed request tells an unsigned caller as little as possible: one answer whatever went wrong. Only a trusted caller (a role holder signed in with 2FA or better) is told roles, rules, configuration or internal errors | this repo |

---

## D1
**Three legs; this repo is the service layer.** *(2026-09-10, with tjs-lang)*

tosijs-ui owns build/docs/SEO. tjs-lang owns the transpiler, language and VM. **This repo owns the
service layer**, and its core value is *RBAC · the universal endpoint · the data layer · stored
functions with versioning and tests*. The blog and asset manager become separate front-end libraries
on tosijs-ui — separate projects, not subdirectories.

**Consequence:** `src/blog.ts`, `src/asset-manager.ts` and the editors are not this repo's product.
Work on them is migration preparation, not investment.
**Lands in:** all three repos. → ROADMAP "Three legs".
**Amended by [D28](#d28)** (the blog and asset manager stay in this repo as installable
extensions, and are its product).

## D2
**ajs rules stay pure boolean predicates; transform/field-strain/provenance/unique stay compiled
TCB.** *(2026-09-05, Phase 0)*

The alternative — rules returning transformed `newData` — is exactly the shape
[tjs-lang#52](https://github.com/tonioloewald/tjs-lang/issues/52) corrupts silently: a `beforeWrite`
returning `{...data, revisions}` persists `{revisions}` alone. Data loss with a plausible payload.

**Correction (2026-09-06):** the original claim that predicates are "entirely unaffected" by #52 was
**false and fails open** — [tjs-lang#54](https://github.com/tonioloewald/tjs-lang/issues/54).

**SUPERSEDED (2026-09-12): transforms move to ajs. Blocked on the ajs host, not on a decision.**

#52 and #54 were fixed in 0.13.12 (verified; the tripwires fired and became regression cases), so
the *only* argument for compiled transforms — that ajs silently corrupted them — is gone. Recorded
first as "open for revisit", which was wrong: on inspection nothing argues for keeping them compiled
as a permanent choice, and two things argue against it.

- **§6.1 requires it.** "Policy is not a sidecar" is unsatisfiable while transforms ship with a
  deploy: a client cannot pin a policy version that lives in compiled code. Deploy atomicity depends
  on the transform being part of the versioned endpoint artifact.
- **Blast radius was the counter, and D12 answers it.** A procedure that cannot install unless its
  own tests pass is a stronger gate than `tsc` plus review.

So this is a **settled direction awaiting a prerequisite**, not an open question. The prerequisite is
the ajs host; until it exists, transforms stay compiled because there is nowhere else to put them.

Residual: [#56](https://github.com/tonioloewald/tjs-lang/issues/56) (bare context bindings still
return their own name) — neutralised at our boundary by interpreting rule results as
`result === true`, never `!!result`.

When the port happens: the rule half must also honour
[D13](#d13)(c) — meta-authority operations are unreachable from a procedure (now written into
`UNIVERSAL-ENDPOINT.md` §4.3).
**Lands in:** this repo. → `tjs-lang.baseline.test.ts` §5–§6.

## D3
**The real root of trust is datastore access, not a role we design.** *(2026-09-06)*

Certain IAM roles read and write Firestore with no reference to our endpoints. That is the true root,
it exists by construction, and inventing an out-of-band authority (an earlier draft proposed Firebase
custom claims — **retracted**) would create a second root beneath an existing one.

Two consequences: the break-glass path already exists (and is how the first `owner` is seeded), and
our invariants defend against escalation **through the API only** — never against project-level
access. State that scope plainly.
**Lands in:** this repo. → ROADMAP "Meta-authority".

## D4
**`owner` is the in-system reflection of the Firestore account holder; `super` and `owner` add
authority over the rules, not power over the site.** *(2026-09-06)*

`developer` is already effectively total access (module write ⇒ arbitrary JS via `/esm`), so there is
nothing functional to grant above it. `super` = developer + may write `role`/`config`. `owner` =
super + exclusively adds/removes `super` and transfers `owner`. Neither may assign or remove
`owner`/`super` — that is owner-only.

Circularity is broken by **monotonicity: no write may increase the writer's own authority.**

**Insufficient as stated — see [D13](#d13)(c).** That formulation holds for direct writes and fails
for deferred ones: a procedure installed by a `super` and invoked by an `owner` runs with owner
authority, so it can mint a `super` without its installer ever having raised their own authority.
The correct statement is that monotonicity must hold over the **composition**, and the intended fix
is that meta-authority operations are unreachable from a procedure.

**FIXED AND DEPLOYED 2026-09-12.** `role.ts` is owner-only; the escalation chain is severed at step
one. The privilege-lifecycle tripwires flipped on contact and now assert the denial. Monotonicity
itself — a `super` not being able to mint a peer — still needs D12's `isWriteAllowed`, and D13(c)
records that it must hold over *deferred* execution too.

**Demonstrated 2026-09-11**, no longer inferred: `privilege-lifecycle.integration.test.ts` §12–13
drive it end-to-end — an admin writes the role collection, self-grants `developer`, and the new role
is live on the very next request. Those tests assert the CURRENT (wrong) behaviour deliberately, so
the suite flips the day `role.ts` moves to owner-only.

**Also found by the same file:** removing a uid from `userIds` is **not revocation**. `getUserRoles`
writes during a read — when the uid lookup misses it matches `contacts` by email and *re-appends the
uid*. The grant is still real (roles and contacts are unchanged), so this is an operator footgun
rather than an authorization bug: revoking means clearing `roles` or removing the contact, never just
the uid.
**Lands in:** this repo. → ROADMAP "Meta-authority".

## D5
**Access is a lattice on two independent axes.** *(2026-09-06)*

`AccessFilterFunc` conflated row visibility with field projection, which is why role combination had
no defined join. Split them:

| axis | value | join across roles | top |
|---|---|---|---|
| row visibility | boolean | OR | `true` |
| field projection | schema | union of properties | `ALL` |

Replaces the accidental rule, where precedence came from object-key order in each collection's
`access` literal and a later entry *replaced* an earlier one — so holding more roles could grant
less (demonstrated).

**Audit:** every production `AccessFilterFunc` is already a predicate returning the document
unchanged; only the emulator-only demo fixture projects. So the split is nearly free.

**Incomplete as stated — see [D13](#d13)(b).** This lattice covers the **document** axis only. It has
no notion of a *capability* (migrations, storage, `/gen`, third-party APIs), which is
role × capability → permitted invocation *and arguments*. Do not cite D5 as a complete access model
until that third object type is designed.
**Open:** union over schema *constraints* (`min`/`max`/`pattern`) is not obviously "most permissive".
**Lands in:** this repo. → ROADMAP "The access lattice".

## D6
**Field-level access is a schema, not a `FieldAccessMap`.** *(2026-08, re-affirmed 2026-09-06)*

Schema is guard *and* strainer, and it is type-sound. Critically it resolves the write case: a write
field map would have to **silently drop** fields the author submitted, whereas a write **schema
rejects** them, because tosijs-schema is strict about unexpected properties.

**Interim:** non-`ALL` write configs currently **deny** (fail closed) because the write path never
applied them. That is scaffolding until write-schemas land.
**Lands in:** this repo. → `UNIVERSAL-ENDPOINT.md` §178, TODO F1.

## D7
**Filter before limit.** *(2026-09-06)*

`.limit(n)` ran before the visibility filter, so a request for 10 published posts could return 3
while 50 existed. Asking for n and getting fewer, with more available, is a wrong answer. Paging
until n visible rows is right; if that becomes a performance problem, that is for later — assuming
it is one is premature optimisation.

Bounded by `MAX_FILTER_SCAN`, and **exceeding the bound logs** rather than silently truncating,
because "we stopped looking" and "there is nothing more" must not look alike. Projection happens
*after* filtering (projecting first stripped the field the predicate reads).
**Lands in:** this repo. → `docs.ts`.

## D8
**Prefetch and sitemap stop being endpoints; they become route contributions.** *(2026-09-10)*

A component registers a stored function and the platform invokes it for routes it claims. The blog
provides a prefetch handler for routes matching its idea of a blog route; any component contributes
sitemap entries.

| concern | owner |
|---|---|
| routing, deciding what needs SSR, JIT-vs-static | tosijs-ui |
| hosting, invoking and caching contributed functions | this repo |
| the handlers themselves | the component |

**Why structural, not tidy:** the 2026-09-06 sitemap bugs were *drift* bugs — `sitemap.ts` had its
own notion of "published" and its own notion of the host, both wrong. A contributing component has
only one notion, so there is nothing to drift from.
**Lands in:** this repo (mechanism), tosijs-ui (routing), each component (handlers).

## D9
**Libraries as a service: the same mechanism vends doc pages, examples and LLMs.txt.**
*(2026-09-10)*

A library shipped through the platform contributes its documentation surface as routes backed by
stored functions. With `/esm` already serving modules from Firestore, a library becomes **wholly
data** — code, docs, examples and tests, stored and versioned, served with no deploy. Composes with
D12: a library version whose tests fail should not become servable.
**Lands in:** this repo (mechanism), tosijs-ui (authoring/build).

## D10
**SSR is public.** *(2026-09-10)*

The point of SSR is SEO, not speed — the site is fast, lean and cache-friendly without it, and
authenticated users get the hydrated SPA. So server-rendered output is by definition the public view.

This **retires** the "authority in the read/cache key" question rather than solving it: there is no
per-principal SSR, so no cache needs an authority key.

**Enforced structurally**, at `getPrefetchData`'s single invocation point via `asPublicRequest`, so a
contributed handler cannot render privileged content whoever wrote it. It was reachable before:
`blog.ts` built its post pools with the caller's roles and wrote them to `config/blog-cache`, which
is publicly readable, while `author`/`owner` hold `list: ALL` on `post`.
**Lands in:** this repo (enforcement) + every route contributor (D8).

## D11
**One definition of "published", shared by client and server.** *(2026-09-06)*

`unpublish()` writes `date = ''`; the server's list guard tested `date !== undefined`. `'' !==
undefined` is true, so **57 production drafts were served to anonymous callers**. Three things mean
"empty" here — `undefined`, `''`, and a *boxed tosijs proxy scalar* (an object, therefore truthy) —
and code kept picking one.

`isPublished()` in `functions/shared/post.ts` coerces with `String(v ?? '').trim()`, plus an
`UNPUBLISHED_DATE` sentinel so the written value and the tested value cannot drift. Deliberately
**not** a parseability check: a mistyped date should render oddly, not silently unpublish a live post.

**Related decision:** drafts are **unlisted, not secret** — public `read` on `post` is intentional so
a draft can be shared for comment. The property to protect is *not findable by accident*, which is
why the sitemap must exclude them (it was advertising all 57).
**Lands in:** tosijs-blog. Carry `isPublished` with the blog code.

## D12
**Endpoints self-gate: a stored procedure ships with its own tests and cannot install if they fail.**
*(2026-09-05, elevated 2026-09-10)*

Because a procedure is data, its tests are data too — they version together, with no CI-vs-prod gap.
Because ajs is deterministic with injectable (mockable) capabilities, those tests are pure and
runnable **server-side at install time**. So the server can refuse a procedure whose own tests fail:
a gate inside the install path cannot be skipped at 11pm.

D1 elevates this from a nice property to **stated core value** ("stored functions with versioning
and tests") — it is what a plain Cloud Function cannot offer.

**Caveats to design against:** the gate proves "its own tests pass", not correctness (so §6.1's
*generated* property tests matter more than author-written ones); install-time execution runs author
code and needs its own fuel/quota budget or installing is a denial-of-wallet vector; and mocked
capabilities mean the gate verifies logic, not integration, so the mocks belong to the platform's
trusted surface.
**Lands in:** this repo. → ROADMAP "Self-gating endpoints".

## D13
**Implement only what is needed, when it is needed — but validate the design against the pieces that
are not built yet.** *(2026-09-12)*

The two halves are load-bearing together. Building ahead of evidence is the error the sovereign
analysis argues against; designing without the unbuilt pieces in mind is how a model gets a shape
that cannot express them, discovered at the point where changing it is expensive.

So: no sockets, no rooms, no capability system today. But the RBAC model and the architecture get
checked against them *now*, while a change costs a paragraph rather than a migration.

**First validation pass, 2026-09-12** — checking the current design against sockets, rooms,
migrations, stored procedures and third-party capabilities. Two gaps and one defect found:

**(a) `COLLECTIONS` registers only at import time, so ephemeral collections are unrepresentable.**
*(Closed by [D14](#d14), 2026-09-19 — the registry resolves configs from data, and [D15](#d15) gives
the access model the namespace this paragraph asks for. The prediction was exact.)*
Every collection is a module-scope assignment (`COLLECTIONS.post = {…}`). Rooms (§D-games) and
§7.4's test fixtures both need *runtime* registration. The access model itself is fine; the
**registry** is not — and B3 proved registration is security-relevant, since a demo collection with
`write: ALL` for `public` shipped to production. §8 already requires that an ephemeral backend's
capabilities be "scoped to only its own ephemeral collections — an invariant, not an emergent
property", and a flat global namespace cannot express that. **Implication:** ephemeral collections
need a *namespace the access model understands* (e.g. a hard `ephemeral/<owner-id>/…` prefix rule),
so the scoping is structural rather than a convention someone has to honour.

**(b) The access model has no notion of a capability at all.** It is role × collection × method →
access. Migrations (§7.3's deliberately unusual widen-scope-keep-validation shape), storage, `/gen`
and third-party APIs are all role × **capability** → permitted invocation *and permitted arguments*.
So **D5's lattice is incomplete as stated**: it describes the document axis only. It should either
say so explicitly or grow a third object type. Not urgent — nothing ships on it — but the lattice
should not be cited as complete.

**(c) DEFECT — monotonicity does not survive deferred execution.** D4 states "no write may increase
the writer's own authority", which holds for direct writes. A stored procedure (D12) is a write
*now* that executes *later*, and §2.1 says procedures run with the **caller's** capabilities. So a
`super` may install a procedure that writes to `role`; when an `owner` invokes it, it runs with
owner authority and can mint a `super` — which D4 says only an owner may do. The installer never
increased their own authority, so monotonicity as written is satisfied while the property it exists
to protect is defeated. Classic confused deputy.

*Fix — chosen 2026-09-12 and written into `UNIVERSAL-ENDPOINT.md` §4.3.* The cheapest option: meta-authority operations
(mutating `role`, `super`, `owner`) are **not reachable from a procedure at all**; they require a
direct, attributed write. That keeps D3's "root acts through the paved path" while removing the one
place deferral is dangerous. The alternatives — intersecting caller and installer capabilities, or
refusing to invoke a procedure you cannot read — are more general and more restrictive, and can be
revisited if a case demands them. **The general statement to adopt:** *authority to install is not
authority to execute, and monotonicity must hold over the composition, not over each write
separately.*

**Also noticed:** the join over *constraints* is one open question wearing two hats — schema
projection union (D6) and capability-argument union (b) are the same problem. Solve once.
**Lands in:** all repos (the discipline); this repo (the three findings).


---

## D14
**Collection configuration is DATA, resolved through the privileges model. Nothing about what a host
can do is fixed outside the system — except owner authority, which is outside our control anyway.**
*(2026-09-19, owner)*

`COLLECTIONS` was a module-level map populated by import-time side effects, so a host's capabilities
were fixed at build time. An install system cannot exist on top of that: a collection has to be
definable by writing a document.

Consequences, in order of how much they change:

**There are no platform collections, only installed ones.** The registry makes no distinction
between `post` and `virta:task`; bare names simply belong to the platform's own namespace. This
collapses "dogfood the blog as a manifest" from a milestone into the normal case — there is no other
case.

**No compiled authority, including for `owner`.** There is deliberately no `owner ⇒ ALL` escape
hatch anywhere. Owner's real power is datastore access (D3), which lives outside anything this code
can grant or revoke, and this ledger already retracted one design (Firebase custom claims) for
inventing an in-system second root. A compiled bypass would be exactly that. So an empty or
unreadable config store **fails closed**: every collection undefined, `/doc` denies everything, and
the only way back is the datastore — which is the recovery story D3 already describes.

**The bootstrap is not circular.** Reading configs is a privileged *internal* read, not a `/doc`
request, so it is not governed by the configs it fetches. Not a new mechanism: `getUserRoles` has
always read `role` this way. Internal reads are infrastructure; the access model governs external
requests.

**One bad config must not take down the host.** Configs compile independently and a failure is
isolated to its own collection. Otherwise a typo becomes an outage — and anyone who could get one
malformed document stored could deny the entire service.

**Invalidation has to actually take effect.** `invalidate()` alone clears only the instance that
handled the request; every other instance keeps serving the old rules until its TTL expires, which
for a revocation is precisely the wrong failure. Hence a cheap `epoch()` probe: each instance
re-checks one small value every few seconds and reloads only when it moved. Rules propagate in
seconds. **Identity revocation does not** — `verifyIdToken` is still called without
`checkRevoked: true`, so an already-issued token outlives a revoked role by up to an hour. You can
change what anyone may do almost instantly; you cannot yet instantly stop being someone.

Still outside the data model and still to move: `ROLES` is a closed const. (`PRIVILEGED_ROLES`, a
hardcoded list of who saw real errors rather than opaque 404s, went in 0.9.0: D35's trusted caller
replaced it, #5069.)

---

## D15
**A namespace is separated by `:`, and a manifest may declare only its own.** *(2026-09-18)*

`/` was the obvious separator and is wrong: it is already the sub-collection separator.
`collectionPath()` splits document paths on `/` and keeps the even segments, so `virta/task` is
indistinguishable from "sub-collection `task` of collection `virta`" — pinned as a test, because the
collision is silent rather than an error. `:` rides inside one segment, so path parsing, `/doc?p=`,
`/docs?p=` and sub-collections all work unchanged, and it is legal in a Firestore collection id and
in a query value.

The gate has two independent rules: **any bare name belongs to the platform** — not merely the names
on a known list, so adding a platform collection later needs no edit here — and a namespaced name
must match the declaring manifest. Near-miss namespaces (`virta` vs `virta2`) are refused explicitly,
since prefix confusion is how such checks usually leak.

`role` and `module` are the ones that matter: whoever writes `role` rewrites the input to their own
authorization (D4), and `module` documents are served as executable JavaScript by `/esm`. Either
claimed by a manifest is a site takeover, not a name clash.

Logical→physical mapping is the identity function today and exists anyway, so a substrate whose
naming rules differ (Postgres table names cannot contain `:`) is a change in one file.

---

## D16
**A fresh host bootstraps by proving datastore access, not by holding a first-run secret.**
*(2026-09-19)*

The obvious design hands the deployer a secret at first boot. It has a leak window, a
who-holds-it-in-CI problem, and no recovery story once lost.

Instead: the endpoint publishes a **nonce** at an unauthenticated GET; the claimant writes it into a
designated document **directly in the datastore** (console, gcloud, psql); the endpoint compares,
mints `configurator`, rotates the nonce and clears the proof.

Nothing secret is published. The proof is not *knowing* the nonce — it is being able to **write** it
where only the datastore holder can write, and `firestore.rules` is deny-all so no API path reaches
that document. It is therefore re-runnable, which doubles as break-glass recovery, and
substrate-portable, since "console access" becomes "a psql prompt" without changing the ceremony. It
is D3 made operational rather than an authority we invented.

**Rotation is load-bearing.** Without it the proof stays in the datastore and the next authenticated
caller claims for free, converting a one-time ceremony into a standing back door.

Failure directions chosen deliberately: an absent or unparseable `issuedAt` counts as **expired**
rather than fresh; an empty proof does not match an empty nonce; an unauthenticated claim is refused
because a grant must be attributable. Comparison is a plain `===` on purpose — a timing oracle leaks
the nonce, and the nonce is published.

`configurator` is a separate role, not folded into `owner`: a host can then delegate "may install
libraries" without handing over the data, and an install appears in the ledger as its own act. It
cannot appoint another configurator, because `role` is owner-only (D4).

---

## D17
**Install v1 is declarative. A manifest carrying `functions` is REFUSED, not ignored.** *(2026-09-18)*

A manifest carries schemas, an access lattice, unique constraints, derive ops and capability
requests — all serializable. No stored ajs: tjs-lang is a validated but unwired dependency, and
tjs-lang#52/#54 corrupt transforms *and* predicates silently while upstream coerces a corrupted
result to a GRANT. Shipping caller-authored code on that is not a trade worth making.

*Status (2026-11-19):* those bugs are fixed (#52 and #54 in 0.13.12; bare bindings in 0.14.0, now
pinned), so this reason for refusing `functions` is gone. The refusal stands until stored ajs has
a host; lifting it is its own decision.

Refusing rather than ignoring matters: silently dropping the executable half of someone's manifest
and reporting success is the worst available outcome.

Two measured tosijs-schema defects shape the format, and neither is guessable by a manifest author:

- **`$predicate` fails OPEN and is invisible to the gate.** With no evaluator registered it accepts
  anything, and because it is *in* the enforced keyword set `unenforcedKeywords()` returns `[]` for
  it. Refused by name, at any depth. This is the one that could be weaponised deliberately: a schema
  that looks validated and validates nothing.
- **`contains` is accepted but not enforced**, which is precisely the rule `page` and `module` use
  for row visibility. So visibility **cannot** be a schema; it is a small closed predicate vocabulary
  instead. That one *is* caught generically.

Transforms are a closed registry of parameterised ops (`slug`, `shortId`, `now`, `principal`,
`constant`) plus `envelope.version.bumpOn`. The manifest *selects* a transform; it never carries
code. `bumpOn` removes a bug class rather than a bug: the caller cannot send the revision field, so
the hand-written branch that once erased a module's history has nowhere to live.

An unknown visibility op **denies**, and `all: []` is refused — a predicate nobody understands, or a
vacuously true one, must never read as permission.

---

## D18
**Consumer order: virta first, then the tjs-lang platform backend, then loewald.com.** *(2026-09-19,
owner)*

Supersedes the earlier "blog first" ordering, which argued the blog is the better first customer
because it has a known-correct oracle and cannot be bent to fit a weak format.

That reasoning was about *format validation*; it ignored *risk*. loewald.com is a live site with a
decade of real data, so it is the worst place to learn what the install system gets wrong.
**tosijs-virta is greenfield — there is nothing to lose.** It is the guinea pig: unblock it
completely, let it try to get real work rolling, expect immediate adoption pain, and patch rapidly.

The **tjs-lang platform backend** is then the second consumer — languages-as-a-service,
blueprints/components-as-a-service, libraries-as-a-service, unbundled development. It is *lower risk
and higher demand* than loewald.com, which makes it a better second adopter than the blog on both
counts.

loewald.com comes last, after two consumers have shaken the design out, and is migrated to discrete
pieces rather than converted in place.

Immediate consequence: **the `/doc` swap for platform collections is NOT on virta's critical path.**
Installed collections are what virta needs; `post`/`page`/`module` can stay compiled until their
turn. A production-touching migration was about to be done for a consumer that does not require it.

## D19
**loewald.com moves ahead of the tjs-lang platform backend.** *(2026-09-25, owner)* Amends D18's
order: **virta, then loewald.com, then the tjs-lang platform backend.**

D18 put the blog last on risk grounds. Since then virta has exercised everything the blog needs:
collections, public reads, attributed writes, provenance, sequencing and install. The surface the
tjs-lang backend depends on most, `/esm` and libraries-as-a-service, is one the blog barely uses.
So the blog is now the lower-demand consumer of what is already proven, and tjs-lang would be the
first real test of what is not.

D18's other half stands: the blog is migrated in discrete pieces, not converted in place. In
order: a catch-up deploy of current platform code (compiled configs, rehearsed on a clone); then
the deferred swap of the bare-name collections to the registry's seeded configs (measured on the
clone first); client extraction to `tosijs-blog` later, per ROADMAP.

---

## D20
**An admin suite for what every host needs: data, rules, roles and assets.** *(2026-09-28, owner)*

Every host needs to manage its data, its rules, its roles and its files, and most platforms do it
half-heartedly. Firebase's console is a standing annoyance and knows nothing about our schemas or
access rules. So the platform grows its own tools, as exported components:

- a **data manager**: general-purpose, schema-aware CRUD (tosijs-ui `tosiCrud` + `tosiSchemaForm`);
- a **rules manager**: create collections and manage their schemas and access rules;
- the **role manager**, extracted as a component that works on the built-in roles and is designed
  to be extended;
- the **asset manager** (tosijs-assets), alongside them.

**The schema editor goes upstream to tosijs-ui** (tosijs-ui #2454), writing `x-tosi` annotations
that `tosiSchemaForm` honours. They are presentation only, never correctness: hidden, locked,
widget, class, and sections (a named, optionally collapsed grouping; a nested object is an
implicit section). tosijs-schema treats `x-` keywords as annotations, so manifests accept them;
the `ui:*` style other libraries use is refused.

Two content decisions made with it:
- **AI prompts are documents** in a collection, owned or shared like any other. They are not
  hard-coded in the client or in tosijs-blog config. `gen` runs a prompt by reference, under the
  caller's access to that prompt.
- **RSS, with enclosures.** Feed items carry media enclosures, which gives podcasts for free.

Open: where the suite lives and what it is called. Board: #2448 (epic), #2449-#2453.

---

## D21
**Files live in storage areas: collections with blob limits.** *(2026-09-29, owner; shipped in
0.3.0)*

A **storage area** is a namespaced collection with `blob: {maxBytes, contentTypes?}`. Each file has
a metadata document, and the area's access rules are the files' access rules. There is no second
permission system for files (owner: "the namespace/bucket works like a collection for permissions
purposes").

- **Public vs private is derived, not declared.** An area is public when `public` has
  unconditional read. The blog needs two classes, `blog:public` and `blog:private`, and they are
  two areas, not a flag.
- **The server measures size and hash.** Object keys carry the content hash, and metadata is
  committed before an old object is removed. So a metadata document always means its file exists;
  a crash can orphan an object, never corrupt one.
- **Metadata is written only through `/blob`.** `/doc` and `/docs` refuse writes to an area.
- **A caller who cannot read a file gets answers independent of what is stored.** No
  `unchanged`, the same `409` in an immutable area, and no faster path when a guess matches.
- **Everything else that reads the bucket reads an ALLOWLIST** of legacy folders (`blog/`,
  `public/`, `users/`): `storage.rules` and `/stored`. A denylist of area keys was patched twice
  in the 0.3.0 reviews and still missed a reader (`/stored`, which uses the Admin SDK and ignores
  `storage.rules`). Before claiming an area is unreachable, list every reader of the bucket.
- **Files served from the site's origin are sandboxed by Hosting**, not only by the function.
  Hosting's site-wide CSP replaces a CSP a function sets.
- **One bucket for now.** Areas could map to buckets later (owner: namespaces "might even
  correspond to buckets"); the allowlist is what keeps a shared bucket safe meanwhile.
- **Migration renames** (owner, 2026-10-01): existing files whose names `/blob` refuses get clean
  names on the way in. The originals stay, so old links keep working.

The `blob` *capability* in manifests is superseded by this; the installer says so. Reviews:
`reviews/0.3.0-storage-areas*.md`.

---

## D22
**Setup: as few human steps as security allows; cloud IAM only from code.** *(2026-09-30, owner)*

The goal is the simplest setup possible without sacrificing security, and without leaning on
Google Cloud's (or anyone's) convoluted permission model. Our authority model (roles, grants,
tokens, storage areas) is data the platform owns. The cloud's IAM is plumbing.

- **The only human steps are the ones that are about a human:** creating the project and billing
  (money); enabling the Google sign-in provider (Firebase only creates its OAuth client in the
  console); and claiming the host (authority starts with a person signing in, D16).
- **Every cloud permission the platform needs is declared in code or applied by the provisioner**,
  never by hand afterwards. Endpoints declare `invoker: 'public'` and every deploy re-applies it;
  a one-off binding was lost twice in practice. A future signed-URL grant goes in the provisioner.
- **Deploying ships the whole host, then checks it from outside** (`bun run deploy`). A release
  that changes code and rules together must ship both.
- **Post-setup ceremonies become pages, not consoles:** a one-click `/claim` (#2489) and an
  install consent page (#2490). `configurator` power never leaves the browser.

Lands as: `functions/src/endpoint-options.ts`, `scripts/deploy.js`, `scripts/provision-sandbox.js`,
and the two board tasks.

---

## D23
**Render on store: pages and shared fragments are rendered when content is written, not when it
is read.** *(2026-10-01, owner)* Refines the SSR half of ROADMAP Phase 3 and D8.

Today every uncached visit re-runs several Firestore queries in `prefetch`: the page, `config/app`,
the visible-pages list for the nav, the blog cache. Its handlers once raced each other (fixed
2026-09-30). The sitemap streams every post on every request, uncached. Instead:

- **On write** (after the commit, from the hooks the registry already names), the affected
  artifacts are re-rendered **as the public user** and stored in a public storage area:
  - the **per-route page**: its `<head>` (title, description, social tags) and its own data;
  - the **nav fragment** (`appConfig` + visible pages): shared by every page, so it is stored
    once, not inlined. Otherwise renaming one nav page would re-render all ~850 pages;
  - the **blog-index fragment** (latest + recent posts), replacing `config/blog-cache` and its
    24-hour expiry;
  - **`sitemap.xml`** and the **RSS feed** (D20), rendered from a small per-post index
    (`{path, date, published}`) kept up to date on each write, not from a full scan.
- **Each content type declares what it affects.** A post edit re-renders its page and, only when
  published state/title/date/summary change, the blog index, sitemap and feed. A nav change
  re-renders one fragment.
- **Serving is reads only:** `prefetch` combines page + nav + blog-index (no queries) and returns
  it with CDN caching. A miss (e.g. a draft opened by direct link, or a route nobody has visited)
  renders once on demand and is stored. An unknown route has no page and is a real 404.
- **SSR is public by construction** (D10): nothing renders with a visitor's rights.
- **Failure is stale, never broken:** a failed render keeps the previous artifact and logs.
  Artifacts record the document versions they came from; a re-render-everything command (e.g. after
  a template change, or as a backstop) is cheap at blog scale.
- **Renderers are pure** (documents in, string out), tested without emulators, and are the natural
  first real use of stored ajs once it exists; `sitemap.ts` and the blog cache retire.
- **`prefetch` becomes a core platform function** *(owner, same day)*. Once it only reads stored
  artifacts it has no site knowledge, so every host gets it (it joins `PLATFORM_FUNCTIONS`), and
  `sitemap.xml` and the feed are artifacts it serves.
- **Markdown (and syntax highlighting) is a host capability**, not ajs *(owner, same day)*. The
  host offers a vetted, pure `markdown(source)` / `highlight(code, lang)` that renderers call;
  ajs renderers will call them like any capability. The engine is the same `marked` version and
  settings the client components use, so server HTML and client rendering cannot drift. Why: ajs
  refuses classes, `new`, callbacks and `for` loops, so `marked` cannot be transpiled, and a
  hand-written parser would have to match the client exactly (and tjs-lang#59 makes accumulating
  code silently wrong today; *fixed in 0.14.0, 2026-11-19*). Until stored ajs exists, the TypeScript renderers call `marked`
  directly, the same function the capability will wrap.

Board: #2698 (design + prototype).

## D24
**A post always names its author. The server fills an empty `author` from the writer's published
name, or refuses the write.** *(2026-11-13, owner)*

The editor set `author` from the signed-in user's name when it created a post, and sent `''` when
that name had not loaded yet. "From 1994 sprites to a game-ready 3D Character…" was published on
2026-11-12 with no byline, though the server had recorded the writer (`_by.name`) correctly.

- **Where:** the post collection's write transform. In the registry it is the `principal` derive op
  with the new `required: true`: `{ op: 'principal', to: 'author', field: 'name', required: true }`.
  `blog.ts`'s TypeScript `validate` mirrors it for the non-registry path.
- **Filled from** `principalIdentity`, the same name `_by` records. It is never an email address or
  one of the writer's contacts.
- **Refused** when the field is empty (blank counts as empty) and the writer has no publishable
  name. A writer with no name must type one.
- **A supplied author is kept.** Posting under another name (a guest post) stays possible; `_by`
  records who actually wrote it.
- **Rejected alternative:** falling back to `_by.name` at display time. It fixes the byline, but
  leaves stored data that every renderer (page, feed, client) has to remember to repair. The rule
  lives once, at write.
- **Existing posts are not migrated.** A post with an empty author gains one the next time it is
  saved.

Board: #4063 (found while deploying it).

## D25
**The HTML the server renders from content is written fresh from an allowlist of tags and
attributes, every text and value escaped. It never forwards a parser's serialization.**
*(2026-11-13, owner)* Refines D23's "server HTML and client rendering cannot drift".

A published post's page carries the post as plain HTML (`<article data-ssr>`), so a reader or
crawler without JavaScript gets the text (#4063). The client renders the same post with `<tosi-md>`:
`marked`, then tosijs-kilpi's sanitizer, in the browser that then displays the result. The server
has no browser. It parses with linkedom, which is not a spec-compliant HTML parser, and the
visitor's browser re-parses whatever the server emits. A gap between the parser that sanitized and
the one that renders is how mutation XSS gets past sanitizers. Run through both renderers, 114 of
860 production posts already came out with different markup. And this HTML is served to every
visitor before any client code runs, so a script that got through (an author account taken over)
would run for everyone.

- **The pipeline:** `marked` (the client's version, which a test pins), then kilpi under linkedom
  (the client's URL rules for `href` and `src`), then `render/markdown.ts`'s own serializer.
- **Allowed:** text-structure tags (headings, paragraphs, lists, quotes, tables, code, emphasis,
  links, images, `time`…) and a few attributes (`a`: href, title; `img`: src, alt, title, width,
  height; `td`/`th`: colspan, rowspan; `time`: datetime).
- **Unwrapped:** any other element, custom elements included. Its text is kept.
- **Dropped with their contents:** raw-text and foreign elements (`script`, `style`, `template`,
  `noscript`, `svg`, `math`…), embeds and forms. Comments are dropped too.
- **The parity that matters is meaning, not markup.** `ssr-parity.test.ts` checks that server and
  client give the same text, link targets and images. All 860 posts match. The server copy is
  plainer on purpose (no classes, no styling), and the client replaces it when it mounts.
- **Rejected:** serving linkedom's `innerHTML` (the parser gap above), and a second, hand-written
  Markdown parser (it would drift from the client's).
- **Scope:** every renderer that turns stored content into served HTML. The blog index and pages
  (#4063's next steps) use the same serializer.

Board: #4063.

## D26
**Realtime game rooms have one client interface and two backends, both built: the platform's own
host, and Firebase as an option for people who would rather pay Google. Rooms start relay-only.**
*(2026-11-15, owner)* Takes up SOVEREIGN.md §D. Brings §F's step 5 (rooms) forward, because there
is now a game to point at (Manta, #3374), as D13 asks.

- **Not a stopgap.** The platform's own host comes first and is the reference: a WebSocket on the
  Bun host (`adapters/bun/serve.ts`) with room state in memory. Firebase is built alongside it, as a
  supported option and as the test of how well Firebase does this.
- **Firebase's scale is a question, not a promise** (owner: "quite suspect"). Realtime Database
  documents a limit of roughly 1,000 writes per second per database instance. One room of 8 players
  sending 20 updates a second is 160 writes a second, so an instance holds only a handful of rooms,
  and more means sharding rooms across instances. Bandwidth is billed per GB. The Firebase backend
  is built to measure this (rooms per instance, cost per room-hour) before anyone is told it
  scales.
- **The Firebase backend is Realtime Database.** Cloud Functions end with each request and can't
  hold a socket open, and Firestore's listeners are closed by its deny-all rules.
- **One interface:** join, send, subscribe, leave. A game is written against it, never against
  Realtime Database or the socket, so it runs on either host unchanged.
- **Permissions are checked once, at join** (§D). Joining goes through our endpoint and the usual
  role checks, and only the platform writes a room's member list. Inside the room, only members
  can send. On Realtime Database a rule enforces that on every write, so removing a member cuts
  them off at once.
- **The exception, kept small:** until now every client read and write went through our functions.
  On the Firebase backend, room traffic does not. Realtime Database holds room traffic and member
  lists only, and its rules deny everything else. Nothing durable is kept there.
- **Results go through `/doc`.** A mission's outcome and the unlocks it earns are documents, saved
  through the normal write rules. Positions never reach a database.
- **Relay-only first:** players' machines run the game, and the server passes messages along and
  judges the results. It avoids §D's tick-rate ceiling, and the join and results path stays the
  same when game logic later runs on the server.
  - **The cost is cheating:** a client can report a result it didn't earn. Co-op and friends'
    games accept that. Unlocks are checked for plausibility before they are saved. Leaderboards
    and competitive play require every player's report to agree, or wait for game logic on the
    server.
- **Every room has limits:** a cap on message size and on messages per second, enforced by each
  backend (on Realtime Database, by its rules). This stops a member flooding the room, and it
  bounds the bandwidth a paying host is billed for.
- **Open:** where the room client lives; whether the own-host backend can run on Cloud Run, where
  a room's players are not guaranteed to reach the same instance; and the tick rate that game
  logic on the server can sustain (measure before promising one).

Board: #3374. **Amended by [D27](#d27)** (v1 is our host only; the client is `tosijs-rooms`).

## D27
**Rooms v1 is our own host only, on the preview box, and its players are guests the host signs
tokens for. The Firebase backend is deferred, not dropped.** *(2026-11-19, owner)* Amends D26,
and closes its first open question.

- **No Firebase in v1** (owner). `/room` is a host-only endpoint (`HOST_ONLY_ENDPOINTS` in
  `kernel.ts`): Firebase does not deploy it, because rooms there would have no socket until the
  Realtime Database backend exists. D26's reasoning for that backend stands; it is built when
  someone wants to pay Google for rooms, and its scale is measured then.
- **Where it runs:** the box the tunnel uses, at `rooms.dev.tosijs.net`. It is a rooms-only host
  (`adapters/bun/rooms-host.ts`): `/guest`, `/room` and the `/rooms` socket, on SQLite, and no
  other endpoint, so nothing else on the platform is reachable through it. It is compiled to one
  executable with Bun inside and runs as its own unprivileged systemd service behind Caddy
  (`scripts/deploy-rooms-host.ts`, dry run by default). Live since 2026-11-20.
- **Guests, not accounts** (owner: the first players will almost all be synthetic agents, so the
  host should issue tokens). `POST /guest` returns an HMAC-signed token that lasts as long as a
  room, 24 hours. A guest token proves only that its holder is the same guest as before, which is
  all a relay-only room gated by its code needs. A guest has no claims and can be given none, so
  guest identities must never be installed on a host that grants roles. Deleting the host's secret
  signs every guest out.
- **What that costs:** anyone can mint guests, so the limits do the work: the per-address rate
  limit (100 requests a minute, shared by `/guest` and `/room`; Caddy sets the address, so a client
  cannot claim another), 5 open rooms per guest, and an hourly sweep that deletes expired rooms
  and closes their connections. A swarm of agents from one machine shares one address's limit.
- **The client is `tosijs-rooms`** (its own repo, Apache-2.0), answering D26's "where the room
  client lives". It does not wrap `/guest`; a game or agent posts to it directly.
- **Still open:** room expiry is enforced by the hourly sweep, not at the moment a room expires;
  sign-in for real players (Firebase Auth tokens, or the host's own accounts) when a game needs
  identities that persist; and D26's Cloud Run and tick-rate questions.

Board: #3374.

---

## D28
**The blog and the asset manager are installable extensions of the core, built in this repo and
published from it as components. No `tosijs-blog` or `tosijs-assets` repos.** *(2026-11-27,
owner)* Amends D1 and ROADMAP's "move client out".

- **Why in the core's repo:** basic content management is part of almost any web app, so it
  belongs with the core rather than in more repos to manage (owner).
- **Why installable:** they are the reference extensions, the proof that the core is general. A
  host gets the blog by installing it (a manifest for its collections, rules and storage areas,
  plus its client components), not because the core has it built in. The start is already here:
  `manifests/blog.json` declares the blog's storage areas (#1136).
- **The rule that follows:** the core does not special-case the blog. Whatever the blog needs and a
  manifest cannot express is a gap in the core, to be closed in the core. The known gaps:
  - `post`, `page` and their rules are platform collections (`seed-configs.ts`, the registry),
    not the blog's manifest;
  - server code: render on store (D23) for pages, the blog index, the sitemap and RSS; the plain
    HTML of a post (D25); `/sitemap` and `/prefetch`. Install v1 refuses `functions` (D17), so the
    blog needs stored ajs or render hooks a manifest can declare;
  - delivering an extension's client: nothing yet says how a host gets an installed extension's
    UI (a package the site build imports, `/esm` modules, or a stored build).
- **The client code is product again.** D1's "not this repo's product, migration preparation"
  no longer holds for the blog, its editors and the asset manager. Generic pieces still go
  upstream to tosijs-ui.
- **Lands here:** D11 (one definition of published), and the tosijs-blog parts of D20 and D24.
- **Still open:** the package shape (subpath exports of `service-compris`, or separate packages
  published from this repo); and the order of the gaps, which ROADMAP will plan.

---

## D29
**Sites answer agents' searches themselves. `/.well-known/search` is a core feature, and it
returns exactly what an anonymous listing returns.** *(2026-11-28, owner)*

Cloudflare's Search for Agents (beta, 2026-11-25) gives a site a search endpoint so agents query
it instead of crawling it. It answers `GET /.well-known/search?q=…` (and the `QUERY` method, RFC
10008) in Markdown: ranked passages with their scores, never a generated answer. Four `agent:*`
meta tags in each page's head advertise it. Cloudflare documents it by example, not as a spec.
The platform serves the same contract itself, on every host it runs on, without Cloudflare.

- **Core, not the blog** (owner: a feature to provide "intrinsically"). Search works the same way
  for any collection whose documents are public pages, so it belongs to content management, and
  under D28 the core may not make it a blog feature. A manifest switches it on for its
  collections; the blog does so for `blog:post` and `blog:page`.
- **Search is public, as SSR is (D10).** The index holds what an anonymous listing returns and
  nothing else. It is built as the public principal, at one enforcement point, with the listing's
  own access check rather than a second one. A draft can be read by its link but is never listed,
  so it is never searchable; a page needs `public` and `visible`. Search over an author's own
  drafts would be a different feature.
- **A searchable collection declares its documents' public URL.** A hit must name the page it
  came from. Today the `/blog/<y>/<m>/<d>/<path>` pattern is written out in three places
  (`functions/src/sitemap.ts`, `functions/src/render/site.ts`, `src/blog.ts`), the kind of drift
  D8 names. The declaration is D8's route contribution: the sitemap, RSS, rendering and search all
  take the URL from it. Its form is the same question as D28's server-side gap (#4309 step 4), so
  the two are designed together.
- **Why not switch Cloudflare's on:** it crawls the rendered site once a day and converts the
  HTML back to Markdown, while the platform holds the Markdown source and knows the moment it
  changes. And the platform runs on Firebase and on its own Bun host; its features do not depend
  on one CDN.
- **Composes with D9:** the agent-facing surface (docs, LLMs.txt, and now search) is served by the
  platform, not bolted on per site.
- **Still open:** keyword ranking first, or keyword and semantic from the start (semantic costs
  an embedding call on every save); updating the index on write, as render on store does (D23);
  the meta tags in every rendered page, under a switch in `config`; answering
  `Accept: text/markdown` with a post's Markdown (Cloudflare's Markdown for Agents); and whether
  Firebase Hosting passes `QUERY` to a function at all.

Board: #4388.

---

## D30
**A stored procedure runs with the capabilities its manifest declares and a configurator approved,
not with the caller's. The caller's identity is an input to it, never a source of authority.**
*(2026-12-06, owner)* Amends UNIVERSAL-ENDPOINT.md §2.1 and §4.3 ("executed with caller's
capabilities") for procedures. D13(c) stands unchanged.

- **Why:** the first procedure the platform needs is a webhook (#4842). Its caller is a store
  (Apple now, Google Play and Stripe next, Virta's #32), which is anonymous to the host. Under the
  caller's authority it could write nothing, so every payment source would need its own deployed
  endpoint, which is what "app-specific logic is never deployed code" (ROADMAP) rules out.
- **The rule:** what a procedure can do is exactly the capabilities it declares, as the grant
  approved them. The endpoint hands it the caller (`caller: { uid, roles }`) as data for its own
  decisions; that never widens what it holds. Who may call it is the procedure's own `invoke`
  list, checked by the endpoint before it runs.
- **Approval:** a first install is the approval, as it is for capabilities. On an upgrade, a new
  or changed procedure (its source, capabilities, `invoke` or fuel) is outstanding until a
  configurator approves exactly that content, matched as an added capability is (apply.ts). Until
  then the previous version keeps running.
- **Capabilities stay narrow, because they act with the host's authority.** Each kind does one
  thing with facts the platform owns. `appstore` checks Apple's signature against a pinned root
  and returns the facts and a handle; `entitlement` writes a record whose account, product,
  expiry and environment come from a verified handle. The procedure chooses only the policy:
  which entitlement, and whether to grant or revoke.
- **D13(c) holds:** no capability kind changes roles, ownership, rules or grants. Those stay
  direct, attributed writes. A document-store capability, when one exists, stays bound to the
  caller's token (§2.1), so token pass-through remains the rule for reading and writing documents.
- **D12 is the install gate:** a procedure ships with tests, run at install against the
  platform's mocks (the test supplies the facts; the platform fixes their shape), and one whose
  tests fail is not installed.
- **Parsing:** source is parsed at install (capped at 8 KB) and when an instance first loads an
  installed version, never from a request. Runs are fuel-metered, with no clock, random source or
  network unless a capability grants one.

Board: #4842.

---

## D31
**Avoid shared hosts. A production host has a Firebase project of its own, or is its project's
only backend. A host shares an app's project only for low-risk or development use, and then runs
as a service account of its own.** *(2026-12-06, owner)*

- **Why:** sharing (#4845, 0.6.0) came from Blaze billing's limit on projects, not from a good
  design (owner: "a dodgy practice"). A shared host's separation from the app is enforced only by
  code. The project's user pool, runtime service account and logs are shared, so a code-execution
  bug in the host (0.7.0's B1 was one) would hold credentials for the app's whole project, and
  `/signin` there can sign in as any account in the app's pool.
- **Its project's only backend is not sharing.** When an app's clients use only Auth and the host,
  the host is simply that project's host, and nothing else runs there to share with.
- **When sharing is really needed:** the host runs as its own service account, limited to its own
  database and bucket (0.6.0 review M5b, made a requirement rather than declined). That isn't built,
  so the provisioner refuses a new shared host until it is (#4906). Shared mode gets no other new
  features.
- **The one shared host, a consumer app's, moves.** Its project holds only that app, so the host
  becomes its project's own host (#4905): the data moves to the
  default database and bucket, and the functions to the default codebase. The users stay in the
  same pool. The platform first needs a platform-only deploy that leaves the app's Hosting alone.
- **Lands in:** this repo (provisioner, deploy, BETA.md "Sharing a project with an app").

Board: #4905, #4906.

## D32
**Link previews: a manifest names a page route and the stored procedure that describes it, and the
platform writes the tags.** *(2026-12-07, owner)*

- **What:** `previews: { "/play": { "procedure": "<ns:name>" } }`. A host's Hosting rewrites the
  route to the `preview` function, which answers the site's own `index.html` with Open Graph tags,
  so a link pasted into Messages or Slack shows what it points at (crawlers run no JavaScript).
  First use: a podcast app's shared episodes (#4937).
- **Generic, not podcast code (D28):** which query parameters mean what, and "from 12:34", are the
  app's, in its manifest, approved like any code. It also gives the blog a way to declare its own
  previews later, instead of the core code that writes them in `prefetch` today.
- **The procedure** is the app's ajs (D30), called as the public caller with `{ path, query }`
  (query values as text), returning `{ title, description?, image? }`. It must admit `public` and
  may hold only `outbound` capabilities: a page view reads and never writes (D10, D23: SSR is
  public by construction).
- **Feeds are read by the host.** `feedItem`, a new atom of the `outbound` kind, reads through the
  capability with every check `/outbound` makes (the access rules for the caller, the refuse list,
  the host pin, the per-host limit, the size cap) and parses with a host scanner, as markdown is a
  host capability in D23. So a feed `/outbound` won't read, a preview won't either: an app's
  private-feed rule is its refuse list.
- **The platform writes the page:** the site's own `/` from `https://<SITE_HOST>/` (configured,
  never taken from the request; `/` because Hosting's `cleanUrls` redirects `/index.html`), every
  value escaped, the image https only, og:url from SITE_HOST plus the request's path and query.
  Anything short of a preview is the plain page: never an error page, never a redirect. The page
  read carries a marker the function refuses, so a site that sends `/` to it cannot make it call
  itself.
- **No record of what was previewed:** the request log is excluded at the project's sink, as
  `/outbound`'s is, and the code logs the route and procedure, never the query.
- **A route is not approved on its own.** It names a procedure that is approved by content and
  that anyone can already call through `/run`, so it adds nothing that procedure couldn't already
  do. Two installed manifests claiming one route serve neither.
- **Exposure:** anyone can make the host read a public feed by crafting a link. That is what an
  app's public `/feed` already allows, under the same per-host limit, plus a feed cache and per-URL
  CDN caching.
- **Lands in:** this repo (`functions/src/preview/`, `feedItem` in `procedures/atoms.ts`, BETA.md
  "Link previews"). The app's manifest and its Hosting rewrite are the app's.

Board: #4937.

## D33
**A signed-in device signs in another by QR code (pairing), and a person can end every session of
their account.** *(2026-12-07, owner, given in the podcast app's session and relayed)*

- **What:** `POST /signin` gains `pair`, `inspect`, `approve` and `redeem`: the new device asks
  and shows a QR (a link carrying `key`) and an eight-character code; a signed-in device inspects
  (which browser, when) and approves; the new device, polling with a `redeem` secret only it holds,
  gets a custom token for the approver's account, once. And `end-all` ends every session of the
  caller's account. First use: the podcast app's Cloud sign-in (owner: "Go to the website. Tap sign
  in. Shows a QR code. Use it on your phone and it signs into the site for you.").
- **The secrets:** `key` (256 bits) and the code (40 bits, Crockford base32) approve; `redeem`
  (256 bits) redeems and never leaves the requester, so seeing the QR is not enough. Hashes only;
  180 seconds; single use at each step. Wrong codes count against the approver's account, ten an
  hour. Pairing is off unless the host names its QR page (`SIGNIN_PAIR_PAGE`).
- **A person, never an agent:** inspect, approve and end-all refuse a capability token (§6, the
  token endpoint). Approving with one would turn a scoped token into a whole session.
- **Phishing is the residual risk,** as in every QR sign-in (WhatsApp Web): a hostile site relays a
  real QR and hopes for an approval. The defence is the app's approve screen (the requester's device
  and time, a plain warning, a deliberate tap). The platform shows the device coarsely ("Safari on
  macOS") and keeps no user agent or address; it has no location to offer.
- **No platform device accounts.** An app with no account yet keeps its data on the device (the
  owner: "we can live entirely off local storage"); its first account comes from Firebase's own
  email-link sign-in, and email addresses reach accounts only verified. The platform's own `send` /
  `verify` codes (#4840) stay for hosts that use them.
- **Ending one device** (a device claim in each token, checked when roles resolve) is phase 2.
- **Owner's decisions after the 0.8.0 review** (2026-12-08): an account holding a role on the host
  can't approve a pairing (its role would go with the session, and a phishing site can show a
  genuine QR); `end-all` also ends approved pairings not yet redeemed; and every token the platform
  mints carries a `tosijs_minted_at` claim, `end-all` (and account deletion, and an email takeover)
  records when it ran, and a token minted, or a pairing approved, before that is refused. That
  closes the hour a custom token stays exchangeable after its sessions are revoked, the part
  revocation alone couldn't reach. Role resolution reads the record through a 10 s cache, so another
  instance may honour an older token that long; pairing approval and redeem read it fresh. The
  record is per host (D31 keeps production hosts to one per project).
- **Lands in:** this repo (`functions/src/pairing.ts`, `/signin`, the identity port's `tokenFor`
  and `endSessions`, BETA.md §5d). The app's pages and screens are the app's.

Board: #4840.

## D34
**A person is not a sign-in: a sign-in is one of a person's ways in, and what a person has
(authority on the host, each app's records) are separate holdings, each removed on its own.**
*(2026-12-08, owner)*

- **The mistake it corrects:** the platform took the Firebase uid to be the person and their
  account at once. A site owner who also used the podcast app couldn't delete their library (403):
  deleting it meant deleting the sign-in that carried the host's configurator role. 0.8.0 patched
  that case (#4982: a role holder's records go, the sign-in stays), on top of the mistake. Deleting
  the library still ends every session of the owner's sign-in, and deletion decides by asking
  whether the uid holds a role, an exception every new thing hung on a uid would need again.
  Google's accounts and IAM make the same mistake. That is why handing a Cloud project to someone
  else drags a person's addresses and data along or forces a shared login (owner: "it shows the
  seams in their design").
- **The words** (after Taligent's taxonomy, the owner's choice):
  - a **person** is the platform's record that some sign-ins and some holdings go together: a level
    of indirection between a sign-in and an "account", under an id the platform makes, never a
    sign-in's. It may be anonymous (owner: "A person can be anonymous or merely a level of
    indirection between a sign in and an 'account'"). It needs no name, address or other personal
    detail, and holds none itself: a person made by a purchase has none at all. Whatever
    identifies someone lives in their sign-ins and in apps' records, so deleting those leaves
    nothing about them behind.
  - a **sign-in** is a way a person proves who they are: a Firebase user (a Google sign-in, an email
    link), or a dev or guest identity on other hosts. It is one person's, and a person has as many
    as they like.
  - **holdings** are the things associated with a person: authority on the host (roles), each app's
    records, entitlements, purchase claims, the account token.
  - **"account" is not a platform entity.** It survives as an app's word for that app's holdings for
    a person (what App Review means by deleting an account), and as the manifest's `account` key,
    which declares that a collection's rows belong to people.
- **A person has many sign-ins; a sign-in has one person (person -< sign-in, one to many).** A
  person may hold authority and no app records (a WordPress admin who never writes a post), app
  records and no authority (nearly everyone), or both, and none implies another. Two people never
  share a sign-in: that is the shared login this exists to avoid.
- **Rows belong to a person.** The field a manifest's `account` names holds a person id. Rules
  (#4449) compare it to the caller's person, which a request finds from its sign-in (one lookup,
  cached briefly, as session ends are). A procedure sees the caller's person beside the sign-in.
- **Authority belongs to persons (person -< role).** A role document names persons, never a
  sign-in. Binding roles to sign-ins is Google Cloud's mistake: a person's grants scatter across
  their addresses, and handing over authority means handing over a credential. Role documents stay
  writable only by the owner (D4); no app can create, change or delete one. A person holding a
  role may approve a pairing once a paired sign-in carries no role (below, #5063).
- **A sign-in holds nothing; it is a way to act as its person.** Whoever adds a sign-in to a
  person can act as them, so person and sign-in records are written only by the platform's
  sign-in paths, never through `/doc` or by an app, and adding a sign-in to a person who holds a
  role needs what a move needs (below): one of their sign-ins proven within the last few minutes,
  the new one proven, and a record.
- **A paired sign-in carries the person's holdings and no role** (#5063; owner, 2026-12-09:
  "if you think that won't cause problems later sure"). Pairing makes a new sign-in at level
  `paired`, below every role's minimum (author and editor need at least `basic`). So a person
  holding a role may approve a pairing from any of their sign-ins, and a phishing site showing a
  genuine QR reaches the person's holdings and nothing of the host.
  - The approval needs no fresh proof, since the new sign-in reaches only what the approving
    session already reaches. It is recorded.
  - A paired sign-in can't add a sign-in or a passkey to its person, and can't be authorised for a
    role. Otherwise a phished pairing could add its own address (`basic`, reaching author and
    editor) or register the person's first passkey (reaching the strong roles).
  - D33's refusal goes only in the release that makes a pairing a new sign-in at `paired` (#5030,
    #5031). Until then a paired session is the approver's own uid and carries their roles. A
    device of an app's old binary paired after that may key its data by the new sign-in, which the
    migration rule above accepts.
- **A strong role is used only from sign-ins its person has authorised for it.** Part of each
  role's definition is whether a weak sign-in (any of the person's sign-ins not authorised for
  authority) may exercise it, and **the default is no** (owner, 2026-12-08). The owner's case: a
  forgotten throwaway address attached for listening, then taken over, must not reach the site.
  - **Adding a sign-in gives it the person's holdings,** and the roles that allow weak sign-ins,
    never the strong ones;
  - **authorising a sign-in for authority is a deliberate act:** a passkey (or, the first time,
    the strongest sign-in the person has), fresh, recorded. Withdrawing it is one step;
  - **the platform's roles:** author and editor allow weak sign-ins, so signing in by email link
    is still useful for writing; owner, configurator, developer and admin don't (admin reaches all
    the data). A host can make any role stricter, and loosen admin, never owner, configurator or
    developer. A new role, a host's or an app's, is strong until it says otherwise;
  - **a purchase sign-in is never authorised:** a signed purchase record proves a purchase, not
    who is presenting it, and a copied one works until it lapses. So a purchase attaches to the
    person's usual self and carries their holdings, and no strong role. Refusing to attach it to a
    person who holds a role would repeat the original mistake the other way round (owner: "I
    wouldn't be allowed to create an account ... associated with my usual email address");
  - levels still apply on top: an authorised sign-in must also be strong enough for the role;
  - this is not sign-in -< role: the grant is one, on the person, so a handover still moves it
    between persons, and losing a sign-in never loses the role (another is authorised).
- **Roles and acts can need a level of sign-in.** The person holds the role; a request acts with
  it only when the way it signed in is strong enough, so an inbox or a text message alone never
  administers a host. A level can be required by a role (every use of it), by a platform act
  (assigning roles, handing a host over, approving an install, adding a sign-in to a role holder),
  or by a manifest's access rule or procedure, approved with the rest of the manifest. Owner: "I
  might not be allowed to assign new privileges if I sign in via phone sms loop but only full 2FA
  passkey." This is the one thing binding roles to sign-ins half gets right (an admin grant on a
  work account with a second factor; owner: "kind of, but not really"), without scattering a
  person's grants across their addresses. The levels, weakest first:
  1. **paired:** a sign-in made by another device's approval (D33, #5063);
  2. **basic:** one thing proven: an inbox (Firebase's email link or password, which its token
     doesn't tell apart, or the platform's emailed code) or a phone (a text message);
  3. **provider:** an identity provider (Google, Apple, Microsoft, GitHub), a basic sign-in with a
     text message as its second factor, or an App Store purchase the platform verified (owner: "it's
     either coming from Apple or Google who aren't exactly incompetent"). A purchase is a sign-in:
     the platform makes a sign-in for it, and the same purchase on another device (a restore)
     reaches the same person. No App Attest for iOS (owner: "Apple pretty much has its ecosystem
     locked down"). A Google Play purchase's level is decided when Play Billing is built;
  4. **two-factor:** a second factor that isn't a text message (an authenticator app);
  5. **passkey:** a passkey the platform verified itself. It is the one level a relayed sign-in page
     can't use. Firebase can't see a passkey, so the platform runs that step.

  Separately, **fresh** means proven within the last few minutes, for the acts that change
  authority. A custom token the platform mints records how and when it was earned in claims of its
  own, as `tosijs_minted_at` does, since Firebase calls every one `custom`. A role the request
  can't act with is withheld, not lost, and no answer to that request mentions it (owner,
  2026-12-11: "Getting roles would be based on authentication strength ... if your
  authentication strength is weak it won't include roles that require strong authentication";
  D35). A refusal names a stronger sign-in (`requires: {level}`) only for an act the request's
  own roles already reach: an owner signed in with Google who assigns a role is told it needs a
  passkey. It never says that a stronger sign-in would bring a role. An app offers a stronger
  sign-in to anyone who wants one, without the platform confirming a role is behind it.
- **Answers never expose the rules:** D35. A refusal a privilege causes looks like any other
  refusal, and no answer says which account holds a role. Only a trusted caller (a role holder
  signed in at `two-factor` or better) is told which role or rule it was.
- **What a person owns is for the rules to say, not the platform.** Whether a post belongs to its
  author or to the site, or a library to a household, is a manifest's call: its `account`
  declaration, its access rules, its procedures. The platform has no opinion, and removes only
  holdings that are declared. Authority over the host comes only from role documents, made by the
  claim (D16) or the owner, never from an app.
- **An app removes its own holdings; it never deletes a person.** An app's "delete my account"
  removes that app's holdings for the person: its rows, entitlements and account token, with
  purchase claims released (keeping their refund memory). It touches no other app's records, no
  authority and no session. The person and their sign-ins go only when they hold nothing else (no
  role document names them, and no other app's declared holding remains); then their sessions end
  and the sessions-ended record is kept, as now. An app never deletes a sign-in on its own. #4982's
  role check becomes this general rule. Ending every session (`end-all`) is a security action, so it
  covers all of a person's sign-ins.
- **A sign-in stays with its person; moving one is suspect.** A sign-in has no person record until
  its person first holds something (a row, an entitlement, a claim or a role). So a person, signed
  in, can add a new sign-in by proving it (an email code, or a pairing approved from their own
  device) without moving anything. Removing one is allowed while another remains. Moving a sign-in
  that already has a person lets whoever holds it act as someone else, so the platform treats a
  move as an attack until shown otherwise:
  - never automatic: no joining by a matching email address, or by anything else;
  - refused when either person holds a role: authority changes only through role documents;
  - only with the sign-in proven within the last few minutes, while the person receiving it is
    signed in;
  - its sessions end, and the move is recorded.

  Joining two persons who both have data (the owner's two libraries) is a deliberate, recorded
  operation, not built yet. What becomes of their rows is for each app's rules.
- **Handing a host over moves authority only.** The role document comes to name the new owner, a
  person, approved by the current owner and recorded; the old owner is removed or stays as a second
  owner. The operator's recovery path (D16) finishes it when the old owner can't be reached. No
  sign-in, data, password or address changes hands, and nobody else's holdings are touched.
- **A purchase made before any sign-in** (#4975) makes a person whose one sign-in is the purchase,
  holding the claim. Other sign-ins (an email) are added later.
- **Migration:** each existing uid with holdings becomes a person with that one sign-in, under a
  fresh id; the rows naming the uid are rewritten, and each role document's sign-ins become their
  persons. Reusing the uid as the person id would let code that still compares against a uid pass
  for old persons and fail only for new ones. It is cheap now:
  loewald.com has no app records, and the podcast host has few. A breaking change for hosts, with a
  migration script: 0.9.0. An app's released binaries need not keep working through it, as long as
  their data migrates (owner, 2026-12-09: "You don't need to keep everything working as long as we
  can migrate"): the podcast app's 1.0 went to review on 0.8.0, and 1.1 moves its data.
- **Also decided** (owner, 2026-12-08, as proposed):
  - fresh person ids, with a migration (above);
  - an invitation (a role document naming a contact, as today) is accepted by the first sign-in
    that proves the address: the role document then names that sign-in's person, made if need be,
    and from then on the role goes with the person, not the address. Today any sign-in proving the
    address gets the role, on every request;
  - a person record is made when the person first holds something (above);
  - "an app", for holdings, is one installed manifest, and the account token and each purchase
    claim belong to one;
  - dev identities on the local host are persons, so tests exercise the model; rooms guests are
    not (they hold nothing);
  - a person may be anonymous, and Firebase's anonymous sign-in, which proves nothing but a
    device, is not a way into a person (D33: an app keeps its data on the device until a real
    sign-in or a purchase). Owner: "Agreed on personhood."
- **Open, with defaults** (sign-in levels; owner to confirm):
  - assigning or removing roles and handing a host over need **passkey**, fresh. So each host's
    owner registers a passkey before giving anyone a role;
  - owner, configurator and developer need **provider** or better (each can change rules, roles or
    the code a host serves); every other role, at least **basic**, so a paired sign-in carries none
    (#5063). A host can raise a requirement in its own
    configuration, never lower it below the platform's;
  - adding a sign-in to a role holder needs **fresh**; so does adding a passkey: a person's first
    at the best level they have, later ones by passkey. Lost passkeys are recovered by the
    operator's path (D16), which proves datastore access;
  - a purchase the host has recorded revoked (a refund, from the store's notifications) signs no
    one in.
- **Lands in:** this repo (the person and sign-in records and their lookup, role documents naming
  persons, the claim ceremony, role resolution and sign-in levels, account deletion, entitlements,
  purchase claims,
  the account token, `end-all` across a person's sign-ins, the manifest's `account` field, BETA.md
  §5d). An app's rows change only by the migration; an app whose
  procedures compare a row to the caller's uid moves to the person id.

Board: #5007, #4982, #4975, #4449.

---

## D35
**A failed request tells an untrusted caller as little as possible: one answer per endpoint,
whatever went wrong. Only a trusted caller is told roles, rules, configuration or internal
errors.** *(2026-12-09, owner; amended 2026-12-10, owner: a trusted caller's errors; 2026-12-11,
owner: roles follow sign-in strength)*

- **The owner's words:** "the key principle is not to expose our security rules to someone who
  is violating them"; "In general an untrusted caller should get as little information about a
  failed request as possible. They shouldn't be able to tell if they crashed something or were
  violating access rules or the thing doesn't exist"; "I think we could explicitly relax this rule
  for some collections."
- **Untrusted means unsigned.** A signed-in caller isn't untrusted (owner, 2026-12-09).
- **An untrusted caller's legitimate request gets its legitimate answer.** If the public may list
  songs, a query for a song named foo that finds none says so: that is a legit call and a legit
  response (owner).
- **An untrusted caller's failed request gets one answer per endpoint, whatever went wrong:** the
  input malformed or hostile, the rules refusing, or the platform failing. It is a generic error or
  not-found, the same status, code and message every time. A string that looks like SQL injection
  gets that answer, never "that is illegal SQL injection" (owner). `/doc`'s 404 for missing and
  forbidden alike is the model.
- **A signed-in caller gets the stable code and what it can act on:** an expired code, a limit it
  can meet, a field to fix in its own data. A failure of the platform's own is a bare 500. A
  refusal is the endpoint's ordinary refusal: one a privilege causes looks like any other, since a
  distinct answer would tell a client holding a stolen session which accounts are privileged.
- **Never in an answer, unless the caller is trusted (below):**
  - a role, or which account holds one;
  - which rule refused;
  - whether an address has an account;
  - the host's configuration;
  - an internal error.

  An app's strings are public, and a role named in one points at the privileged account.
- **A trusted caller gets useful errors** (owner, 2026-12-10: "it's fine to give information to a
  trusted user who is signed in. The problem was always telling random people stuff about our
  internals and security"). Trusted takes both:
  - **a role on the host.** A strong sign-in proves who someone is, not that the host trusts them;
  - **a sign-in at D34's `two-factor` or `passkey`** ("2FA or better"). A text message as the
    second factor isn't enough, and nor is a Google sign-in alone.

  A trusted caller's error may say which rule refused, which role the request needs, what the
  host's configuration lacks, and what failed inside. It still never says who holds a role or
  whether an address has an account: those are about other people. This decides only what an
  error says, never what a role may do. Nobody is trusted until the platform can see sign-in
  levels (#5030).
- **The detail goes to the server's log** and the owner's own tools. An answer carries it only to
  a trusted caller.
- **The documentation still describes the rules.** Only the answers to a caller stay quiet.
- **Relaxing it is explicit, per collection.** A collection's config or manifest may say that an
  unsigned caller sees what a signed-in one would, e.g. a public form's validation problems. The
  never-list above doesn't relax. The field's name and shape come with the work.
- **Rate limits** keep their 429 and `Retry-After`, so a client can back off, but state no numbers.
- **It replaces** errors.ts's earlier policy, that refusals after authorization are specific
  because "the information is theirs".
- **Status:**
  - Done in 0.8.2: in `/signin`, `/run`, `/install`, the token mint and `cachedQuery`, a refusal
    or failure names no role or configuration and passes on no internal error.
  - Done for 0.9.0 (#5064, #5065):
    - `/doc`, `/docs`, `/blob`, `/outbound`, `/run` and `/signin` give an unsigned caller one
      answer for every failure: the platform's 404 not-found. `/signin`'s must stay a 404 or a
      410, because the podcast app's 1.0 build stops polling a pairing only on those.
    - A public procedure's own error message, which the app's author writes, goes to the log
      and not to an unsigned caller.
    - `/preview`'s callers are all unsigned, so every failure there is one 503 with
      `Retry-After`, and it no longer names `SITE_HOST`.
    - `/outbound` no longer tells a signed-in caller which rule refused a URL.
    - `/signin`'s 429s no longer state their limits.
    - Not covered by the one answer: a body the host's parser refuses, the 403 for a method an
      endpoint doesn't take, and the 405s from `/outbound` and `/preview`, which the deploy
      check reads.
  - Done for 0.9.0 (#5069): the privilege-shaped answers, behind one trusted check (`isTrusted`),
    which says no until #5030 can see sign-in levels.
    - `/doc`, `/docs`, `/blob` and `/esm` answer a refused admin, developer or owner the 404
      everyone gets, not a 403 with the rule's own refusal text, a DELETE of a missing document
      included.
    - `GET /user` returns the caller's own name, roles and account token, never its role
      document's co-holders or their addresses.
    - `/hello` says only whether the caller signed in. It returned the caller's role record and
      echoed the request's headers.
    - `/gen` answers "generation failed" for a missing key and a provider's error alike, and
      names no secret.
    - A pairing `inspect` or `approve` with a key or code that isn't waiting gives a role holder
      the answer anyone gets.
    - `/room`'s 429 no longer states its limit.
  - Not yet, 0.9.0: the relaxation (#5066).
  - **The stolen-session reasoning is met once roles follow sign-in strength** (#5030 sees levels,
    #5037 withholds; owner, 2026-12-11: "Getting roles would be based on authentication strength.
    Or another way to look at it is if your authentication strength is weak it won't include
    roles that require strong authentication"). A role the request's sign-in is too weak for
    appears in no answer to it: `GET /user` doesn't list it, a refusal is the ordinary one, a role
    mint refuses as it does for someone without the role, and the request isn't trusted. So a
    stolen weak session learns nothing of the person's authority, and a stolen strong session can
    use the role, so naming it tells it nothing new. Until then every session of a role holder
    carries its roles, so `GET /user`, a role mint, a pairing the client started itself (D33's
    refusal, until #5063) and `/claim`'s `granted` still tell a stolen session the account is
    privileged.
  - **A caller's own information is allowed** (owner, 2026-12-09), and its own means the roles
    this request can act with (D34). `GET /user` keeps returning them, which the blog's admin
    screens read. Co-holders' `userIds` and `contacts` on a shared role document are never
    returned (#5069). D34's `requires: {level}` follows the same rule: it names a stronger sign-in
    only for an act the request's own roles already reach.
- **Lands in:** this repo: the first part in 0.8.2, the rest in 0.9.0.

Board: #5061.

## D36
**Anyone may send a collection a report it can't read back: an add-only grant, and a private link
that reads one report and its replies.** *(2026-12-20, owner; first use the support form)*

- **What:** a manifest grant gains `create`. The caller may add a row and do nothing else: no read,
  list, replace or delete, whatever else the grant says. The host makes the id. The answer is that
  it was received, plus a reference code, and never the row. `accept` bounds the fields and their
  lengths. The host stamps the time and keeps nothing about the sender (no uid, address or browser)
  unless the manifest asks for it.
- **The private link:** a collection may declare `receipt`. The answer then carries a 256-bit
  secret, shown once, as a link with the secret after the `#` so it never reaches a server log or
  a Referer header. Whoever holds the link may read that one row and its replies, add a reply, and
  delete the row. The host keeps only the secret's hash. Losing the link loses the thread, and the
  page says so.
- **Contact details are optional.** The sender may add an email address or phone number, to be
  told when there's a reply. A signed-in sender's report belongs to their account instead, and they
  read replies in the app.
- **Retention is declared:** the collection states how long rows are kept, and the host deletes
  them on time (row expiry, #5242: a TTL policy plus a sweep). The support form keeps a report 90
  days after it's dealt with (owner, 2026-12-20); one never dealt with goes 90 days after its last
  reply. The privacy notice states the same number.
- **Abuse:** rate limits per sender address and per collection, with a refusal that says only "try
  again later". The address is used only for counting: hashed, short-lived, never stored with the
  row. Per instance until #3796. A honeypot field, no CAPTCHA.
- **Who reads:** the host's owner, or a role the manifest names, through an ordinary grant: list,
  read, reply, mark dealt with, delete.
- **Why:** a site's visitors have no account, and a mail address on the site is worse for them and
  for us. Keeping less is the defence. A report that needs no contact details holds little
  personal data. Under GDPR Art. 11, a controller that can't identify the sender needn't collect
  more to answer access requests; the link page offers reading and deletion to whoever holds it.
  Free text, screenshots and the sender's address can still be personal data, which is why the
  address stays out of the row and retention is short.
- **The notice, not consent:** handling a report is legitimate interest. The form's required box
  acknowledges the notice and is not consent: consent to an optional purpose can't be a condition
  of sending (Art. 7(4)). The wording still gets a legal review before the form launches.
- **Lands in:** this repo, 0.10.0 (after 0.9.0's persons work).

Board: #5129, #5622.
