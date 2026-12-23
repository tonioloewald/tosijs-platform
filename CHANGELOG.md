<!--{"pin": "bottom", "order": 1}-->

# Changelog

## Unreleased: 0.9.0

**A person is not a sign-in** (D34, #5007). The platform took a Firebase uid to
be the person, so a site's owner couldn't delete their library in an app on the
same host, and one person who signed in two ways had two libraries. Now roles,
rows, purchases and account tokens belong to a person, and a sign-in is a way
to act as one. **Breaking for hosts: the stored records need a migration, below.**

- **Roles name persons** (#5032). A role document lists `persons`, not
  `userIds`. One that names an address and nobody is an invitation: the first
  sign-in that proves the address accepts it, once, and from then on the
  address alone grants nothing.
- **Rows belong to persons** (#5033).
  - In a rule's `principal` and a derive's `field`, `"uid"` is now the older
    spelling of `"person"`, so an installed manifest needs no new version for it.
  - The field a collection's `account` names is filled by the host with the
    writer's person. Naming anyone else is refused, and it never changes.
  - `<collection>/@me` is the document whose id is the caller's person's, on
    `/doc` and in `/docs` batches. In a collection whose rules pin ids to the
    caller, the caller's own uid means the same, so apps built before this keep
    working.
- **Purchases belong to persons** (#5033). Entitlement rows are
  `<collection>/<person>_<entitlement>` and say `person`, not `uid`. The account
  token is one per person and app: `GET /user?app=<name>`. Without `app` there
  is none. Procedures get `caller: { uid, person, roles }`.
- **A paired device is a sign-in of its own** (D33, #5063). It reaches what its
  person holds and carries no role, so someone who holds a role may approve one
  now. A paired device can't approve another. `end-all` covers every way the
  person signs in.
- **People can manage how they sign in** (#5035): `/signin` adds an email address
  to the account you are signed in to (`send` and `verify` with `link: true`),
  lists your sign-ins, removes one (`unlink`), and says which may use strong
  roles (`authorise`, `withdraw`). An address that is someone else's is refused,
  never joined or moved. BETA.md §5d.
  - The identity port has an optional `describe(uid)`; without it these four
    answer 404.
  - An account made for an address nobody proved, once the address's holder
    signs in, loses the devices paired to it. If its maker had proved an address
    of their own, they keep their data under that one.
- **"Delete my account" removes one app's data** (#5034): `delete-account` takes
  `app`, which may be left out on a host where one app keeps accounts. The
  person, their sign-ins and their sessions go too when they hold nothing else
  there. Someone who uses another app on the host, or holds a role, keeps those
  and stays signed in.
- **Roles follow how strongly someone signed in** (#5030, #5037). Owner,
  configurator and developer need Google, Apple, Microsoft or GitHub; an email
  link is enough for writing. Those three and admin also need a sign-in the
  person has authorised, which their only one is by itself. A role a sign-in is
  too weak for is withheld and not mentioned.
  - Changing who holds a role needs a sign-in from the last five minutes.
  - A host can ask for more: `ROLE_LEVELS`, `STRONG_ROLES`, `WEAK_ROLES`,
    `ACT_LEVELS` (BETA.md §2).
  - A token approved in the browser carries only roles the approving session
    could use.
- **`field=value` paths keep the whole value.** It was cut at a second `=`, so
  `song/name=Yesterday=1` found "Yesterday", a write to it landed there, and
  nothing named `E=mc2` could be found. Every store had it.
- **Tables in blog posts** have room around their cells, shaded alternate rows
  and a coloured header, in light and dark. A wide one scrolls by itself.
- **For code that uses the library:** `UserRoles.userIds` is gone. Set
  `principal: { uid }` for who wrote, and `person` for whose rows they reach.
  The identity port's `tokenFor` is replaced by `pairDevice`.

### Upgrading a host

`scripts/migrate-persons.js` moves the stored records. Each step is a dry run
until you add `--apply` (and `--production` for this repo's own host). It
prints counts, not whose anything is.

1. **`bun run backup`.** The last step deletes, and this is the way back.
2. **`bun scripts/migrate-persons.js --alias <alias> --apply`.** It only adds and
   copies, so the code now running goes on working. The exception is a row that
   names somebody in a field other than its id: it changes in place and stops
   matching until the deploy. The dry run says how many there are.
3. **`bun scripts/seed-registry.js --alias <alias> --apply`,** for a host that
   serves the platform's rules from the registry: the role schema names persons.
4. **`bun run deploy`, straight after.** It refuses a host that isn't migrated.
5. **Run step 2 again.** It carries over what the old code wrote in between.
6. **When the deployed host checks out,** run it with `--finish --apply`. That
   removes `userIds`, `uid` and the documents that were copied. Don't leave it
   undone: an old copy is somebody's data that deleting their account no longer
   finds. Until this step, going back is deploying the previous version.

- **An app with entitlements** needs a manifest version whose rules on that
  collection compare `person`: `{"field": "person", "op": "eq", "principal":
  "person"}`. The dry run names the collections.
- **Who signs in how:** check that each owner, configurator and developer signs
  in with Google, Apple, Microsoft or GitHub before you deploy. One who uses an
  email link or a password keeps the role and can't use it until they do. A
  sign-in by any other provider uses no role here.
- **Sandbox scripts** (`sandbox-token.js` and what uses it) sign their test
  people in at that level, which takes one IAM grant on the sandbox. The script
  prints the command when it is missing.
- **Sessions carry on.** One started by an emailed code or a pairing before the
  upgrade counts as paired: it keeps what its person holds, and has no role
  until they sign in again.

## 0.8.2 — 2026-12-09

**Refusals and failures in five endpoints no longer expose the rules** (D35,
#5061). The owner: "the key principle is not to expose our security rules to
someone who is violating them". In `/signin`, `/run`, `/install`, the token
mint and `cachedQuery`, a refusal or failure no longer names a role, says who
holds one, names the host's configuration or passes on an internal error.
Which it was goes to the server's log.

**Affected releases:** the answers this closes disclosed since `/run`'s role
list in 0.7.0, the pairing roles and `kept: ["roles"]` in 0.8.0, and
`cachedQuery`'s egress and fetch errors since 0.4.0.

**Not in this patch** (D35's Status lists them):
- other answers still differ by privilege, or describe the host: `GET /user`
  returns the caller's roles and its role document's co-holders; `/doc`,
  `/docs`, `/blob` and `/esm` answer a privileged caller 403 where others get
  404; `/hello`, `/claim`, `/gen` and `/preview` say more than they should; and
  429s state their limits;
- D35's single answer for every failure of an unsigned caller's request.

All of these are 0.9.0 work (#5064, #5065, #5066, #5069).

### Upgrading a host

- **Action:** deploy (`bun run backup`, then `bun run deploy`). Nothing to
  configure. No status code a client switches on changes except `/run`'s 403,
  which becomes the 404 below; the rest is wording, and nothing should switch
  on a `message`.
- **Why a patch, with one status change:** each change closes a disclosure,
  and the one client that calls `/run` treats any refusal as an ordinary
  failure. A client that switched on `/run`'s 403 now sees 404, the answer it
  already handled for a procedure that isn't installed.
- **`/signin` `delete-account` answers `{ deleted: true }` for every
  account.** An account holding a role still keeps its role and sign-in, but
  the answer no longer says so (`kept: ["roles"]` is gone). Its sessions end
  either way, so an app signs out as after any deletion.
- **Approving or inspecting a pairing as an account holding a role** gets the
  same `403 forbidden` as an agent's token does, without naming the roles.
- **`/run`: a procedure whose `invoke` doesn't admit the caller answers 404**,
  exactly as one that isn't installed, instead of a 403 listing the roles that
  may call it. A procedure that can't run (its capabilities not as approved, or
  it doesn't compile) answers 500 without the reason.
- **Set-up refusals name no configuration:** `/signin`'s answers for email
  sign-in, pairing, account deletion and ending sessions when they are off say
  "not available on this host". The reason (`no EMAIL_SENDER`, `no
  SIGNIN_PAIR_PAGE`…) is in the server's log.
- **`/install` and the token mint don't name roles:** "this sign-in can't
  install on this host", "a token from this sign-in can't carry …".
  `cachedQuery` says "that URL can't be fetched" or "the URL could not be
  reached", or "the response could not be read", with the egress rule or the
  error in the log.

## 0.8.1 — 2026-12-08

A patch for one failure mode: **a document too big for Firestore now fails
gracefully, on every store.** Firestore refuses a document over 1 MiB, and any
one string (or bytes value) over 1,048,487 bytes. Before this nothing checked
first: the write reached Firestore and the caller saw a 500, while SQLite and
memory stored any size, so a test or a local host passed what production
refused (#5052).

### Upgrading a host

- **Action:** deploy (`bun run backup`, then `bun run deploy`). Nothing to
  configure.
- **`/doc` and `/docs` answer 413 `too-large`** for such a write, naming the
  limit (and, for a `POST` or `PUT`, the size), and nothing in the request
  lands. A `PATCH`'s refusal never states the merged size, which includes
  stored fields the writer may not be able to read. That is not a secrecy
  promise: as with any size limit, someone who probes can still work the size
  out from which writes are accepted and which are refused. The size is what would
  be stored, stamps and all, counted by Firestore's storage-size rules: a
  `PATCH` counts the stored document it merges into, and a sequenced commit
  counts its `_seq`.
- **Breaking, for local hosts only: SQLite and memory stores refuse the same
  documents** (the local host, `serve:local`, and the tests). A write over the
  limit that a local-only host used to store is now refused; documents it
  already holds can still be read. `import:local` skips such a document and
  lists it, instead of storing it: decoding a backup can make a value bigger
  than Firestore stored it (bytes become base64). It ships in a patch because it refuses only
  what Firestore always refused: no production host changes behaviour except a
  500 becoming a 413, and a local host that stored such a document had already
  diverged from the production it stands in for.
- **`cachedQuery` answers a response too big to cache uncached,** instead of
  failing it with a misleading "not valid JSON". Under 1 MB of JSON can be over
  1 MiB stored, because a short number takes 8 bytes.

### The npm package

No change to its exports or to `WriteOutcome`: the size check runs where the
host commits, not in the pipeline, so the published rejection reasons are the
same as 0.8.0's.

## 0.8.0 — 2026-12-08

Apps can sign people in and out the way phones expect: **QR pairing** signs a
website in from a phone that is already signed in (D33), the sign-in email
carries a link as well as the code, and an account can be **deleted from inside
the app** (App Review 5.1.1(v)). A manifest can give a page route a **link
preview** that its own stored procedure describes (D32). And an install link
alone no longer shows what it would install.

### Upgrading a host

- **Action:** deploy (`bun run backup`, then `bun run deploy`).
- **A new public function, `preview`** (D32). Every host gets it; it answers
  only routes a manifest declares, and 503 without `SITE_HOST`. Its request log
  is excluded at the project's `_Default` sink by the predeploy hook, beside
  `outbound`'s, so gcloud must be signed in as a project owner.
- **`end-all` and `delete-account` are live on every host,** with no setting:
  any signed-in person can end all their sessions, or delete their account
  (one holding a role keeps its role and sign-in). Pairing needs `SIGNIN_PAIR_PAGE`, the
  sign-in link `SIGNIN_LINK_PAGE`.
- **Sign-in codes last five minutes,** not ten: an app that says "10 minutes"
  should change its copy.
- **`outbound`, `run` and `preview` run with 1 GiB and at most 16 requests at
  once**, for a whole feed's worst case: a cost change for hosts that use them.
- **A host whose Hosting is its app's (`HOST_SITE=none`):** `claim.js` and
  `install-manifest.js` now send people to the functions' address
  (`…cloudfunctions.net`), which must be in Authentication > Settings >
  Authorized domains for Google sign-in to work there (#4848).
- **A manifest field the host doesn't know is now refused** (0.8.0 review F4).
  Every manifest that installs today uses known fields; a misspelled one that
  used to be ignored will now say so.
- **The `/feed` header rule** (below) takes effect with a Hosting deploy.

### Security

All are in the platform's host code (`functions/`, `firebase.json`), not in the
npm package; a host is fixed by deploying. Advisory: GHSA-5482-6h7g-ggw9 (DNS
rebinding); the others are recorded here.

- **Server-side fetches of a caller's URL connect to the address that was
  checked (#4881).** `/outbound` and `/cachedQuery` resolved a name to check it
  was public, then `fetch` resolved it again to connect, so a name answering
  public, then private (DNS rebinding) could reach loopback or the private
  network. Each hop now connects through `http(s).request` with a lookup pinned
  to the checked address; TLS still verifies the certificate against the name.
  Affected: 0.4.0 to 0.7.0 (`/cachedQuery`, for a caller with a role); 0.7.0
  (`/outbound`). **Action:** deploy functions.
- **An install link alone showed what it would install.** The approval page
  showed every procedure's source, collection rule and capability (bundle id,
  Apple ID) to anyone holding the link, and links get forwarded, synced and
  unfurled. Until a configurator signs in it now shows only the library's name,
  version and confirmation code; the details come from a configurator-only
  `details` action, and the review pack needs a configurator's ID token too.
  Affected: 0.4.0 to 0.7.0. **Action:** deploy functions.
- **A storage area's `_id` rule could be bypassed on `/blob` (#4888).** A read
  rule with an `_id` leaf (`neq`, `absent`) passed any row reaching it without
  an address, and `/blob` judged a file's metadata without one, so `_id neq
  private` hid a row on `/doc` but still signed its file's read (and `_id eq`
  refused bytes it should have served). Affected: 0.3.0 to 0.7.0, a storage
  area whose read rule uses an `_id` leaf. **Action:** deploy functions.
- **A parked upgrade of a revoked library served the revoked version again
  (#4898).** Re-posting a manifest that needed approval to a revoked grant set
  it to `pending`, which is served, with nothing approved. It now stays revoked
  until the upgrade is approved. Affected: 0.2.0 to 0.7.0. **Action:** deploy
  functions.
- **Email sign-in's takeover of an unverified account left a window to re-link
  a provider (#4910).** The account is now disabled and its sessions revoked
  before it is stripped, the strip is checked once more, and it is enabled
  last. Each takeover logs one line (the uid and what was removed, never the
  address; #4914). Affected: 0.7.0. **Action:** deploy functions.
- **A `/feed` rewrite to `outbound` could be read cross-origin (#4893).**
  Hosting replaces a function's headers with its own, and the site-wide rule
  sends `Access-Control-Allow-Origin: *`. `firebase.json` now has a later
  `/feed` rule naming an origin no page has; an app with its own Hosting config
  must not send a wildcard for `/feed` either (BETA.md §5c). Affected: any 0.7.0
  host that added BETA §5c's `/feed` rewrite. **Action:** Hosting deploy, or
  the app's own header rule.

### The npm package

- `CollectionConfig` gains `derived`, the fields a transform fills:
  `runWritePipeline` checks the caller's content with them not required (their
  types still are) and the whole schema again after the transform (#4875).
  Additive: a config without it behaves as before.
- `decideRead` passes the metadata's `_path`, so an `_id` rule judges a file at
  its metadata address (#4888).
- No breaking change.

### Added

- **Link previews (D32, #4937).** A manifest's `previews` names a page route
  and a stored procedure that describes it; a host's Hosting rewrites the route
  to the new `preview` function, which answers the site's own page (its `/`,
  since `cleanUrls` redirects `/index.html`) with Open Graph tags (escaped,
  https images only, og:url from `SITE_HOST`). The page read carries a marker
  the function refuses, so a site that sends `/` to it can't make it loop.
  Anything short of a preview is the plain page. A preview's procedure must
  admit `public` and hold only `outbound` capabilities. Its request log is
  excluded at the sink, as `/outbound`'s is. A plain page whose reason may pass
  (a feed that didn't answer, a failed run) is cached for 30 seconds, not five
  minutes, and preview's own instances load the procedure engine as they start
  (#4960: the first preview of a cold instance took 4.3 s of its 6).
- **Pairing: sign in another device by QR code (D33).** `POST /signin`
  gains `pair`, `inspect`, `approve` and `redeem` (three minutes, single use,
  a `redeem` secret only the requesting page holds, wrong codes limited per
  approver) and `end-all` (every session of the caller's account, and any
  approved pairing not yet redeemed). A person's sign-in only: an agent's token
  can't approve or end sessions, and an account holding a role on the host
  can't approve a pairing (the role would go with the session). Every token the
  platform mints carries a `tosijs_minted_at` claim, and `end-all` records when
  it ran, so a token minted, or a pairing approved, before it can't start a
  session afterwards; another instance may honour an older token for up to 10
  seconds. Proving an email address that sits unverified on an account ends its
  earlier sessions the same way. The record is per host. Off unless the host
  sets `SIGNIN_PAIR_PAGE`.
- **Delete an account from inside the app (#4982; App Review 5.1.1(v)).**
  `POST /signin { action: "delete-account", confirm: true }` ends every
  session, deletes the account's rows in installed collections that declare
  the new `account` field and in entitlement collections, its account token
  and approved pairings, releases its purchase claims (keeping their refund
  memory), and deletes the account. A person's sign-in only; an account holding
  a role on the host keeps what gives the role (its role document and sign-in)
  and loses everything else: `{ deleted: true, kept: ["roles"] }`.
  Adding, changing or removing a collection's `account` in an upgrade waits for
  approval, since it changes what deletion removes.
- **A sign-in link (#4840).**
  With `SIGNIN_LINK_PAGE` set, the sign-in email also carries
  `<page>#email=…&code=…`: the same code, in the fragment, which the app's page
  sends to `verify`. Codes now last five minutes, not ten.
- **`feedItem` (D32):** a procedure holding an `outbound` capability reads a
  feed through it, with every check `/outbound` makes, and gets the show's and
  one item's title and image. Link previews and `/run` use it.
- **A decision's reason.** The approval page has an optional "Why" box (your
  notes, or a second reviewer's verdict, up to 20,000 characters), sent with
  Install or Deny and kept in the host's install log with the decision. A
  signed-in configurator's denial is logged now too; an anonymous one still
  stops the install and logs nothing, since proposing and denying need no
  credentials. The direct `POST /install` takes `reason` as well.
- **Install approval: the proposer explains, and a review pack goes to a second
  reviewer (#4921).** A procedure or capability may carry a `description`, shown
  on the approval page as the proposer's words, beside the platform's own
  statement of what that capability can do. Rewording it needs no approval.
  "Copy review pack" copies one Markdown document for another LLM or reviewer:
  the manifest, every procedure's source and description, the platform's rules,
  references and a review prompt, with the proposer's text fenced as data. Also
  at `GET /install?action=review&request=<id>` while the request is pending.
- **A host can be its app's backend in the app's project (#4905, D31).**
  `HOST_SITE=none` on its own (provisioner: `--profile platform --site none`)
  is a host that owns the project's database, bucket and codebase and leaves
  Hosting to the app: it deploys platform functions, rules and indexes, never a
  site, and binds no site function or secret.
- **Copy Link in the blog's post editor:** once a post is saved, its menu copies
  the post's address, published or not (an unpublished post isn't listed, but
  anyone with the link can read it).
- **The scaffolder checks gcloud** is installed and signed in, since every
  functions deploy needs it (#4911).

### Changed

- The App Store verifier's own dependencies (jsonwebtoken, jsrsasign,
  node-fetch) are pinned inside its tree with `overrides`, as the library
  itself is; with no lockfile they used to resolve afresh on every deploy (#4894).
- The provisioner refuses `--shared` for a new host (D31, #4906). Existing
  shared hosts re-provision and deploy as before.
- The provisioner refuses a flag it doesn't know, and `--help` prints its flags
  (it used to run a dry run for the default alias).
- The provisioner turns on email/password sign-in only for the platform's own
  test sandboxes (the full profile). A platform host's project, whose sign-in
  settings are its owner's, gets it only with `--test-password-signin` (#4905).
- The provisioner recognises a host converting from shared mode to owning its
  project, and its dry run reports instead of failing where a real run would
  first create the default bucket (#4905).
- `claim.js` and `install-manifest.js` send people to the functions' address
  on a host whose Hosting is its app's (#4848; see Upgrading a host).

### Fixed

- A collection's schema may require a field its `derive` fills (#4875). The
  schema was checked on the caller's content before the derive ran, so such a
  write was refused unless the caller sent the field itself. Now the derived
  fields aren't required of the caller (their types still are), and the whole
  schema is checked again after the derive.
- `/run` picks its status from what happened, not from the error's text, which
  a procedure's author writes (#4885). 503 (with Retry-After) only when a
  capability reports it could not finish; 400 only when the VM refused the
  input before spending fuel; any other failure is 422.
- `/outbound` judges a body on its first 4 KB and cancels a non-feed there,
  instead of reading up to `maxBytes` first, and its function gets 1 GiB and at
  most 16 requests at once, the memory for its worst case (20 MB each) (#4880).
  Takes effect on the next functions deploy.
- The provisioner created a project's default Storage bucket in `US` whatever
  the database's location (#4905). It now goes beside the `(default)` database
  (nam5 → US, eur3 → EU, a region → that region); `--bucket-location` must
  agree. A default bucket's location is permanent, so check an existing one.
- A compressed body that stalled or reset hung a server-side fetch past its
  timeout, and a cancelled one left its socket open (0.8.0 review F1).
- Link previews' feed scanner took quadratic time on a hostile feed, so one
  anonymous link could stall a preview instance for minutes; and its cache kept
  whole feeds in memory (0.8.0 review B1, F3). In no tagged release, but a host
  deploying main between 2026-12-07 (0d11c93) and 2026-12-08 (d213390) ran it.
  **Action:** deploy functions.

## 0.7.0 — 2026-12-06

A manifest can carry code: **stored procedures**, ajs run on tjs-lang's VM with
only the capabilities they declare, installed only when their own tests pass
(D30). The first use records App Store purchases as entitlements from Apple's
signed notifications, with purchases made before sign-in claimed by their buyer.
Hosts also gain public feed fetching (`outbound`) and email-code sign-in for
apps in a native shell. D31: avoid shared hosts.

### Upgrading a host

- **Action:** deploy (`bun run deploy`, after `bun run backup`).
- The deploy now also adds an exclusion for the `outbound` function's request
  log to the project's `_Default` log sink. It refuses to deploy if it can't.
  The account deploying needs `logging.sinks.update`, which owners have.
- Three new public functions: `outbound`, `signin` and `run`. A host on its
  own project deploys them, and a shared host gets them too (they are platform
  functions). The provisioner makes them publicly invocable like the others.
- Every functions deploy, by any path (`bun run deploy`, `initial-deploy`,
  `deploy-functions`, a plain `firebase deploy`), now runs
  `scripts/ensure-log-exclusion.js` as a predeploy hook. It makes the
  `outbound` log exclusion or refuses the deploy, so gcloud must be signed in
  as a project owner.

### The npm package

- `WritePipelineInput` gains an optional `path`, the document's address. An
  `_id` visibility rule reads the row's id from it, so a caller passing
  `guards` that compare `_id` must pass `path` too, or the write is refused as
  `forbidden`. Nothing else in the package's surface changed.

### Added

- **Stored procedures, and App Store purchases recorded as entitlements
  (#4842, D30).** A manifest's `procedures` are stored ajs, run on tjs-lang's
  VM (pinned 0.14.2) with only the capabilities they declare: no clock, random
  source, network or model. `POST /run/<namespace:name>` calls one.
  - **The install gate (D12):** each procedure ships with tests, run at install
    on the platform's mocks. A procedure whose tests fail is not installed.
  - **Approval:** a new or changed procedure on an upgrade waits for approval
    of exactly that content, as an added capability does.
  - **`appstore`** verifies notifications and signed transactions with Apple's
    own library (`@apple/app-store-server-library` 3.1.0) against Apple's G3
    root, pinned. **`entitlement`** writes one row per account and
    entitlement, from what Apple signed, in order of Apple's `signedDate`.
  - **`GET /user`** now includes `accountToken` for a signed-in caller: the
    UUID an app sets as StoreKit's `appAccountToken`.
  - **A purchase made before sign-in** (no token) is claimed by the first
    signed-in caller to post it: `entitlementClaim({ handle })` (#4871). Later
    notifications for the purchase follow the claim. A family member's shared
    transaction is always theirs to claim, never resolved by a token.
  - BETA.md "Stored procedures, and purchases from the App Store".
- **The `outbound` capability, enforced: public feeds for a host's site
  (#4841).** A manifest declares what may be fetched (`accept: ["rss",
  "atom"]`), how much and how often, and for whom.
  `GET /outbound?capability=<name>&url=<url>` then fetches one public URL. The
  answer is inert text with no CORS header, and only the site, same-origin,
  can read it.
  - Nothing is stored, and the function's request log is excluded at the
    project's `_Default` log sink (other sinks are not checked yet).
  - Both deployers exclude the function's request log, or refuse to deploy.
  - It's the first capability the host enforces. An `outbound` declaration
    without `accept` stays inert.
  - `refuse` (optional) names what is never fetched: hosts (and their
    subdomains), query parameter names containing a word, and path segments.
    A match is refused before fetching and on every redirect (#4872).
  - BETA.md "Read public feeds".
- **Sign-in with an emailed code, for apps in a native shell (#4840).**
  `POST /signin` with `{action: "send", email}`, then
  `{action: "verify", email, code}`, answers a custom token for
  `signInWithCustomToken`.
  - The code is six digits, good once for 10 minutes, with 5 tries and 5 codes
    an hour per address. Only hashes of codes are kept for checking; the
    `test` sender keeps each message, code included, in `system:outbox`,
    which backups leave out.
  - A new address gets a verified account. An unverified one is taken over by
    its proven holder.
  - It's off until the host names an email sender (`EMAIL_SENDER`). Only `test`
    exists so far: it keeps messages in `system:outbox` for
    `scripts/read-outbox.js`. The provider is chosen before sign-in ships.
  - BETA.md "Sign in inside a native app".
- **The id rule: one row per account, at its uid (#4790).** `_id` in a
  visibility rule is the document's own id, read from its address and never
  from a stored field. `{field: "_id", op: "eq", principal: "uid"}` with the
  owner rule pins each account's row at `<collection>/<uid>`, so nobody can
  create it first. It applies on `/doc`, `/docs` lists, batches and deltas,
  and the transactional path.
- The egress guard can be limited to some ports, with a timeout for each hop,
  and refuses URLs that carry credentials. `/cachedQuery` gets the
  credentials refusal too.

### Fixed

- A shared host could not deploy into a fresh project (#4855). The firebase CLI
  demands every secret the source declares, whatever `--only` leaves out, and
  0.6.0's provisioner made none for a platform host. Now:
  - a shared host's source binds only the platform's functions, so it declares
    no secrets and nothing lands in the app's Secret Manager;
  - a platform host on its own project gets the two placeholders again, as
    before 0.6.0.
- The provisioner enables `compute.googleapis.com`, which creates the default
  compute service account the functions run as. It waits up to three minutes
  for the Cloud Functions API to answer after enabling it, instead of failing
  on the 403 that follows.

## 0.6.0 — 2026-12-06

A host can run where its data must stay, and beside an app in that app's own
Firebase project. You choose the functions' region once, and everything
follows it (#4844). A host sharing an app's project gets its own database,
bucket and codebase (#4845). It can't reach the app's functions, data, rules,
claims or default resources by any route the two pre-tag reviews found. Every
script that writes to a host now checks that host's marker by one rule. Off-site
backups are encrypted, and `/cachedQuery` no longer trusts SHA-1.

### Upgrading a host

- **Action:** deploy functions (`bun run deploy`, after `bun run backup`).
  That is all an existing host needs: with no `HOST_*` settings, it stays where
  it is and owns its project as before.
- The `/cachedQuery` fix below takes effect only once functions are deployed.
- Scripts that write to a host now need its `system:host/identity` marker, with
  its alias, in the database they touch. Production is exempt. Hosts made by
  the provisioner carry one already.

### Added

- A host chooses its functions' region (#4844). `provision-sandbox.js
  --functions-region europe-west1` records `HOST_REGION` in the host's
  `functions/.env` file.
  - The functions deploy there, the client config points there, and every
    script finds the host there. Hosting's rewrites follow the functions.
  - A malformed region fails the deploy, and the provisioner refuses to move a
    host that already names a region.
  - Without it, the functions stay in us-central1, so existing hosts don't
    change.
  - A test fails if running code names us-central1 anywhere but the one
    default.
- A host can share a Firebase project with an app (#4845).
  `provision-sandbox.js --shared <name>` gives it its own named Firestore
  database, bucket and functions codebase, and no Hosting (or a second site).
  - `deploy.js` deploys it from a generated config naming only those and the
    platform's functions, so the app's rules, indexes and site are out of
    reach.
  - `deploy.js` and the provisioner run the same checks before any deploy.
    - No function of ours may already belong to another codebase in the
      region. The firebase CLI itself would silently take it over.
    - The database the deploy writes must carry this host's marker, naming
      its alias. `deploy.js` holds to this even under `--i-own-this-host`.
      The provisioner marks the host first and refuses a database marked for
      another one.
  - Every script that writes to a host checks that host's marker by the same
    rule. That covers claims, resets, migrations, seeding, URL signing and
    the test probes. No marker, or another alias's, is refused whatever the
    flags. `--i-own-this-host` overrides only a `consumer` marker. Resets
    run only on a platform sandbox. So a missing or misread `.env` can't
    fall back onto the app's resources.
  - The provisioner sets up a host that owns its project only if the
    project is already that host's or provably empty: no data, functions,
    Hosting release or stored files. Anything it can't check counts as a
    refusal.
  - The `.env` file is read with the firebase CLI's own grammar.
  - A shared host writes no `roles` claim on the project-wide user pool, and
    its storage rules trust none.
  - The adapters reach Firestore and Storage only through accessors that know
    which database and bucket are the host's.
  - Every script passes the alias it resolved, so one project can hold two
    hosts.
  - Its isolation from the app is in code, not IAM. It runs as the project's
    default compute service account, and provisioning grants that account
    Token Creator. A host-only service account is not built yet.
  - Checked on the sandbox, which now also holds a shared host in europe-west1
    beside its own. Each host's deploys left the other's functions, rules,
    indexes and data untouched. The claim and the first install worked on the
    shared host, which has no Hosting.

### Fixed

- `/cachedQuery` serves a cached answer only for the URL it was stored for,
  and keys its cache by SHA-256 of the URL instead of SHA-1. SHA-1 collisions
  can be made to order, and two URLs sharing a key were served each other's
  data. Answers cached under the old keys are fetched again once.
  - **Affected:** every release through 0.5.0, on hosts that deploy the site
    functions (`cachedQuery` is one). Platform-only hosts don't have it.
  - **Action:** deploy functions.

### Repository

- The off-site backup is sealed. The nightly archive and newly mirrored file
  blobs reach iCloud Drive and Google Drive as AES-256-GCM ciphertext
  (`*.tjse`, tosijs-encrypt 2.1's byte API), under a key kept in the login
  Keychain.
  - `bun run backup:key` makes the key, once. Keep a copy in a password
    manager, because the login Keychain doesn't sync between Macs.
  - With no key, the archive step fails rather than copy anything in the
    clear. `--plaintext` turns sealing off.
  - Every run, `bun run backup:check` opens the newest archive in each cloud.
  - `bun run backup:decrypt` opens archives and blob folders for a restore.
    On a new Mac, `--key-stdin` takes the key from the password manager.
  - Older plain archives are pruned on the usual schedule (#4835).
- `scripts/verify-rooms.ts` checks a running rooms host from outside the way
  a game uses it: guests, a room, a message each way through the socket, a
  refusal for a non-member, and the close. `deploy-rooms-host.ts --go` runs it
  after the health check, and a test runs it against an in-process host. The
  relay's connection-cap tests now try past each cap and wait for the
  refusal, so removing a cap or its release fails them (0.5.0 review).

## 0.5.0 — 2026-12-05

Rows relative to the caller: a visibility or write rule can compare a row to
who is asking, so each account reads and writes its own rows, enforced on
`/doc`, `/docs` and the transactional path alike (#4449). Every level of a
rule is now a closed set, refused at install and refused again when an
installed manifest is compiled. Four holes in published versions are closed
(below), the rate limit can no longer be dodged by naming another address,
and the rooms host gets per-member rates and connection caps.

### Upgrading a host

Run `bun run deploy` (functions changed; rules and hosting did not, but the
whole set is the safe path), after `bun run backup`.

- **Check installed manifests first.** A restricted `write` grant (any that is
  not `"ALL"`) used to refuse every write; it now governs writes, with no
  reinstall. And a grant, visibility rule or derive op that breaks this
  release's closed sets now admits nothing (a grant) or refuses every write
  (a derive op), and logs `install: …` naming the collection and role. List
  them with `GET /install` and read each manifest's `access` and `derive`
  against BETA.md "Write a manifest".
- `/docs?modifiedAfter=` needs `Z` or an offset on a time (a date alone is UTC).
- `serve:local` users sign in again at `/__dev/login` after a restart.
- The rooms host: redeploy it (`bun scripts/deploy-rooms-host.ts --go`) for
  the per-member rates, connection caps and room budgets.

### Security

All four are in the platform's host code (`functions/`), not in the npm
package, which has no endpoints; a host is fixed by deploying its functions.
Advisories: GHSA-48x5-j74w-4rv8, GHSA-cj73-mm2v-qwg6, GHSA-f95p-p9g8-rj9p and
GHSA-wp6r-3hfq-c5h3.

- **`GET /doc` confirmed that a document existed when its read rule refused
  the caller** (every published version, through 0.4.0). The handler spread
  the refusal into the response and answered 200 with just `{_path}` instead
  of the opaque 404, so anyone could probe for non-public pages (`blog:page`
  without the `public` tag) and modules, and since 0.4.0 a lookup by field
  (`blog:page/path=<slug>`) also named the hidden document's id. Nothing of its
  content was returned. **Action:** deploy functions.
- **A `since=` delta returned whole rows where the list grant projects
  fields** (0.2.0-beta.2 to 0.4.0). It kept the stored row instead of what the
  grant's filter returned, so fields a `project` (or a field map) hides went
  out in every delta. No shipped or known manifest combines a projection with
  `envelope.seq`. **Action:** deploy functions.
- **A capability token could create documents its method caveats leave out**
  (0.2.0-beta.2 to 0.4.0). A `/docs` write with no method is an upsert; the
  gate asked whether the token may `PUT`, and a create is a `POST`, which was
  never asked. So a token minted without `POST` created documents wherever its
  roles may write. Each write is now checked inside the commit for the method
  it resolves to. **Action:** deploy functions.
- **The rate limit counted an address the caller chose** (every version). It
  keyed on the leftmost `X-Forwarded-For` entry, which on a direct
  `cloudfunctions.net` call is whatever the caller sent, so a new made-up
  address per request bypassed the 100-a-minute limit on every endpoint
  (verified on the sandbox). It now counts the entry Google appends. A
  request counts as coming through a Hosting rewrite (whose header Firebase
  Hosting rewrites to client then edge, so the client is counted) only when
  that entry is a Hosting edge: one of Google's own addresses, not Google
  Cloud's, which is where every hosted request to loewald.com came from
  (`functions/src/hosting-edges.ts`; the list is vendored and refreshed from
  Google daily). Forging Hosting's headers from anywhere else counts the real
  address. An IPv6 client counts as its /64. (For part of 2026-12-05,
  loewald.com ran a shared ceiling per Hosting edge instead, which let one
  client get every visitor behind its edge refused; 0.5.0 review B1.)
  **Action:** deploy functions.

### Added

- **Row visibility relative to the caller** (#4449). A visibility rule can
  compare a row to the caller instead of a constant:
  `{"field": "owner", "op": "eq", "principal": "uid"}` keeps each account to
  its own rows, and `{"field": "readers", "op": "includes", "principal":
  "uid"}` limits a row to the people it names. Only `eq` and `includes` take a
  principal, and a caller with no uid (anonymous) matches nothing. The uid is
  the verified credential's (a token's owner), never the first uid on a role
  document. It applies to `/doc`, lists and `since=` deltas alike. Principal
  attributes (an `org` on a grant) are next; a manifest naming one is refused
  until then.
- **A signed-in caller without a role document keeps their uid.** They still
  hold no roles, so only `public` grants apply, as before; but a `public` rule
  can now say "your own rows", so an app whose accounts never get a role
  document needs no per-user collection. On a collection with a `public`
  write grant (none ships), their writes are now attributed: `_by` carries
  their uid and display name, and `requireAttribution` accepts them.
- **Restricted write grants are enforced** (#4449), so each account can write
  its own rows: `write: {"visible": {"field": "owner", "op": "eq",
  "principal": "uid"}, "accept": <schema>}`. A write is admitted when one of
  the caller's grants sees the stored row (if there is one) AND the row they
  would store, and its `accept` takes the content; a delete needs the stored
  row to be visible. Someone else's row is refused with the same opaque 404
  as a missing one: not "exists" to a POST, not a no-op for an identical
  body, and an update or delete of an id nobody holds gets that 404 too. `/doc`, a `/docs` batch (all or nothing) and the transactional path
  of sequenced and immutable collections all enforce it; on `/doc` a
  restricted write commits transactionally, so the row it judged is the row
  it replaces. Until now a restricted write refused every write. Don't
  approximate one with `public` `write: "ALL"` plus `derive: principal`: the
  derive fills only a missing field. What a guard does not stop, by design:
  - **Ids are first come, first served.** Anyone may create a row at an id
    nobody holds, so an id derived from a uid (`library/<uid>`) can be taken
    by someone else first, and a create answers 404 where the id is taken
    (and, if the schema refuses it, 400 where it is free): a create says
    whether an id is taken. Give rows fresh, unguessable ids and find an
    account's rows by listing.
  - **`unique` sees every row.** A write refused as `unique` tells the caller
    that some row, perhaps one they cannot see, holds that value.
  - **An `includes` write rule lets any listed member list others**, which puts
    the row in their view. Use `eq` on an owner field for writes.

### Changed

- loewald.com's client: tjs-lang, which tosijs-ui's live examples load, moves
  from 0.13.13 to 0.14.3 (GHSA-q4jm-6mqc-w3g2 affects it through 0.14.1).
  Those chunks load only when a live example renders. Shipped sizes against
  0.4.0, measured at the tag: the package 77.4 KB gzipped (+3.4: the write
  guards and closed grant checks), the client's JavaScript 934.7 KB (+78.1, of
  which 76 is those lazy chunks), its entry 413.9 KB (+2.3: tosijs 1.10.14 and
  tosijs-ui 1.20.3).
- Dependencies: websocket-driver 0.8.3 (GHSA-mxfr-rg9v-vp3c and
  GHSA-pgmr-8h6h-x8vv; it comes in through firebase, and nothing here uses it
  as a server, the side both are about), tosijs 1.10.14, tosijs-ui 1.20.3.
  `functions/` pins `tosijs-schema` exactly (1.14.0): with no lockfile there,
  and `accept` and install safety resting on its `validate`, a new release
  should be a decision.
- Repository: the docs have a site, https://service-compris.tosijs.net
  (tosijs-ui's site build, served by GitHub Pages from `docs/`, which is now
  generated; the long-form reference moved from `docs/` to `reference/`), and
  the package's homepage points there.

- **A grant that would fail open is refused at install, and admits nothing
  if it is already installed** (0.5.0 review B2). Each level of a rule is a
  closed set: a rule takes `role`, `read`, `list` and `write`; a read or list
  grant takes `visible` and `project`; a restricted write takes `visible` AND
  `accept`, both required; a visibility node is one leaf, one `all` or one
  `any`, never two; and a leaf takes `field`, `op`, `value` or `principal`.
  Refused: an unknown key at any level (`visble`, a misspelled `principle`,
  `principal` on the grant), a comparison with neither `value` nor
  `principal`, a `value` that is not a string, number or boolean or one on
  `nonEmpty` or `absent`, and the `schema` arm, which was never evaluated and
  so granted every row. A restricted write with only `accept` saw every row,
  so anyone, anonymous included, could replace or delete every row. A
  manifest installed earlier is compiled without the validator, so the
  compiler runs the same checks: a grant that fails them refuses every row
  and logs why. **Action:** before deploying, check every installed manifest's
  restricted write grants (any `write` that is not `"ALL"`) and visibility
  rules against these rules; one that breaks them stops admitting on deploy.

- `/docs?modifiedAfter=` refuses a time without a zone (400): it was read in
  the server's own zone, so hosts in different zones answered differently. A
  date alone is UTC; a time needs `Z` or an offset. The blog already sends
  `Z` times.
- `functions/` pins `tosijs-kilpi`, `linkedom` and `marked` exactly. There is
  no lockfile there, and all three sit on the path that sanitizes a post's
  server-rendered HTML; a test now tries schemes hidden by tabs, newlines,
  entities and case.
- **A `derive` op takes only its own keys, and each key only a value it can
  mean** (0.4.0 review D5). A key nothing read used to install silently, so
  `"requried": true` gave a byline rule that refused nothing. An installed
  manifest keeps running; the next install or upgrade of one with an unknown
  key, a missing one (`to`, `from`, `field`, `value`) or a value out of range
  is refused, naming it. A derive op may not target a field starting with
  `_` (the endpoint's `_by`, `_created`, `_modified`, `_seq`…): derive runs
  after the stamps, so one could have forged provenance. An installed
  manifest's malformed derive op now refuses every write to its collection,
  and logs why, since installed manifests are compiled without the
  validator. **Action:** check your manifests' `derive` before upgrading
  them.
- **Kernel (npm): `WriteOutcome` has a new rejection reason, `forbidden`, and
  `WritePipelineInput` a new, provisional `guards?: WriteGuard[]`** (the type
  is exported). `runWritePipeline` returns `forbidden` only when it is handed
  `guards` and one refuses the stored or the new row, so code that passes
  none never receives it; but an exhaustive `switch` over `reason` with a
  `never` default no longer compiles until it has the case. A host answers it
  with the same opaque 404 as a missing document. `getWriteAccess`, which
  builds the guards from a collection's grants, stays in the platform for
  now.
- `serve:local`'s dev identity tokens are signed with a key the host makes at
  start (0.4.0 review S7). A token made up elsewhere, or kept from an earlier
  start, is refused and its caller is anonymous: after restarting serve:local,
  sign in again at `/__dev/login`.
- Listing a storage area that answers 404 says what to check: whether the
  area is installed on the host, and readable by the caller (`blobFiles`,
  0.4.0 review D2).

### Fixed

- **A rooms member's message rate is theirs, not each socket's.** Every
  connection a uid holds in a room draws on one bucket; a uid may hold 4
  connections in a room and 16 in all; and one address may keep at most 20
  sockets waiting to join. One member on 200 sockets delivered 6000 messages
  in one tick (0.4.0 review S1). **Action:** redeploy the rooms host.
- **One address makes at most 20 rooms an hour**, and the hourly sweep keeps
  going until nothing expired is left (it removed at most 500). Guests are
  free, so a per-uid cap alone let one address make rooms without end (0.4.0
  review S2). The creator lookup is still a scan on SQLite; with creation
  capped and the sweep complete, the table stays small enough for it.
- A rooms join whose membership check was still running when its member was
  removed, or its room closed, completed anyway; it is now refused (0.4.0
  review C1).
- `bun run deploy` refuses when it cannot read where a host's posts are. Its
  D28 check counted an unreadable answer (a network error, a 5xx) as no posts,
  so it passed exactly when it could not see.
- `getDoc`'s read cache (a collection with `cacheLatencySeconds`, read by SSR
  and the blog) held the first caller's filtered view and handed it to anyone
  holding any grant for the TTL. Latent, since every cached collection grants
  only `ALL`; it now caches the stored document and filters each read.
- Replacing the datastore empties the registry and document caches, which
  are keyed without it. A test starting another host in the same process was
  served the previous host's collections for up to 5 s.
- The blog's drafts list missed drafts edited elsewhere (0.4.0 review C2).
  It asked only for edits newer than the newest in its index, which mixes a
  fresh page of published posts with an old cache. The watermark is now set
  only by a complete download of the index, kept beside its cache, and moved
  only by a refresh that came back complete.
- A closed post editor stopped watching the page for dark-mode changes: each
  one, and its CodeMirror, used to stay alive and be re-coloured on every
  toggle. A closed asset manager drops its file list (0.4.0 review C8).
- A blog URL naming a post that does not exist no longer reads the blog
  page's stored render before answering 404 (0.4.0 review E3).
- `scripts/deploy-rooms-host.ts` stages the executable in a private folder on
  the preview box, checks its sha256 and installs it as root. It used fixed
  names in the box's shared `/tmp`, and the executable kept the uploader's
  ownership (0.4.0 review S5).
- The README's links to docs the npm package leaves out (BETA, CHANGELOG,
  DECISIONS, llms.txt) go to the doc site, so they work in `node_modules`
  (0.4.0 review D6).

## 0.4.0 — 2026-12-04

The platform runs without Firebase, posts and pages become the blog's, and
setup needs no cloud console (D22). The kernel reaches its datastore, files,
identity, logging and HTTP only through ports, so the same endpoints run on
Cloud Functions or in one Bun process on SQLite (`serve:local`). Posts and
pages move into the installable blog manifest (D28), and the asset manager
ships as `service-compris/assets`. The ceremonies (claim, install approval,
authorization) are pages, pages are rendered when content is stored (D23),
and game rooms run on a small host of their own (D26, D27).

### Security

Holes this release closes in versions already published, with the versions
affected and what to do.

- **One `/authorize` approval could mint several tokens** (0.2.0-beta.1 to
  0.3.0). The exchange read, decided and wrote with no transaction, so
  concurrent exchanges each saw "approved, unused": on the sandbox, 8 at once
  minted 7. Only the holder of the verifier could exchange, so the extra
  tokens went to the party being authorized, and every one was listed and
  revocable. Each step now runs in a transaction that re-reads the request.
  **Action:** list your tokens (`GET /token`) and revoke any you do not
  recognise. Advisory: GHSA-mvm9-r54r-fjj6.
- **`storage.rules` let content roles write straight to `blog/`, and any
  signed-in user to `users/<uid>/`** (0.3.0 and earlier). A file written
  there skips `/blob`'s limits, metadata and provenance, and lands where the
  asset manager no longer looks. Both folders are now read-only; `public/`
  keeps its admin-only writes. **Action:** deploy `storage.rules`
  (`bun run deploy` does) on every host, consumer hosts included. Advisory:
  GHSA-3c39-mx76-47qp.
- **`/cachedQuery` fetched any `http(s)` URL for anyone, followed redirects,
  and so reached loopback, the private network and the metadata server**
  (0.3.0 and earlier, on Firebase). It now fetches only public addresses,
  checks each redirect hop, gives up after 15 s and reads at most 1 MB
  (`functions/src/egress.ts`), and it answers only callers holding a role
  beyond `public` (403 otherwise). **Action:** deploy functions. Advisory:
  GHSA-qx2p-23mm-fc32.
- Hardening: `/token` refuses to revoke an id containing `/`.

None of these is in the npm package: they are in the host code deployed from
this repository. So no published version is deprecated, and `npm audit` has
nothing to find. Host operators learn of them from this entry, its upgrade
steps and the three GitHub advisories, which name the repository
(ecosystem "other"), not the npm package.

Two more were found and fixed before release, in code this release adds: the
rooms host read up to 32 MB of body on any path for anyone (now 4 KB, on its
two routes that take one), and `serve:local`'s unsigned dev identities could
be used by any web page (it now answers only loopback names, and only pages
served from the same machine).

### Added

- **`bun run serve:local`: the whole platform in one Bun process**, with no
  Firebase and no emulators: every endpoint and the site, documents and the
  render cache in SQLite, files in a directory, and dev identities that a
  browser picks at `/__dev/login`. Dev identities are unsigned, so they are
  served only on loopback. `bun run import:local -- <backup dir>` loads a
  `bun run backup` snapshot, so a copy of a real site can run locally.
- **Game rooms** (D26, D27): `/room` makes rooms and manages their members,
  and the `/rooms` WebSocket relays messages between members. They are served
  by Bun hosts only, since Cloud Functions cannot hold a socket. The rooms
  host (`functions/src/adapters/bun/rooms-host.ts`) serves rooms and nothing
  else, with host-signed guest tokens instead of accounts; `bun run
  build:rooms-host` compiles it and `scripts/deploy-rooms-host.ts` deploys it.
  The client is the `tosijs-rooms` package.
- **`/docs?modifiedAfter=<ISO time>`** lists the documents edited after a
  time, newest first (#4050). It is a convenience for polling collections
  without sequences; replication uses `since=<seq>`.
- **A post is readable without JavaScript** (#4063). With render on store,
  the page carries the post as plain HTML (`<article data-ssr>`), written
  fresh from an allowlist of tags and attributes (D25), for fetchers and
  readers that run no script. The client removes it when it mounts.
- **A bad URL is a 404**, showing a short note over the home page, on both
  render paths (#3891, #3913). It used to be a 200.
- Blog editor: drafts list most recently edited first and refresh on
  switching (#4003); Generate Summary reports failures, and its prompt is
  editable; URLs and Markdown marks are readable in the editor.
- An endpoint may set its own time limit; `/gen` takes five minutes, so a
  long proofread no longer times out.
- `scripts/set-post-keywords.js` sets posts' keywords from a reviewed plan;
  `migrate-blog-files.js --only <name>` copies one file.
- **`service-compris/assets`: the asset manager as an installable extension**
  (D28). The `<asset-manager>` component, `blobFiles()` (an `AssetFiles` over
  a host's storage areas: `/blob` for the bytes, `/docs` for the listing, a
  refused write retried once with a fresh token), and
  `service-compris/assets/manifest.json`, which installs two storage areas,
  `assets:public` and `assets:private`. The component is told its `files`,
  `folders` and `insertInto`, and assumes nothing about the host. tosijs and
  tosijs-ui are optional peer dependencies: the root import still needs
  neither, and has no DOM.
- **`bun run deploy`**: the whole host in order (indexes, then functions,
  rules and hosting), then checked from outside. `bun run deploy:sandbox` does
  the same for a sandbox and refuses a host that is not marked as one.
- **Every endpoint declares `invoker: 'public'` in code**
  (`functions/src/endpoint-options.ts`), so every deploy re-applies it. There is
  no IAM step to remember; a lost one is fixed by redeploying.
- **Signing set up by code**: `bun scripts/enable-signing.js --alias <host>`
  grants the functions' service account Token Creator on itself and sets the
  bucket CORS a page needs to read a signed redirect. New hosts get both from
  the provisioner.
- **One-click claim** (board #2489): `bun scripts/claim.js --alias <host>
  [--for <email>]` arms the claim for one verified email and opens
  `/claim?page`, where that person signs in and clicks Claim.
- **Install approval in the browser** (board #2490): `install-manifest.js`
  proposes a manifest with no credentials and prints a link and a confirmation
  code; a configurator opens the link, sees a dry run of what would happen, and
  approves. The host installs the manifest it stored, as that person.
  Endpoints: `POST /install?action=propose|preview|approve`,
  `GET /install?request=<id>` (the page), `GET /install?action=status`.
- **`POST /blob {op: "import"}`**: copy a file from a legacy folder (`blog/`,
  `public/`, `users/`) into a storage area on the server.
  `scripts/migrate-blog-files.js` uses it to copy a whole folder, with clean
  names; the originals stay. See BETA.md "Store files".
- **Render on store** (D23, board #2698), behind `RENDER_ON_STORE`
  (`false` | `compare` | `true`; default off). Pages, the nav, the blog index
  and the sitemap are computed on first read, stored with the documents they
  depend on, and invalidated when one of those is written. Rendering is always
  done as the public. `scripts/render-store.js` lists, shows and purges stored
  values; `scripts/compare-render.js` compares the two engines URL by URL.
  Set `SITE_HOST` when turning it on: stored pages and the sitemap name it.
- **The asset manager uses storage areas**: uploads, list, rename and delete
  go through `/blob` for a folder that is an area (`blog:public`); file names
  are cleaned on upload.
- **Kernel (npm):** `afterWrite(data, userRoles, change?)` gains a third
  argument, `WriteChange {path, before?, after?}`.

### Changed

- **Relicensed: code is Apache-2.0, content is CC0 1.0.** Apache's patent
  grant is the reason. Documentation, images and the code samples in the docs
  are CC0 (`LICENSE-CONTENT`, now in the package). The logos are not: they
  are CC BY 4.0, so credit is required (`LICENSE-LOGOS` lists them, and the
  marks that aren't ours). 0.3.0 and earlier stay
  under MIT, the licence they shipped with. `create-tosijs-platform-app` is
  Apache-2.0 from 1.0.7, which also stops handing new projects our logos,
  author and licence: they get a placeholder logo, their own README and a
  private `package.json`, and the platform's licence stays with its code as
  `LICENSE-tosijs-platform`.
- **`/cachedQuery` needs a signed-in role** (see Security). An anonymous
  caller gets 403, cached answers included; nothing in this repo called it
  anonymously.
- **Posts and pages are the blog's, not the platform's (D28).** They are
  `blog:post` and `blog:page`, collections the blog manifest (1.1.0,
  `manifests/blog.json`) installs, with the rules `post` and `page` had
  (including D24's author rule, below). The
  platform no longer defines `post` or `page`: a host without the blog
  manifest has no blog. Side effects attached by name (the blog cache, render
  on store) now reach namespaced collections too. Render artifacts are `r5`.
- **`bun run deploy` now means the whole host**, and it passes `--force`:
  indexes and functions that exist on the host but not in the checkout are
  deleted without a prompt. `deploy-functions` and `deploy-hosting` remain for
  partial deploys. `enable-gen-invoker.sh` is gone (the invoker is in code).
- The backup takes **every collection the database has**, minus a short list
  of caches. It used to name five, which left out storage-area metadata,
  installed manifests, the registry and grants. The off-site archive keeps
  `token` and `system:claim` local along with `role`.
- **A post always names its author** (D24). An empty `author` is filled from
  the writer's published name, the one `_by` records, and a write with no
  name to use is refused. A post went out with no byline when the editor had
  not yet loaded the signed-in name.
- **`/doc` GET reports the document's own path in `_path`** (`blog:post/<id>`),
  not the lookup it was fetched by (`blog:post/path=<slug>`). The editor saves
  to `_path`, so after a slug change the next save could not find the post.
- `/docs?p=<collection>/<id>` (a document, not a collection) lists nothing; it
  answered 500.
- **The kernel names no vendor.** Endpoints are plain handlers, and the
  datastore, files, identity, logger and HTTP are ports a host installs:
  Firebase is one set of adapters, SQLite and Bun another. Nothing changes for
  a Firebase host.
- Dependencies: functions adds `express`, `linkedom` and `tosijs-kilpi`, and
  `marked` (now 16) moves to `dependencies`; tjs-lang is pinned at 0.14.2.
  GHSA-q4jm-6mqc-w3g2 affects tjs-lang through 0.14.1, but not the platform:
  nothing deployed loads tjs-lang, and a manifest's `$predicate` is refused.
  The client moves to tosijs-ui 1.20 and tosijs 1.10, which make the site's
  entry about 44 KB larger gzipped.
- Size: the package is 204.6 KB in 45 files (0.3.0: 112.6 KB in 21), 59 KB of
  it the asset manager. The site's JavaScript is 857 KB gzipped, 412 KB of it
  the entry (corrected after the tag: the 1359 KB first given here counted
  older builds' chunks left in `dist/`). `bun run sizes` prints these against
  `dist-sizes.json`.
- The deploy check fails when a function is not serving its newest revision.
  A revision that cannot start leaves the old one serving, so the check used
  to pass (it happened when `marked` was a dev dependency).
- `/stored` ignores a query string.
- An install proposal holds at most 64 KB (`413 too-large` past that), and an
  authorization request's label and caveats together at most 4 KB.
- Approving a proposed upgrade whose new capabilities are still not approved
  answers `409 conflict`; it was reported as installed.

### Fixed

- **Google sign-in never worked on the `/authorize`, `/claim` and `/install`
  pages.** Their CSP blocked the loader popup sign-in needs
  (`auth/internal-error`), and the scripts linked to the functions' address,
  which is not an authorized sign-in domain. The pages are now served from the
  site's own domain, with a CSP that allows the loader.
- **Those pages could be framed by another site.** They grant authority on a
  click; they now send `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
- **Server-rendered data could end its own `<script>`.** A post containing
  `</script>` broke out of the embedded JSON. Both render paths use one safe
  embedder.
- Anonymous authorization requests and install proposals were never deleted.
  Each new one now deletes a batch of long-expired ones. There is no cap on
  how many may be pending: a cap would let a few anonymous requests lock out
  real ones.
- **Approving an upgrade that adds capabilities in the browser approved
  nothing**, and the parked upgrade was reported as installed.
- Stored-data validators no longer fail a document for the fields the endpoint
  stamps (`_by` and friends).
- The blog editor's Path field fills in after a new post is saved (#3747).
- The dev server (`bun start`) no longer writes `dist/`, which the deploy
  uploads. A running dev server could race a deploy, and a deploy could upload
  a client built for the wrong project.
- **A read-only token could not list** (#35). A token asked for with
  `methods: ['GET']` read single documents, but every `GET /docs` (the
  `since=` delta included) is checked as `LIST`, so lists came back as an
  opaque 404, like an empty collection. Asking for `GET` now records `LIST`
  beside it, at `/token` and when an `/authorize` request starts, so the
  consent page shows both. Tokens minted before this keep exactly what they
  were approved with: mint a new one to list.

### Upgrading a host

Run `bun run deploy` (or deploy functions, rules **and hosting**: this release
changes all three).

- **A host with a blog moves its posts and pages first**, in this order:
  `bun run backup`; install the blog manifest 1.1.0
  (`bun scripts/install-manifest.js manifests/blog.json`); copy the documents
  (`bun scripts/migrate-blog-collections.js --alias <host> --apply`); deploy;
  check (`… --check`). The copy keeps every id and field, renames the blog
  page's prefetch pattern, clears `config/blog-cache`, and deletes nothing;
  `post` and `page` stay as the rollback. `bun run deploy` refuses a host whose
  posts are still only in `post`. Anything that reads or writes `/doc?p=post…`
  directly (scripts, agents, a token scoped to `post`) must name `blog:post`.
  **Then retire the old rules:** once the deployed site checks out, run
  `bun scripts/migrate-blog-collections.js --alias <host> --retire`. Until
  then the registry still holds `post` and `page`, and they still accept
  writes. The data stays either way.
- **Deploy `storage.rules`** (see Security). `bun run deploy` does.
- **Anything that calls `/cachedQuery` anonymously** now gets 403: send a
  signed-in user's token.

- **`firebase.json`, if you maintain your own:** add rewrites for
  `/authorize`, `/claim` and `/install` to their functions, **before** any
  catch-all, and the header rule for `/@(authorize|claim|install)` from this
  repo's `firebase.json`. Without them, browser sign-in on those pages fails.
  Hosting replaces a function's headers, so the rule must carry the pages' CSP
  exactly (`functions/src/page-csp.ts`; a test compares them).
- **Signed URLs:** if you granted Token Creator by hand for 0.3.0, also run
  `bun scripts/enable-signing.js --alias <host>`. It adds the bucket CORS;
  without it a page's `fetch()` cannot read a `/blob` redirect (found by
  tosijs-virta's upgrade, board #2488). It is safe to re-run.
- **Render on store is off unless you set `RENDER_ON_STORE`.** To adopt it:
  set `compare`, run `scripts/compare-render.js`, then set `true` and
  `SITE_HOST`. After changing an access rule on a host that has it on, purge
  with `scripts/render-store.js`. The invalidation hooks run whether or not
  the flag is set (a few small writes on each post, page or config save).
- **Kernel (npm):** nothing breaks; the `afterWrite` argument is optional.

## 0.3.0 — 2026-09-30

File storage: **storage areas** and the `/blob` endpoint (board #1136).

### Added

- **Storage areas.** A manifest collection with `blob: {maxBytes, contentTypes?}`
  stores files; its access rules are the files' access rules, and public vs
  private is derived from them. `/blob/<area>/<path>`: `PUT` to upload or
  replace, `GET` to fetch, `DELETE`; `POST /blob {op: "move"}`. The server
  measures size and hash; each file has a metadata document with `_by`
  provenance, listable through `/docs`. See BETA.md "Store files".
  - **Consistency:** bytes live under a content-hash key, and metadata is
    committed before an old object is removed, so a metadata document always
    means its file exists. A crash can orphan an object, never corrupt one.
  - Delivery is a redirect to a signed URL when the host can sign (never
    cached), otherwise the bytes are streamed (public ones cache for 300s).
    A content type must be exactly one type. Streamed files are `nosniff` and
    sandboxed unless they are inert media.
  - A move needs read access to its source, and never overwrites its
    destination, even under concurrency.
  - To a caller who may write but not read, a PUT's answer never depends on
    the stored file (no `unchanged`; the same `409` in an immutable area).
  - Cost to know: a public file fetched through a redirect costs one function
    call per view (the redirect is uncached). Streamed files cache for 300s.
- **Error codes** `too-large` (413) and `unsupported-type` (415). New codes
  break exhaustive `switch`es on `error`, which is why this is a minor release.
- **Kernel (npm):** the storage-area decisions are exported: `decideRead`,
  `decidePut`, `decideDelete`, `decideMove`, `isBlobStore`, `isPublicArea`,
  `validateBlobPath`, `contentTypeAllowed`, `blobLimitsProblems`,
  `BLOB_META_SCHEMA`, and friends. Provisional through 0.3.x. **`decideRead`
  and `decideMove` are async** (they may evaluate a visibility filter);
  `await` them — `decideMove(...).status` on the bare promise is `undefined`.
- The install response lists a `blob` **capability** under `superseded`: it
  grants nothing; declare a storage area instead. It is still accepted.

### Changed

- Cloud Functions run on **Node 22** (`engines.node`). Node 20 is end of life.
- `/doc` and `/docs` refuse writes to a storage area (`403 refused`); its
  metadata is written only through `/blob`.
- A manifest upgrade cannot turn a collection into a storage area, or back.

### Fixed

- **SSR rendered posts with the site's generic title on a fresh instance.**
  The blog's prefetch handler read the resolved page from a module global that
  a concurrently running handler set; it only worked when a warm instance still
  held a previous request's page. The page is now resolved once per request.
- **`/stored` read the whole bucket with the Admin SDK** — which ignores
  `storage.rules` — so it could have served storage-area objects, private ones
  included, and answered "does this content exist?" to anyone. It now serves
  only the legacy folders.
- **Files served from the site's origin were not sandboxed in practice.**
  Hosting's site-wide CSP replaced the sandbox CSP the functions set, so an
  SVG uploaded to `blog/` (any content role can) could run script as the site
  via `/stored`. Hosting now sandboxes `/blob/**` and `/stored/**`.
- **Social previews:** `og:url` and `og:image` are absolute; a post's fallback
  image finds Markdown images, not only `<img>`; `twitter:card` is set.

### Upgrading a host

**Deploy `storage.rules` and hosting too** (`firebase deploy --only
storage,hosting`), before installing a manifest that declares an area.

- **Behaviour change — direct reads are now an ALLOWLIST.** The old default rule
  granted public read on the whole bucket, which exposed PRIVATE storage areas.
  Now only `blog/`, `public/` and `users/` are readable directly (client SDK and
  `/stored`); everything else in the bucket is served only by `/blob`. **If
  your host keeps files anywhere else, move them or add the folder** to both
  `storage.rules` and `functions/src/legacy-storage.ts` (a test checks they
  agree). The bucket root can no longer be listed.
- **`firebase.json` gains a header rule** for `/blob/**` and `/stored/**`:
  Hosting's site-wide CSP replaces a CSP set by a function, so the sandbox
  for files served from your origin has to come from Hosting.
- `/stored` now reads the project's default bucket (it hardcoded
  `<project>.appspot.com`).

Deploy the functions (the new one is `blob`), and add
`{"source": "/blob/**", "function": "blob"}` to `firebase.json`'s hosting
rewrites **before** any catch-all. A first deploy normally makes a new function
publicly invokable; check that `blob` is. Signed-URL delivery additionally needs
the functions service account to hold "Service Account Token Creator" on itself;
without it, files are streamed (correct, just proxied).

## 0.2.1 — 2026-09-26

Two fixes reported by tosijs-virta, the proving consumer.

### Fixed

- **Provenance recorded the wrong person** (#28). `_by.uid` was the first uid
  on the role document that matched, so a principal matched by contact email,
  or one sharing a role document, was recorded as whoever is listed first. On
  virta's host, every board write from a human was stamped as the host's
  service principal. `_by.uid` is now **who authenticated**. `_by.role` still
  names the document that granted the authority.
  - **Kernel (npm):** `UserRoles` gains an optional `principal: {uid, name?}`,
    which a host sets from the verified credential. `principalIdentity(userRoles)`
    is the one rule every attribution uses: provenance, a manifest's
    `derive: {op: 'principal'}` (which had the same bug), and `/token`. If you
    don't set `principal`, you get the 0.2.0 behaviour.
  - **`_by.name`, "curated when owned":**
    - The principal is the role document's sole owner: its operator-curated
      name.
    - A contact or shared match: the principal's own display name, or no name
      at all, never the document's.
    - **The rule, exactly:** a candidate name is dropped if it contains `@`
      or equals one of the principal's contact values (ignoring case). It fails
      closed, so a curated name like "Team @ Acme" is dropped too; attribution
      then falls back to the display name, or to no name. `_by.uid` is the
      identity either way.
    - Enforced where `_by` is produced, so **future** writes are covered even
      where role documents and tokens stored on live hosts carry an email.
      `/claim` used to name the first owner's role document after their email;
      it now uses their display name, or `Host owner <uid prefix>`.
    - Display names are self-asserted, so spoofing is confined to the case
      where no curated name exists.
  - **An agent's writes carry its human's name.** The minting human's display
    name is stored on the token (`principalName`, captured at `/token` mint or
    at `/authorize` approval). Tokens minted before 0.2.1 fall back.
- **An immutable or sequenced collection could be re-sequenced by concurrent
  `/doc` writes** (board #1184). `/doc` read existence outside its commit, so
  concurrent creates of one new id all saw "missing" and all committed. Those
  collections now commit through the same transaction as `/docs` batches: the
  existence check, the pipeline, uniqueness and the sequence counter all
  happen inside it.

### ⚠️ Action required on existing hosts

**Documents written before 0.2.1 may carry an email address in `_by.name`**,
and publicly readable ones (posts) are still served with it. The filter
applies to new writes only. To find what to fix:
- `scripts/audit-host.js` now lists role documents whose `name` is an email
  or one of their own contacts, and tokens whose `principalName` is.
- Rename those role documents to the name you want shown.
- Re-save, or scrub `_by.name` on, public documents written by those
  principals.

**Verified:**
- **Unit tests:** 775 passing.
- **Emulator suites:** 54 pass, including a new step: a contact-matched writer
  on a document listing someone else first is stamped as themselves.
- **Live on the sandbox:** a 5-way race on one id gives exactly one `200`,
  four `403`s, one `_seq`, and a changed rewrite gets `409`. All six ceremonies
  pass (99 checks), plus the signed-in suite (17).

## 0.2.0 — 2026-09-26

The first stable release since 0.1.0. The npm package is the decision kernel:
RBAC, the write pipeline, and role resolution. The repository is a host you can
deploy, claim, install onto and hand to agents. Two production hosts run it:
tosijs-virta's, the consumer that broke the betas and got every break fixed, and
loewald.com. The beta entries below are the detailed history. This entry is
what changed since **0.1.0**, which is what `npm install service-compris`
gave you until now.

**Verified for this release:**
- **Unit tests:** 750 functions and 799 root, all passing.
- **Emulator integration suites:** 53 pass, 0 fail, run against this code with
  the registry switch on, as production runs.
- **Live host checks** on the sandbox: the signed-in suite 17/17, and six
  ceremonies with 94 assertions.

### Upgrading the npm package from 0.1.0

- **Authorization results can change.** `getMethodAccess` now joins every
  applicable grant as a lattice. In 0.1.0 the last matching role in key order
  won, so whether a principal with two roles got more or less depended on how
  the map was written. Now holding more roles never grants less, and key order
  is irrelevant.
- **Token caveats deny.** When `userRoles.token` is present, a method or
  collection outside its caveats resolves to `undefined`, the same as no
  access. Sub-collections of an allowed collection are allowed. `LIST` is its
  own method, distinct from `GET`. (`TokenContext` is exported.)
- **`RoleName` gains `configurator`,** the role that installs libraries.
- **`WriteOutcome`'s rejection reasons gain `unattributed` and `immutable`.**
  This breaks an exhaustive `switch` over `reason`.
- **Provenance:** `data._by` is stamped from `userRoles` (uid, role document,
  name, and the token's id and label when there is one). It is never taken from
  the body. `STAMPED_FIELDS` is exported.
- **The schema validates content, not stamps.** A closed schema
  (`additionalProperties: false`) now works; in 0.1.0 it rejected every write.
  `isUnchanged` ignores `_seq` and `_by`.
- **`unique` may list several fields, each unique on its own.** A missing or
  non-scalar value in a unique field is refused as `unique`.
- **What the kernel enforces, and what only a host does.**
  - Kernel: `requireAttribution`, and `immutable` for rewrites. This needs a
    correct `exists` from the caller.
  - Host: `seq`, `afterWrite`, and refusing deletes of an immutable document.
- **0.1.0 could not be imported under Node ESM** (extensionless specifiers).
  0.2.0 can, and the publish workflow smoke-tests the packed tarball and the
  registry's copy.
- **Packaging:** the package has no runtime dependencies besides its
  `tosijs-schema` peer. It used to pull the Firebase SDK for nothing.

### Upgrading a host (from 0.1.0 or 0.2.0-beta.1/beta.2)

- **Errors have one shape**, `{error: <code>, message, details?}`, and the
  codes are a contract: see BETA.md, "Errors". New since the betas:
  - `immutable` (409);
  - `rate-limited` (429), in that shape (it used to be plain text);
  - a `/docs` batch now uses the same statuses as `/doc`, so its `validate` and
    `unique` refusals are 400, not 403.
- **A `/docs` batch checks uniqueness within itself too:** two writes in one
  commit claiming the same `unique` value are refused (`400 unique`), and
  nothing is written. Before, both committed.
- **`immutable: true`** makes a collection a log: an identical rewrite is a
  no-op; a different rewrite, or a delete, is refused (409). An upgrade may add
  it but never drop it.
- **An upgrade may not switch `envelope.seq` on or off** for an existing
  collection.
- **A contact-email grant resolves only for a VERIFIED email.** A user who held
  a role only through a contact and signs in with a password loses it. Bind them
  by uid, or have them use Google.
- **`system` is a reserved namespace.**
- **`derive: slug, when: 'absent'`** leaves a supplied value exactly as written.
  It used to re-slugify it on every write.
- **API responses are `Cache-Control: no-store`.** Behind Firebase Hosting, error
  responses used to be CDN-cached across credentials.
- **The platform's own rules can be served as data**
  (`PLATFORM_CONFIGS_FROM_REGISTRY`, off by default). Seed with
  `scripts/seed-registry.js`, and run `--check` before turning it on.
- **Audit an existing host with `scripts/audit-host.js`.** See the beta.3
  "Action required" section: older seeds granted `owner` to a claimable address.

### Security: what was affected

Each of these was a HOST issue. The npm kernel was not affected by any of them.

| Issue | Affected | Fixed |
|---|---|---|
| Seeded role documents granted `owner` to claimable real addresses | hosts seeded from 0.1.0 – beta.2 (remediate with `audit-host.js`) | beta.3 |
| A contact-email grant resolved for an UNVERIFIED email | hosts with password sign-in, 0.1.0 – beta.2 | beta.3 |
| A library named `system` could declare the platform's `system:*` collections | beta.1 – beta.2 | beta.3 |
| Error responses cached by the Hosting CDN across credentials | hosts behind Hosting rewrites, ≤ beta.3 | beta.4 |

### Repository

- **Published through GitHub OIDC with npm staged publishing.** No token
  exists; a maintainer's 2FA approval publishes. The workflow is the shared
  template (`.github/workflows/publish.yml`). It builds the package with
  `build:lib`, and a declared extra install runs after the tarball is packed.
- **Tasks moved to the virta board** (project `tosijs-platform`). `TODO.md` is a
  pointer, and the old contents are in `docs/archive/`.
- **loewald.com serves its own rules from the registry.**
- **`bun seed` seeds the emulator's registry too,** so the emulator matches
  production.

## 0.2.0-beta.5 — 2026-09-26

The platform's own collections can run on the same rules engine as everyone
else's (D19, step 2), behind a switch that is **off by default**. With
`PLATFORM_CONFIGS_FROM_REGISTRY=true`, `post`, `page`, `role`, `config`,
`module` and the install records are served from stored configs in
`system:registry` instead of compiled TypeScript. It is rehearsed on a
production clone and not yet enabled in production.

### Added

- **Platform configs as data.** `scripts/seed-registry.js` writes them (dry
  run by default; `--apply` is one atomic commit of every changed config plus
  an epoch bump; it never deletes; production needs `--production`).
  `--check` exits non-zero unless the stored registry matches the code. Run
  it before enabling the switch anywhere. `system` is reserved, so only
  datastore access can change or fix these rules.
- **Failure is per collection.** A config that is missing or fails to compile
  makes that collection inaccessible; there is no compiled fallback. Missing
  and unknown configs are logged. Role *resolution* does not go through the
  registry, so a broken `role` config never touches anyone's authority.
- **Side-effect hooks by name.** `post`'s cache clear stays in code
  (`collections/hooks.ts`), attached to the loaded config; it is not authority.
- `scripts/bench-registry.js`: interleaved latency, bare-name vs installed.

### Changed

- **The registry refreshes in the background.** Past its 60 s TTL, when the
  epoch confirms nothing changed, it serves the cached rules and reloads
  behind the request. The inline reload was a ~950 ms p99 on a production
  clone. A real change still reloads inline, and concurrent requests share one
  load. A failed background reload keeps the confirmed rules; a failed first
  load still denies everything.
- **`unique` may list several fields, each unique on its own.** This was
  refused as a "composite constraint needing an index", which misread it.
- **Behaviour change for installed manifests: `derive: slug, when: 'absent'`
  now leaves a supplied value exactly as written.** It used to re-slugify it
  on every write. No known consumer relies on the old behaviour.

### Fixed

- **The blog editor moved existing post URLs on save.** It re-slugified every
  path, including an unchanged stored one. A URL-safe path is now kept
  exactly. All 851 production paths are URL-safe, so none moves. This was live
  in production regardless of the switch.
- `getRef`/`getRecords` no longer default to the compiled configs; the map is
  required, so a forgotten call site fails to compile.

### Found by the review before production

The pre-release review (`reviews/0.2.0-beta.5-registry-swap.md`) blocked
this twice, correctly. The stored configs did not match the shipped code in
five ways, any of which the swap would have put live:

- existing post paths rewritten on edit (96 of 791);
- `post/comment` opened, although the code never registers it;
- unlisted pages listed publicly;
- page-path and post-title uniqueness lost;
- looser `module` and `role` schemas. Role contacts are authority.

A behavioural parity test (`seed-parity.isolated.ts`) now runs the real
compiled rules and the stored ones over fixtures for every role and method,
and over schemas. The seeded and compiled collection names are pinned equal.

## 0.2.0-beta.4 — 2026-09-25

One fix, found by the first consumer the day they put the API behind their own
domain.

### Fixed

- **Error responses were CDN-cached across credentials behind Firebase
  Hosting** (#27). A function response with no `Cache-Control` gets
  `max-age=600` from Hosting, and its CDN keys on the URL alone — not on
  `Authorization` — so one caller's `401`/`403`/`404` was served to every
  caller of that URL for ten minutes, and no request header could opt out.
  The worst case is a cached `401` making a client drop a *valid* token.
  The platform API endpoints (`doc`, `docs`, `user`, `hello`, `claim`,
  `install`, `token`, `authorize`) now send `Cache-Control: no-store` on
  **every** response, success included, set before anything else runs. On
  every endpoint, errors sent through the shared writers (`fail()`,
  `notFound()`) and `optionsResponse`'s own 429/403 are `no-store` too. The
  site's SSR endpoints (`prefetch`, `esm`, `sitemap`, `stored`,
  `cachedQuery`) keep CDN caching for their successes. Some of their error
  paths still bypass the shared writers; that is tracked in TODO.md, and none
  of them is part of the platform profile a consumer host deploys.

## 0.2.0-beta.3 — 2026-09-24

A log you can trust. The first consumer (tosijs-virta) found that a sequenced
collection could be silently re-sequenced by an upsert, and silently
truncated by an upgrade. Both are now refused rather than applied. The
pre-release review (`reviews/0.2.0-beta.3-log-integrity.md`) then found three
security holes and a broken verify script, all fixed here.

### ⚠️ Action required on existing hosts

The seed fix below protects hosts seeded **from now on**. A host seeded from an
earlier version, or one the verify scripts have run against, may still carry
grants that anyone can claim — and nothing removes them.

1. **Audit** (read-only; needs this repo and `gcloud` user credentials):

   ```bash
   bun scripts/audit-host.js --alias <alias>
   ```

   It reports **claimable** grants — role documents keyed on the old seed
   addresses (role-named Gmail addresses: `owner@`, `admin@`, `writer@`,
   `rando@`), and FIXED sandbox identities (`sandbox-<role>`, `-pin`)
   whose password was once public — and separately, per-run verify leftovers,
   which are not claimable (random passwords) but worth deleting. Exit 1 means
   claimable grants; 3 means the Auth half could not be listed. Without the
   repo, check `role` documents and Auth users in the Firebase console for the
   same addresses.
2. **Replace before you delete.** If a claimable grant holds `owner` or
   `configurator`, it may be your only path in. Grant that authority to a
   verified identity of yours first and confirm it with `GET /hello`. (The
   audit says when this applies. Deleting first is recoverable — re-run the
   claim ceremony — but needlessly.)
3. **Delete** the claimable entries, then re-run the audit until it is clean.
4. **Check contact-email grants for lock-out.** A role that reaches its holder
   *only* through a contact email now needs a **verified** email (see
   Security). A user who signs in with a password — which never verifies,
   because nothing here sends a verification email — loses it silently. Bind
   such users by uid (`userIds`), or have them sign in with Google.

### Added

- **`immutable: true`** (#25). An identical re-write is a no-op; a different
  one is refused with the new stable code **`immutable`** (`409`), and in a
  `POST /docs` batch the whole commit is refused with it. Creates are
  unaffected; deletes are refused (see Security), and once declared an upgrade
  may not drop it. The field was already in the manifest type and accepted by
  the validator — and compiled to nothing, so a consumer could declare its log
  immutable and every writer could still rewrite it. Without it, an upsert over
  an existing id replaces the document *and assigns a new `_seq`*, moving
  history. Opt-in, like `seq`; a non-boolean value is now refused.

### Security

- **A contact-email role resolved for an UNVERIFIED email** (review M1). Role
  lookup falls back to matching `contacts` by the token's email, and never
  checked `email_verified`. With password sign-in enabled on every provisioned
  host (#17) and a public API key, anyone could create an account under an
  address a role was waiting for — a pre-assigned grant, a clone's owner
  document, or the old seed — and hold those roles. Now the email path is
  taken only when `email_verified === true`.
- **The `system` namespace was not reserved** (review M2). A manifest named
  `system` could declare `system:claim`, `system:host` or `system:seq`, which
  are safe only because nothing registers them — one configurator approval
  from reopening the claim ceremony, marking a consumer's host a sandbox, or
  rewinding a sequence. Refused at install, dropped at registry load, and
  unreachable at lookup.
- **An immutable document could be deleted and re-created** at a fresh `_seq`
  (review M3), which is the rewrite `immutable` exists to prevent. DELETE on an
  immutable collection is now refused with `409 immutable`.

### Fixed

- **An upgrade could switch `envelope.seq` on under stored documents** (#22),
  leaving them with no `_seq` — `since=0` answered "nothing" and a replica
  started from a silently truncated log. An upgrade now refuses turning `seq`
  on *or off* for an existing collection (off silently stops replicas
  receiving). Backfilling in `_created` order was declined: it reintroduces
  the clock ordering `seq` exists to replace.
- **The seed granted `owner` to a real, claimable address** (#23 audit).
  `initial_state` role documents keyed on role-named Gmail addresses (`owner@` et al.) meant anyone
  controlling that address could sign in to any host seeded from this repo as
  owner. Seeded roles now grant nothing and use RFC 2606 `.invalid`;
  `seed-safety.test.ts` asserts both.
- **Platform verification could run against a consumer's host** (#23). Hosts
  now record whose they are (`system:host/identity`); every `verify-*.js`
  refuses anything but a marked sandbox and fails closed on an unmarked host.
  Per-run identities, random passwords by default, cleanup keyed on the run.
- `prepublishOnly` printed a wall of expected red on a successful publish; the
  gate is now readable, and the dead shadow-mode scaffolding is deleted.
- **`verify-token.js` revoked a role document that no longer existed** (review
  M4). The grant moved to a per-run id with #23; the script still PATCHed the
  old fixed id, which the REST API silently *creates* — a false red, and a
  stray author+admin grant left behind. It now reads the id from the minter,
  refuses to create on revoke, and deletes the per-run grant when it is done.
- **The emulator integration suites depended on the seeded `owner@` Gmail address**
  and had been passing only because they skip without emulators. They now mint
  their own owner; 53 pass against emulators.

### Contract changes

- New error code `immutable` (`409`), on rewrite and on delete.
- Upgrades that change `envelope.seq` on an existing collection are refused.
- Contact-email role resolution requires a verified email.
- An upgrade may not drop `immutable` from a collection that declared it.
- `system` is a reserved namespace.

### Still open

- **#24** — a hand-written role document without `_created` is invisible to
  role resolution. Write `_created` on any role document you create by hand.

## 0.2.0-beta.2 — 2026-09-21

Everything the first consumer found. Eight issues, all filed within a day of
picking up beta.1, all closed. See [BETA.md](BETA.md) for the current guide.

Verified end to end on the consumer's own host, not only in tests: **94 live
assertions across six ceremonies** (`scripts/verify-*.js`), re-run after every
change. 663 functions + 655 root unit tests.

### Fixed

- **A closed schema rejected every write** (#16 — the blocker). The pipeline
  stamped `_created`/`_modified` and then validated the *stamped* document
  against the caller's schema, so `additionalProperties: false` failed with
  "Unexpected _created" — which is the schema an append-only log wants. Worse
  than the missing feature: the same JSON Schema validated locally accepted a
  document the host refused, so a consumer could not pre-check their own
  writes. The comment above the bug claimed the strip already covered it.
- **`derive: { op: 'principal' }` was compiled with `principal: {}`
  hardcoded**, so it produced `''` for every caller — a declared feature
  wired to nothing. Found while fixing #18, which was the same shape of
  defect.
- **`_by` was promised and never stamped** (#18). BETA.md said "the token is
  the provenance"; nothing was written, so provenance lived only in a field
  the writer chose to populate.

### Added

- **`_seq` and a delta cursor** (#14): `GET /docs?p=…&since=<seq>&c=<n>` →
  `{rows, cursor, more}`. Opt in with `envelope: { seq: true }`. Timestamps
  cannot order a resume — two writes in a millisecond are indistinguishable,
  and the stamps come from the function instance's clock, which drifts — so
  a counter, read and written in the same transaction as the document. A
  total order serialises writes to the collection at roughly one per second;
  that is what a total order *is*, hence opt-in.
- **Atomic multi-document commit** (#15): `POST /docs {writes:[…]}`,
  all-or-nothing, one transaction. An unnamed `method` means upsert. A
  sequenced commit takes a contiguous range, so a replica never sees half of
  one.
- **`_by` provenance on every write**: `{uid, role, name, token?, label?}`,
  unforgeable, hidden from the caller's schema. Every token a person mints
  shares their uid, so the label is what distinguishes one agent from
  another — and from its human.
- **`envelope: { requireAttribution: true }`** refuses a write the endpoint
  cannot attribute.
- **One error shape** (#20): `{error: "<stable code>", message, details?}`
  across the platform routes. Clients switch on the code; the prose is free
  to change. Opaque 404s stay opaque.
- **`GET /install?name=<ns>`** (#19), answerable by any authenticated
  principal including a token — an agent could not previously ask whether its
  own library was installed.
- **`provision-sandbox.js --profile platform`** (#21): a consumer host gets
  the platform routes only — no site functions, no LLM secrets, no blog seed.
- The provisioner enables email/password sign-in, and reports a gcloud
  failure before printing anything, naming `CLOUDSDK_PYTHON` (#17).

## 0.2.0-beta.1 — 2026-09-20

The first release a third party can install onto. See [BETA.md](BETA.md) for the
walkthrough and, more usefully, for what is *not* ready.

Verified end to end against a real deployed host: 64 assertions across three
ceremonies (`scripts/verify-install.js` 27, `verify-token.js` 17,
`verify-authorize.js` 20). 617 functions + 655 root unit tests.

### Added

- **`/install`** — a manifest becomes collection config, schemas and access
  rules. Requires `configurator`, and specifically **not** `owner`: owner's
  power is the datastore (D3), not an in-system bypass. Upgrades are
  additive-only; a published version's content is immutable; revoking
  tombstones the grant and never drops rows.
- **`/claim`** — a fresh host mints its first `configurator` by proving
  datastore write access, with no first-run secret to leak. Rotates on success,
  so it is not replayable and doubles as break-glass recovery.
- **Installed collections reach `/doc` and `/docs`.** Bare names still resolve
  from compiled TypeScript with no extra read, so a live blog's request path is
  unchanged (D18).
- **`/token`** — scoped capability tokens. They attenuate and never grant:
  authority is recomputed live per request, so revoking a human revokes every
  agent they authorised. `owner`/`configurator`/`developer` can never be
  carried; a token cannot mint a token; the secret is never stored.
- **`/authorize`** — a browser loop giving a CLI its first token without anyone
  pasting a secret. PKCE's shape, not OAuth. The browser never receives a
  token; minting happens at the exchange from live roles. Consent page served
  by the function so it cannot desync from the code that processes it.
- `scripts/cli-login.js`, a readable reference client for the above.
- `llms.txt` and `CHANGELOG.md` (#1), and a consumer walkthrough in `BETA.md`.
- Composite indexes for `role.contacts` and `token.hash`.
- `provision-sandbox.js` grants `allUsers` the `run.invoker` role on the public
  endpoints (step 5b), so a freshly provisioned host is reachable without four
  manual `gcloud` calls. Idempotent, grant-only, and it reads even on a dry run
  so the dry run reports what would actually change.

### Fixed

- **The published package could not be imported at all.** `service-compris@0.1.0`
  is `"type": "module"`, and TypeScript under `moduleResolution: "bundler"`
  emitted relative specifiers with no `.js` extension — which Node's ESM loader
  refuses. Installing 0.1.0 and importing it by name fails with
  `ERR_MODULE_NOT_FOUND`. It type-checked, built, tested green, and `npm pack`
  listed every file; nothing exercised the artifact the way a consumer would.
  Fixed by writing `.js` in the source specifiers, and guarded by
  `scripts/verify-package.js`, which packs the tarball, installs it into a
  scratch project, imports it **by package name**, and calls something —
  now part of `prepublishOnly`.

- **`getUserRoles` scanned only the 100 newest role documents** for its email
  fallback, matching client-side. On a host with more roles, a principal whose
  grant fell outside that window silently resolved to anonymous —
  indistinguishable from having no access. Now an indexed query.
- **Revocation by uid was undone by the read path.** The email fallback wrote
  the uid back into `userIds` "for future fast lookups", making it a cache
  wearing a grant's costume: removing a uid was re-granted on the next request,
  by a write that happened during a *read* and so appeared in no audit of
  writes.
- **ID tokens were not checked for revocation.** A revoked or disabled session
  kept full access for up to an hour.
- **`roles[0]` of a two-document query.** A principal granted `author` in one
  role document and `admin` in another got whichever `_created desc` ordered
  first — a nondeterministic answer to "who is this". Roles are now unioned.
- A parked upgrade took the library **offline**: the registry loaded only
  `active` grants, and parking sets `pending`. A safety prompt that causes an
  outage teaches operators to approve without reading.
- Approving a parked upgrade `500`d — approval re-POSTs the same version, and
  `batch.create` rejects an existing document.
- `/install` attributed installs to `userRoles.userIds[0]`, which is a union
  across role documents and could name the wrong person in the ledger.

### Changed

- **Capability manifest shape settled** (#11): a map keyed by namespaced name,
  with `access` rules **inside** each declaration so the existing diff catches a
  widening from `admin` to `public` the same way it catches `maxBytes`
  growing. Unrecognised kinds are refused rather than granted; enforcement is
  not built, and the install response reports `unenforced: [...]` rather than
  implying a live power.
- `lte`/`gte` added to the visibility vocabulary — without them it could not
  express a ceiling, which is the most common capability constraint. They deny
  on type mismatch rather than coercing.

## 0.1.0 — 2026-09-17

Initial publish of the decision kernel, to claim the name.
