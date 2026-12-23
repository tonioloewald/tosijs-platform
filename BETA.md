<!--{"title": "Getting started", "pin": "top", "order": 1, "description": "Stand up a host on a blank Firebase project, claim it, write a manifest and install it."}-->

# service-compris — standing up a host and installing onto it

The walkthrough for the **repository**: take a blank Firebase project, deploy
this repo onto it, claim it, install a library, and give an agent its own
identity. Nobody hands over a secret, and nobody deploys a function per feature.

As of 0.2.0 this runs in production: tosijs-virta's host and loewald.com. Every
flow below is verified end to end against a real deployed host on each change
(`scripts/verify-*.js`, seven ceremonies; they need password sign-in, so run
them on a throwaway host provisioned with `--test-password-signin`). Read
[What is NOT ready](#what-is-not-ready) before you design around something.

(The file keeps the name BETA.md because other projects link to it.)

---

## 1. Stand up a host

```bash
git clone https://github.com/tonioloewald/tosijs-platform
cd tosijs-platform && bun install

# Dry run first — it changes nothing and reports exactly what it would do.
bun scripts/provision-sandbox.js --alias mine --project <id> --profile platform
bun scripts/provision-sandbox.js --alias mine --profile platform --apply
```

`--profile platform` gives you the platform routes and nothing else — no
loewald.com functions, no seeded blog content. (Your project does get two
placeholder secrets, `gemini-api-key` and `chatgpt-api-key`: the firebase CLI
refuses to deploy until every secret the source declares exists, deployed or
not. A host that shares an app's project declares none, below.) **Your host
starts empty**: roles arrive through the claim ceremony, collections through an
install. Drop the flag only if you want this repo's own site too.

This links billing, enables the APIs, creates Firestore and a web app,
generates the client config, deploys, grants the public invoker bindings, and
seeds. It is idempotent — re-running is safe.

**Choosing a region.** The functions run in us-central1 unless you choose
otherwise. For a host whose data stays in the EU, for example:

```bash
bun scripts/provision-sandbox.js --alias mine --project <id> --profile platform \
  --location europe-west1 --functions-region europe-west1 --apply
```

`--location` places the Firestore database; `--functions-region` places the
functions. The provisioner records the functions' region as `HOST_REGION` in
the host's `functions/.env.<alias>`. From then on the functions deploy there,
the client config points there, and every script finds the host there. Hosting's
rewrites follow the functions by themselves. Choose the region when you first
provision: the provisioner refuses to change one it has already recorded.
Moving a live host deletes its functions in the old region and creates them in
the new one, so their URLs change under every client. That's a deliberate
operation of its own.

**Sharing a project with an app: only for a low-risk or development host.** A
production host has a Firebase project of its own, or is its project's only
backend: an app whose clients use only Auth and the host needs no second
host, just this one in its project. Sharing exists because Blaze billing limits
the number of projects, not because it is a good design: a shared host's
separation from the app is enforced only by code, and the project's user pool,
runtime service account and logs are shared (see the end of this section).
When sharing really is needed, the host runs as a service account of its own,
limited to its own database and bucket. That isn't built yet, so the
provisioner will refuse a new shared host until it is.

**An app's backend, in the app's project.** When an app's clients use only
Auth and the host, the host can simply be that project's host. It owns the
default database, bucket and functions codebase, and leaves Hosting to the app:

```bash
bun scripts/provision-sandbox.js --alias <host> --project <app's project> --profile platform \
  --site none --functions-region <region> --apply
```

That records `HOST_SITE=none` (alone, beside `HOST_REGION`). The host then
deploys only the platform's functions, our rules and indexes on its database,
and no site, and its source binds no site function and declares no secrets.
The app's Hosting reaches the platform's pages (`/install`, `/claim`,
`/authorize`, `/feed`) through its own rewrites.

For a low-risk or development host, it can go into a Firebase project an app
already uses, so the app's own sign-ins are the host's. The provisioner refuses
`--shared` for a new host (D31, #4906); an existing shared host re-provisions. It must not deploy over
the app. Our rules are deny-all and would cut off the app's clients. And a
`--force` deploy deletes every function in its codebase, and every index in its
database, that its source doesn't name. So a shared host owns its own of each:

```bash
bun scripts/provision-sandbox.js --alias sync --project <app's project> --profile platform \
  --shared sync --location europe-west1 --functions-region europe-west1 --apply
```

This records, beside `HOST_REGION`:
- `HOST_DATABASE=sync`, a named Firestore database;
- `HOST_BUCKET=<project>-sync`, a bucket of its own, linked to Firebase;
- `HOST_CODEBASE=sync`;
- `HOST_SITE=none`, meaning no Hosting. `--site <id>` gives it a second site
  instead.

`bun scripts/deploy.js --alias sync --i-own-this-host` then deploys from a
generated `firebase.sync.json`. (The provisioner marks a platform host
`consumer`, which is why the flag is needed.) The config names only those
resources, and only the platform's functions. Its storage rules let clients
reach nothing directly; the host serves its files through `/blob`.

What the deploy and the provisioner check first, and refuse on:
- **Function names.** A function belongs to one codebase per region. The
  firebase CLI does not refuse a same-named function of another codebase: it
  silently takes it over. So both scripts list the region's functions first,
  and refuse if any of ours is already the app's (`doc`, `docs`, `user`,
  `hello`, `claim`, `install`, `token`, `authorize`, `blob`, `outbound`,
  `signin`, `run`).
- **Whose database this is.** The database the deploy would write must carry
  this host's marker, naming its alias, even under `--i-own-this-host`. A host
  whose `.env` went missing would otherwise aim at the app's (default)
  database. Every other script that writes to a host (claims, resets,
  migrations, seeding, URL signing) checks the same marker by the same rule.
- **Half-shared settings.** Set all four or none: a named database with the
  default codebase would still delete the app's functions.
- **Existing resources.** An existing database or bucket of the chosen name is
  refused unless it is already this host's. So is the app's default bucket or
  site named as the host's.

A shared host also writes no `roles` claim: Auth is one user pool per project,
and the claim would reach the app and every other host there.

**Its isolation from the app is in code, not in IAM.** The host runs as the
project's default compute service account, which is normally the app's runtime
identity too, with access to the whole project. Provisioning also grants that
account Token Creator on itself, which `/blob`'s signed URLs need; the app's
functions gain that ability as well. A host-only service account is required
before any new shared host (D31); the one shared host today is moving to be its
project's own host.
- **Sign-in on a shared host** (`/signin`, once the host names an email
  sender) creates accounts in the app's user pool, and can sign in as any
  account in it, since custom tokens are valid project-wide.
- **The outbound log exclusion** goes on the project's `_Default` sink. Its
  filter names the `outbound` service, so it would also silence an app's own
  Cloud Run service of that name.
- **Provisioning enables** `compute.googleapis.com` in the project.

**One step it cannot do:** enabling Google sign-in needs an OAuth client that
Firebase only provisions through console flows. The script prints the exact URL
and stops rather than pretending. Until you click it, nobody can sign in.

(`bun run initial-deploy` is the older path. It predates the invoker-binding
step below, so prefer the provisioner.)

**To try it on your machine first,** with no Firebase project: `bun run
serve:local` runs the whole platform in one Bun process, on SQLite and a files
folder, at port 5001. Sign in as anyone at `/__dev/login` (this machine only).
`bun run import:local -- <backup dir> [--data .local]` loads a `bun run backup`
snapshot into it.

Two operational things that will bite you otherwise, both learned the hard way:

**Deploying afterwards: `bun run deploy`** (or `bun scripts/deploy.js --alias
<yours>`). It deploys the WHOLE set in the right order: Firestore rules and
indexes, then functions, storage rules and hosting. Then it checks from outside
that every endpoint runs our code, the bucket root can't be listed, and the
site serves. `firebase deploy --only …` still works, but it deploys only what
you name, and a release that changes rules and code together (0.3.0 did) must
ship both.

**Deploy indexes before functions** (`bun run deploy` does). `getUserRoles` finds
a sign-in's roles by querying `role.persons`, and an invitation by querying
`role.contacts`, and each needs a composite index. Without them the query
throws and **every sign-in 500s**. Firestore takes some minutes to build a new
one, and deploying the functions sooner has the same effect: `bun run deploy`
waits until every index is ready.

```bash
firebase deploy --only firestore:indexes   # first
gcloud firestore indexes composite list    # until every STATE is READY
firebase deploy --only functions           # then
```

**Every endpoint is publicly invocable, declared in code** (0.4.0+:
`invoker: 'public'`, see `functions/src/endpoint-options.ts`), so every
deploy re-applies it. There is no IAM step to remember, and one that was lost
(a Cloud Run 401/403 with an HTML body from Google, before our code runs) is
fixed by redeploying that function. The deploying account needs permission to
set IAM policy on Cloud Run services, which a project owner has.

"Publicly invocable" is not "publicly authorized" — the function's own RBAC
still runs. The tell that you are looking at *our* 401 rather than Google's:
ours carries `access-control-allow-origin` and `x-ratelimit-*` headers.

---

## 2. Claim it

A fresh host has nobody privileged. There is no first-run secret to leak,
because the proof of ownership is **being able to write the datastore** — which,
per DECISIONS D3, already outranks anything this system can enforce.

```bash
bun scripts/claim.js --alias mine
# → claim armed for you@example.com … and your browser opens the claim page
```

Sign in with Google on that page and click **Claim**. Your account is now the
host's `configurator`. That is the whole ceremony. (A sign-in by email link or
password is refused: it would be too weak to use the role.)

What the command did, with your operator credentials: it asked the host for its
claim nonce, wrote it into `system:claim/current` as the proof, and **bound it
to your email** (`--for someone@else.com` to arm it for another person). Only
that verified account can complete the claim, and only within the hour. The
nonce rotates on success, so the ceremony is not replayable, and it is
re-runnable as break-glass if the configurator loses their account.

**By hand**, if you would rather see every step (it is the same ceremony):

```bash
curl https://<region>-<project>.cloudfunctions.net/claim   # us-central1 unless you chose a region
# → { "nonce": "…", "writeTo": { "collection": "system:claim", "document": "current", "field": "proof" } }
```

Write that nonce into the `proof` field of `system:claim/current` — Firebase
console, `gcloud`, or admin credentials (`firestore.rules` is deny-all, so no
API path reaches that document). Optionally add a `for` field with the one
email allowed to claim. Then, with a real Firebase ID token (sign in at
`https://<your-project>.web.app`, then `await fb.auth.currentUser.getIdToken()`
in the browser console; in Safari wrap it in `copy(...)`):

```bash
curl -X POST -H "Authorization: Bearer $ID_TOKEN" .../claim
# → { "ok": true, "granted": "configurator" }
```

> Scripting the write yourself? A Firestore REST `PATCH` **without**
> `updateMask` replaces the whole document and wipes the nonce you are trying to
> match. Use `?updateMask.fieldPaths=proof` (and `&updateMask.fieldPaths=for`).

---

### Give someone else a role

A role belongs to a **person**, not to a sign-in (D34). The owner invites
someone by writing a role document that names their address and nobody yet:

```json
{ "name": "Ada", "roles": ["editor"], "persons": [],
  "contacts": [{ "type": "email", "value": "ada@example.org" }] }
```

- **The first sign-in that proves the address accepts it.** The platform puts
  that sign-in's person in `persons` and the time in `accepted`. A sign-in made
  by pairing can't accept one, and neither can an unverified address.
- **From then on the role is the person's.** The address alone grants nothing,
  so whoever holds it later gets no role.
- **To revoke,** take the person out of `persons`, empty `roles`, or delete the
  document. Taking out only the contact revokes nothing. An accepted document
  whose `persons` is emptied stays revoked. Writing it afresh without
  `accepted` invites the address again.
- **Invite one person per document.** The first to accept it closes it.
- Agent tokens carry their owner's roles, within the token's own limits.

### How strongly they must sign in

A role is used only from a sign-in strong enough for it (D34):

| Role | Needs at least | From any of the person's sign-ins? |
|---|---|---|
| author, editor | an email link, password, phone or emailed code | yes |
| admin | the same | no |
| developer, configurator, owner | Google, Apple, Microsoft or GitHub | no |

- **"No" means only from a sign-in the person has authorised.** With one way
  in, it is authorised the first time it uses such a role. A way in added
  later isn't until they say so (`authorise`, §5d), so a forgotten address that
  someone else takes over never reaches the site. A paired device carries no
  role at all.
- **A role a sign-in is too weak for is withheld, and no answer says so.** An
  owner who signs in by email link gets what anyone without a role gets, with
  whatever writing roles they also hold.
- **Changing who holds a role** also needs a sign-in from the last five
  minutes. The refusal says so: `403 forbidden` with `requires: { level, fresh }`.
  So does changing how you sign in, for someone who holds a role, and
  authorising a sign-in.
- **A host can ask for more, never less,** in `functions/.env.<alias>`:

```bash
ROLE_LEVELS=owner:two-factor,editor:provider   # basic, provider, two-factor or passkey
STRONG_ROLES=author,editor                     # only from an authorised sign-in
WEAK_ROLES=admin                               # from any sign-in: admin is the only one you may open
ACT_LEVELS=assign-roles:two-factor             # or approve-install, change-sign-ins, authorise-sign-in
```

  An entry that would lower a floor, or that it doesn't know, is ignored, and
  the log says which. `passkey` is a level nothing reaches yet.

## 3. Write a manifest

A manifest is plain JSON — collections, schemas, access rules. No builders, no
closures, no deployment.

```json
{
  "manifest": 1,
  "name": "virta",
  "version": "1.0.0",
  "collections": {
    "virta:task": {
      "schema": {
        "type": "object",
        "properties": { "title": { "type": "string" }, "state": { "type": "string" } },
        "required": ["title"]
      },
      "unique": ["slug"],
      "derive": [{ "op": "slug", "to": "slug", "from": "title", "when": "absent" }],
      "access": [
        { "role": "public", "read": "ALL", "list": "ALL" },
        { "role": "author", "write": "ALL" }
      ]
    }
  }
}
```

Rules worth knowing before you write one:

- **Collections must be namespaced** `yourname:whatever`. A bare name belongs to
  the platform, always. `:` is the namespace separator — not `/`, which already
  separates sub-collections.
- **`access` is an ARRAY, not a role-keyed object.** Grants are joined as a
  lattice, so order is meaningless; the array makes that explicit. Holding more
  roles never grants less.
- **Code is `procedures`, and nothing else.** Collections, rules and
  capabilities are declarative. The one executable part is `procedures`: stored
  ajs that runs with only the capabilities it declares and installs only when
  its own tests pass ([§5e](#5e-stored-procedures-and-purchases-from-the-app-store),
  D30). A `functions` key is a hard failure, not an ignored field — silently
  dropping the executable half of your manifest and reporting success is the
  worst available outcome.
- **Schemas are checked for keywords the validator silently ignores.** If your
  schema uses one, the install is refused rather than accepted-and-unenforced.
- **`derive` fills fields on each write**, in order: `slug` (`to`, `from`,
  `when`: `"absent"` or `"always"`), `shortId` (`to`, `length` 1 to 64), `now`
  (`to`), `principal` (`to`, `field`: `"person"`, `"name"` or `"roleId"`,
  and `required`) and `constant` (`to`, `value`). All but `constant` fill only an
  empty field. With `"required": true`, `principal` refuses a write that would
  leave the field empty: a byline must name someone. Each op takes only its
  own keys, so a misspelled one is refused at install, not ignored.
  - **The schema may require a derived field.** The caller's content is
    checked with the derived fields not required (their types still are),
    and the whole schema is checked again on what the derive filled.
- **`account` names the field that says whose a row is** (`"account":
  "owner"`). The host fills it with the writer's person when the row is made,
  so a client leaves it out. A write that names anyone else is refused, and it
  never changes afterwards, whoever edits the row. The rows go when that person
  deletes their account (`delete-account`, §5d). Declared, never guessed: a
  field that only records who created a shared row must not take the row with
  it. Not on storage areas yet. Adding, changing or removing it in an upgrade
  waits for approval, since it changes what deleting an account removes.
- **Which rows a role sees is a `visible` rule** on its `read` or `list`:
  `{"field": "tags", "op": "includes", "value": "public"}`, combined with
  `all`/`any`. Put `"principal": "person"` in place of `value` to compare a row to
  the caller: `{"field": "owner", "op": "eq", "principal": "person"}` keeps each
  person to their own rows, and `{"field": "readers", "op": "includes",
  "principal": "person"}` limits a row to the people it names. A signed-in caller
  without a role document holds no roles but is still a person, so a `public`
  grant with that rule is enough for per-person data; anonymous matches
  nothing. A rule with a key the platform doesn't know, or a comparison with
  nothing to compare to, is refused at install.
- **A person is not a sign-in** (D34). The platform keeps an id for each person,
  apart from the ways they sign in, so their rows are theirs whichever way they
  do. A collection that declares `account`, or whose rule or `derive` names the
  person, makes the caller's person on their first write there, and two first
  writes that race make one. A sign-in that proves nothing (Firebase's
  anonymous sign-in) gets no person and matches no such rule.
  - **`"uid"` is the older spelling of `"person"`,** in a rule's `principal` and
    a derive's `field`. Until 0.9.0 it meant the sign-in's own uid. Nothing
    compares a row to a uid now, and a manifest that says `"uid"` needs no new
    version.
- **`"principal": "attr.<name>"` compares a row to one of the caller's
  attributes**: named values on their role document, such as
  `"attributes": {"org": ["acme"]}`. Only the owner writes role documents, so
  only the owner sets attributes, and an agent token inherits its owner's.
  `eq` holds when the row's field is one of the caller's values, and
  `includes` when the row's list holds one. A caller without the attribute
  matches nothing. So `{"all": [{"field": "org", "op": "eq", "principal":
  "attr.org"}, {"field": "audience", "op": "includes", "value": "external"}]}`
  shows outside requesters only their own organisation's rows marked for them.
  A name starts with a lowercase letter and has up to 32 letters, digits or
  `_`; a principal holds at most 8 attributes of up to 16 values each.
- **Every level of a rule takes only its own keys**: a rule `role`, `read`,
  `list`, `write`; a read or list grant `visible` and `project`; a write grant
  `visible` and `accept`; a visibility node is one leaf, one `all` or one
  `any`. Anything else is refused at install, and a grant installed before
  that check refuses every row.
- **Who may write which rows is a restricted `write` grant**: `{"visible":
  <rule>, "accept": <schema>}`. A write passes when the rule holds on the
  stored row (if any) and on the row being stored, and the schema accepts the
  content, so `{"visible": {"field": "owner", "op": "eq", "principal": "person"},
  "accept": …}` on `public` lets each account write its own rows and nobody
  else's. Someone else's row answers 404, like a missing one, to a read, an
  update and a delete alike. Don't use a
  `public` `write: "ALL"` with `derive: principal` for this: the derive fills
  only a missing field, so anyone could name someone else as the owner. Ids
  are first come, first served, so a create says whether an id is taken: it
  lands on a free id and answers 404 on a taken one, and a create the schema
  refuses answers 400 on a free id. `unique` checks every row, including ones
  the caller cannot see.
- **One row per person: the id rule and `@me`.** `_id` in a rule is the
  document's own id. It's read from its address, never from a stored field.
  So
  `{"all": [{"field": "owner", "op": "eq", "principal": "person"}, {"field": "_id", "op": "eq", "principal": "person"}]}`
  as both the read and the write rule gives each person one row, at their
  person's id. Nobody can create it first, so its owner's create always works.
  The rule applies on `/doc`, `/docs` lists, batches and deltas. For rows a
  person may have many of, use fresh, unguessable ids, and find them by listing.
  - **A client asks for it as `<collection>/@me`,** on `/doc` and in a `/docs`
    batch: `GET` answers 404 until there is one, and `POST` creates it, making
    the caller's person if they have none. A client never needs the person's id.
  - In a collection with this rule, the caller's own uid as the id means the
    same as `@me`, so an app built before 0.9.0 keeps finding its row.

---

## 4. Install it

```bash
bun scripts/install-manifest.js virta.json --production
# → proposed virta@1.0.0.   Confirmation code:  MKQD-XMN5
#   …your browser opens the approval page…
# → virta@1.0.0 → installed
```

Installing needs `configurator`, which is never carried by a token, so the
command line does not hold it. It **proposes** the manifest (no credentials),
and you approve it in the browser:

1. Check the page's **confirmation code** matches your terminal. That is what
   stops a link someone sent you being approved by reflex. Until you sign in,
   the page shows only the library's name, version and this code: the link
   alone reveals nothing of what it would install, wherever it gets forwarded.
2. **Sign in to review**, as the host's configurator. The page then shows
   what the manifest declares: every collection, grant, limit and capability,
   and each procedure's source in full. Beside each capability, the page says
   what this host actually lets it do. Any `description` the proposer wrote is
   shown as their words, not checked. Then the host answers with a dry run:
   new install or upgrade, from which version, or exactly why it would be
   refused. Nothing has changed yet.
   - **A second opinion:** "Copy review pack" copies one Markdown document to
     paste into another LLM or send to a reviewer. It holds the manifest, each
     procedure's source and description, the platform's rules, reference
     links and a suggested review prompt, and nothing of the host's. The
     proposer's text sits in fences it can't close, under a warning that it is
     data, not instructions. The same document is at
     `GET /install?action=review&request=<id>` with a configurator's ID token,
     while the request is pending.
3. Decide.
4. **Install** or **Deny**, with an optional **Why**: your notes, or the
   second reviewer's verdict pasted in. The host keeps it in its install log
   with the decision, so the record says why a version was refused, not only
   that it was (`GET /docs?p=install-log`, as a configurator or owner). A
   denial is logged when you deny signed in as a configurator; anyone holding
   the link may deny, which stops the install but logs nothing. On install, the host installs the manifest *it stored when you
   proposed it*, as you, and the command line prints the outcome.

A proposal lasts ten minutes and is single-use. Anyone can propose; only a
configurator can approve, and denying needs no sign-in.

The API underneath, if you are building your own client:
`POST /install?action=propose {manifest}` → `{requestId, code, url, expiresAt}`;
`GET /install?action=status&request=<id>` → `{status, result?}`;
`POST /install?action=preview|approve {requestId}` with a configurator's ID token.
The direct form still works with an ID token:

```bash
curl -X POST -H "Authorization: Bearer $ID_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"manifest\": $(cat virta.json)}" .../install
# → { "status": "installed", "name": "virta", "version": "1.0.0", "unenforced": [] }
```

`GET /install` lists what is installed. `DELETE /install?name=virta` revokes.

**Upgrades are additive-only.** Adding a collection or an optional field is
fine. Removing a collection, removing a field, newly *requiring* one, or
changing a unique constraint are refused as migrations rather than guessed at —
the newly-required case would make every already-stored document invalid.

**A published version's content is immutable.** Re-POSTing the same version is
normal (that is how an upgrade gets approved); re-POSTing *different* content
under the same version is a `409`.

**Revoking never drops rows.** The collections become unreachable; the documents
stay. A re-install restores the same library to the same data.

**The blog and the asset manager install the same way** (D28). They ship as
manifests in this repo, and a host has them only once installed:

```bash
bun scripts/install-manifest.js manifests/blog.json --production
# → blog:post, blog:page, and the storage areas blog:public and blog:private
bun scripts/install-manifest.js extensions/assets/manifest.json --production
# → the asset manager's storage areas, assets:public and assets:private
```

On a sandbox, use `--alias <yours>` in place of `--production`.

---

## 4b. Replicating a collection, and committing several documents at once

Two things an event log needs, both opt-in per collection:

```json
"envelope": { "seq": true, "requireAttribution": true }
```

`seq` assigns a monotonic `_seq` at commit, so a replica can resume:

```bash
curl '.../docs?p=virta:event&since=42&c=100'
# → { "rows": [...], "cursor": 57, "more": true }
```

`more` is returned rather than left for you to infer — a server may cap `c`
below what you asked, so **a short page is not the last page.** Timestamps
cannot do this job: two writes in one millisecond are indistinguishable, and
the stamps come from the function instance's clock, which drifts between
instances.

**The cost, so you can decide rather than discover it:** a total order
serialises writes to that collection, roughly one per second, through a single
counter document. That is what a total order *is* — sharding the counter would
restore throughput and destroy the ordering. An append-only log with one writer
is comfortably inside it; a bulk import is not. Hence opt-in.

**Declare `seq` before the first write.** An upgrade that turns it on — or off —
for a collection that already exists is refused: documents written before it
would have no `_seq`, and `since=0` would answer "nothing" while they sit there.
If you need it on an existing collection, install the log under a new name.

**A log should also be immutable.** `seq` promises an order; only `immutable`
promises the order is not rewritten:

```json
"virta:event": { "schema": {...}, "immutable": true, "envelope": { "seq": true }, ... }
```

Re-writing a stored document with identical content is a no-op (so a retried
commit is safe); with *different* content it is refused — `409 {"error":
"immutable"}`, and in a batch nothing is written. Without it, an upsert over an
existing id replaces the document and gives it a **new** `_seq`: every replica
that already folded it now sees the same id at two positions in the order, and
nothing errors. A replica cannot survive re-sequencing, so a collection you
replicate should not allow it. **Deletes are refused too** (`409
{"error": "immutable"}`): delete-then-recreate would land the same id at a fresh
`_seq`, and a replica never hears about a delete through `since=` anyway.
Removing a document from a log (a legal takedown, say) is the host owner acting
on the datastore directly. `immutable` may be added by upgrade, never dropped — the
documents already stored were written under the promise.

A retry that must be a no-op should be a `PUT` or an upsert through `POST /docs`
— an explicit `POST` asserts "not yet" and is refused with `exists` when the
document is already there, identical or not.

Several documents, atomically:

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"writes":[{"p":"virta:event/e1","data":{...}},{"p":"virta:event/e2","data":{...}}]}' \
  .../docs
# → { "status": "committed", "written": 2, "results": [{"p":"…","seq":58}, …], "unchanged": [] }
```

`results` lists what was written. `unchanged` lists the writes that were no-ops,
because the document already held exactly that, each with the `seq` it was
stored at. So a retried commit answers `written: 0` and hands back every seq
without a read per document (#5128).

All or nothing: one invalid document and **nothing** is written, not even the
valid ones beside it, and the sequence does not advance. Omit `method` and each
write is an **upsert** — create if absent, replace if present (refused, if the
collection is `immutable`), no-op if identical — which is an idempotent append
with no client bookkeeping. Naming
`POST` or `PUT` keeps the strict guard. Max 100 per commit; the same document
twice in one commit is refused.

## 5. Use it

```bash
# read  (GET/DELETE take ?p=)
curl '.../doc?p=virta:task/abc'
curl '.../docs?p=virta:task&c=20'

# write (POST/PUT/PATCH take the path in the BODY)
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"p":"virta:task/abc","data":{"title":"ship the thing"}}' .../doc
```

Your schema and access rules are enforced from the moment the install commits.
Rule changes propagate to every warm instance within seconds, via an epoch
counter — a revocation does not wait for a cache to expire.

### Read this before you debug a 404

**A `404` usually means "not allowed", not "not there".** Denials are opaque by
design: a protected document and a missing one must be indistinguishable, or
the error code itself becomes a way to enumerate what exists. Since 0.9.0 that
holds for an `admin`, `developer` or `owner` too (D35, #5069): only a trusted
caller sees the real `403`: a role holder signed in with 2FA or better, which
means an authenticator app as the second factor (#5030). Google alone or a text
message isn't enough. Anyone else gets the 404, and the server's log says what
refused.

So if a request 404s and you are sure the document exists, check in this order:

1. does your token's `collections` caveat cover that path?
2. does the method fall inside its `methods` caveat?
3. does any `access` rule in your manifest grant that role that method?
4. is the collection actually installed — `GET /install`?

Post-authorization errors are *not* opaque, because by then you have already
proved access: `403 document already exists`, `403 cannot update non-existent
document`, and `400` with schema details all say what they mean, to a
signed-in caller. An unsigned caller gets one answer for every failure, the
`404` above (D35, #5064).

### The rest of the request surface

| | |
|---|---|
| `/docs?p=…` | `c` limit (default 10), `f` comma-separated fields, `o` order — `o=date(desc)` |
| `modifiedAfter` | `/docs?p=virta:task&modifiedAfter=2026-12-05T09:00:00Z`: documents edited after that time, newest first. A date alone, or a time with `Z` or `±hh:mm`; a bare time is refused, since it would be read in the server's zone |
| `field=value` lookups | `/doc?p=virta:task/slug=ship-it` — only for fields in `unique` or `tagFields` |
| sub-collections | `virta:task/abc/comment/xyz` works; declaring one in a manifest does not yet |
| reserved fields | `_id`, `_collection`, `_path` are stripped from writes. `_created`, `_modified`, `_seq`, `_by` are endpoint-managed — stamped on the document and **hidden from your schema**, so `additionalProperties: false` works. You cannot set them. |
| provenance | every write carries `_by: {uid, role, name, token?, label?}`. Unforgeable. All of one person's agents share a `uid` — the token **label** is what tells them apart, and from their human. |
| errors | `{"error": "<stable code>", "message": "<prose>", "details"?: […]}`. Switch on `error`; the prose may be reworded. The codes are listed in [Errors](#errors) below. |
| rate limit | 100 requests/minute per IP: `429 {"error":"rate-limited"}` with `Retry-After`. A bulk import needs to pace itself. |
| unchanged writes | a PUT whose content matches returns `200 unchanged …` and does **not** re-stamp `_modified` |

### Errors

Every error has the same shape, `{"error": "<code>", "message": "<prose>", …}`.
**The codes below are the 0.2.x contract.** Switch on `error`, never on
`message`. A new code is a minor release.

| `error` | HTTP | When | Retry? |
|---|---|---|---|
| `bad-request` | 400 | The request is malformed: no `p`, a bad body, an unsupported method. | No: fix the request |
| `unauthenticated` | 401 | The endpoint needs a principal and none was presented (`/install`, `/token`, `/claim`, `/authorize`). | After signing in |
| `forbidden` | 403 | A **trusted** caller lacks this access: a role holder signed in with 2FA or better. Everyone else gets `not-found` instead. | No |
| `not-found` | 404 | Missing, **or not visible to you**: opaque on purpose (see above). | No |
| `exists` | 403 | `POST` to a document that exists. Use `PUT`, or an upsert through `POST /docs`. | No |
| `missing` | 403 | `PUT`/`PATCH` on a document that does not exist. A `DELETE` of one is `not-found`, unless the caller is trusted. | No |
| `schema` | 400 | The body fails the collection's schema. `details` lists `{path, message}`. | No: fix the body |
| `validate` | 400 | The collection's transform refused the write. | No |
| `unique` | 400 | A `unique` field is missing, not a string or number, or already used. | No |
| `unattributed` | 403 | The collection requires attribution (`envelope.requireAttribution`) and the caller has no principal. | After signing in |
| `immutable` | 409 | A changed rewrite, or a delete, of a document in an `immutable` collection. An identical rewrite is a no-op instead. | No |
| `refused` | 400 / 403 | An install, token, claim or batch decision refused the request. `problems` lists why. | No: fix what it names |
| `conflict` | 409 | Re-installing a published manifest version with different content; or a sign-in that can't be removed or withdrawn as things stand (`message` says why). | No: change what it names |
| `address-taken` | 409 | Linking an address that already signs in to another account. Nothing changed. | No: use that account, or another address |
| `not-sequenced` | 400 | `since=` on a collection without `envelope.seq`. | No |
| `rate-limited` | 429 | More than 100 requests/minute from one IP. | Yes, after `Retry-After` |
| `too-large` | 413 | A file exceeds its storage area's `maxBytes`, or the endpoint's upload limit; or a document would be over 1 MiB, or hold one string over 1,048,487 bytes (Firestore's limits, enforced on every store since 0.8.1). | No |
| `unsupported-type` | 415 | A file's content type isn't in its storage area's `contentTypes`. | No |
| `internal` | 500 | Something failed on the host. | Yes |

A `POST /docs` batch refuses with the same codes and statuses as `/doc`. It
names the document in `p`, and nothing in the batch is written.

---

## 5b. Store files

A **storage area** is a collection whose documents describe files. Declare one
in your manifest like any collection, with `blob` limits instead of a schema
(the schema defaults to the file-metadata schema):

```json
"virta:files": {
  "blob": { "maxBytes": 10485760, "contentTypes": ["image/*", "application/pdf"] },
  "access": [
    { "role": "public", "read": "ALL", "list": "ALL" },
    { "role": "author", "write": "ALL" }
  ]
}
```

The area's access rules are the file's access rules: `read` to fetch a file,
`list` to list them, `write` to upload, replace, move or delete. **Public vs
private is not a setting; it is derived.** An area where `public` has
unconditional `read` is public; anything else is private.

```bash
# upload (or replace) — the body is the file; Content-Type is required
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: image/png' \
  --data-binary @logo.png '.../blob/virta:files/brand/logo.png'
# → { "status": "stored", "path": "brand/logo.png", "bytes": 5120, "sha256": "…" }

curl '.../blob/virta:files/brand/logo.png'                     # fetch
curl -X DELETE -H "Authorization: Bearer $TOKEN" '.../blob/virta:files/brand/logo.png'
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"op":"move","from":{"area":"virta:files","path":"a.png"},"to":{"area":"virta:files","path":"b.png"}}' \
  .../blob

curl '.../docs?p=virta:files&c=50'                              # list: the metadata documents

# copy a file from a legacy folder (blog/, public/, users/) into an area, on the server
curl -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"op":"import","from":"blog/Character Sheet.pdf","to":{"area":"virta:files","path":"Character-Sheet.pdf"}}' \
  .../blob
# → { "status": "imported", "path": "Character-Sheet.pdf", "bytes": 5120, "sha256": "…" }
```

What to know:

- **Size and hash are measured by the server**, never taken from the client.
  Re-uploading identical bytes returns `unchanged`; changed bytes return
  `replaced`. A move never overwrites: an occupied destination is `403 exists`.
- **Metadata is written only through `/blob`.** A `/doc` or `/docs` write to a
  storage area is `403 refused`, so a metadata document always means the file
  exists. Each one carries `_by` provenance like any document.
- **`import` copies, on the server.** The original stays where it is. Nothing
  is downloaded or re-uploaded, so only the area's own limits apply. It never
  overwrites, and repeating it with the same file answers `unchanged`.
- **Paths** are `/`-separated segments of letters, digits, `.`, `_` and `-`,
  each starting with a letter or digit, 512 characters at most. No spaces.
- **Limits:** `413 too-large` over the area's `maxBytes`, or over the endpoint's
  own 25 MB ceiling, which no area can raise. `415 unsupported-type` outside
  `contentTypes`. The type may be exact (`application/pdf`) or a family
  (`image/*`). Omit `contentTypes` to allow any.
- **Delivery.** A fetch is either a `302` to a signed Cloud Storage URL or the
  bytes streamed by the function. Both are correct; which one you get depends
  on the host. Signing needs the functions service account to hold "Service
  Account Token Creator" on itself, and the bucket to allow cross-origin reads
  of the signed response; `bun scripts/enable-signing.js --alias <host>` sets
  up both (new hosts get them from the provisioner). Without signing the host
  streams, and logs once that it is doing so. A redirect is never cached (`no-cache`): it names
  one version of the file, which a replace deletes. Streamed public files cache
  for five minutes (`public, max-age=300`); private ones are
  `private, no-store`, and a signed link to one lives for five minutes.
- **A content type is exactly one type**, `type/subtype` (parameters like
  `; charset=` are dropped). A list such as `image/png, text/html` is `400`.
- **Streamed files come from your site's origin**, so they are sent `nosniff`
  and served under a **sandbox CSP**: an uploaded SVG cannot run script as your
  site. Through Hosting, every streamed file is sandboxed (images, media and
  PDFs still display). Called directly, the function sandboxes all but inert
  media.
- **Files are reachable only through `/blob`.** Area objects share the default
  bucket with the legacy folders. Everything else that reads the bucket —
  `storage.rules` for direct client access, and `/stored` — reads only an
  allowlist of legacy folders (`blog/`, `public/`, `users/`), so an area is out
  of their reach by construction. Deploy `storage.rules` with the functions.
- **The sandbox comes from Hosting.** Hosting's site-wide CSP replaces a CSP
  set by a function, so `firebase.json` has a header rule sandboxing
  `/blob/**` and `/stored/**`, placed after the site-wide one. Keep it if you
  change your headers.
- **Denials are opaque**, as everywhere: a private file you cannot read is a
  `404`, the same as a missing one.
- **Hosting:** a host serving `/blob` from its own domain needs the rewrite
  `{"source": "/blob/**", "function": "blob"}` in `firebase.json`, **before**
  any catch-all rewrite.

An area can be `immutable` (files cannot be replaced, moved out or deleted:
`409 immutable`). Whether an area stores files is fixed at install: an upgrade
cannot turn a collection into a storage area or back.

---

## 5c. Read public feeds (the `outbound` capability)

A web app that reads RSS or Atom feeds needs a server: most feed hosts send no
CORS header. Declare what your site may have the host fetch:

```json
"capabilities": {
  "rss:feeds": {
    "kind": "outbound",
    "accept": ["rss", "atom"],
    "maxBytes": 15000000,
    "perHostPerMinute": 120,
    "access": [{ "role": "public", "use": "ALL" }]
  }
}
```

Your site then calls
`GET /outbound?capability=rss:feeds&url=<the feed's URL>`.
- **Who:** whoever `access` admits. `public` is everyone, signed in or not.
  Without an `access` rule, nobody.
- **What it fetches:**
  - one public URL per call, on port 80 or 443;
  - every address the name resolves to must be public, and each redirect is
    checked again: at most 5, 10 s a hop;
  - the connection goes to the address that was checked, so a name that
    answers public, then private, can't slip between the check and the fetch
    (DNS rebinding);
  - `host` (optional) pins it to one host.
  - never a URL carrying a user name or password.
  - **every redirect answers to the same rules as the URL asked for:** the
    `host` pin, the `access` rules (with the redirect's own url and host), what
    `refuse` lists, and `perHostPerMinute`, counted for the host redirected to.
- **What it never fetches (`refuse`, optional):** private feeds, as your app
  defines them. A match answers `403` before anything is fetched, and every
  redirect is checked again:
  ```json
  "refuse": {
    "hosts": ["patreon.com", "supercast.com"],
    "queryNames": ["auth", "key", "token", "secret"],
    "pathSegments": ["private"]
  }
  ```
  - `hosts`: the host or any subdomain of it.
  - `queryNames`: a query parameter whose name contains the word, ignoring
    case, so `key` also refuses `apiKey`.
  - `pathSegments`: a whole path segment, ignoring case.
  - Plain lowercase strings only, at most 100 of each.
- **What it answers:** only a body that is one of `accept`. The body is sniffed
  from its first 4 KB, not taken from the Content-Type, because servers
  mislabel feeds. Anything else is `415`.
  - The answer is inert: `text/plain` with the feed's charset, nosniff, a
    sandboxing CSP, and served as an attachment.
  - Up to `maxBytes` (20 MB at most); over it is `413`.
  - Each target host is fetched at most `perHostPerMinute` times a minute,
    counted in each instance's memory; over it is `429`.
- **Only your site can read it:** there is no CORS header, so another
  origin's page cannot read the answer.
  - Reach it same-origin through a Hosting rewrite:
    `{"source": "/feed", "function": {"functionId": "outbound", "region": "<the host's region>"}}`.
    That works from the app's own site when the host shares its project.
  - **Check your Hosting headers.** Hosting replaces a function's headers with
    its own, so a site-wide `Access-Control-Allow-Origin: *` rule would make
    `/feed` readable from any site. This repo's `firebase.json` has a later
    `/feed` rule that overrides it with an origin no page has; an app with its
    own Hosting config needs the same, or no CORS rule covering `/feed`.
  - An answer anyone could have had is cacheable at the CDN (`public,
    max-age=300, s-maxage=900`).
- **No record:**
  - no copy is stored, and the code logs no address;
  - Cloud Run would log each request's URL, so every functions deploy adds an
    exclusion for the `outbound` function's request log to the project's
    `_Default` log sink, through a predeploy hook
    (`scripts/ensure-log-exclusion.js`), and refuses to deploy when it can't.
    That needs gcloud signed in as someone who may update the project's log
    sinks (`logging.sinks.update`; owners may). Other sinks aren't checked yet
    (#4882).
- **Not enforced yet:** a `use` that narrows the arguments with `project`
  admits no one, and only `visible` conditions on `url` and `host` are
  evaluated.
- **Older declarations:** an `outbound` declaration without `accept` (a
  webhook's `host`, declared ahead of time) stays inert, and the install
  response lists it under `unenforced`.

---

## 5d. Sign in inside a native app (an emailed code)

Inside a native shell (a WKWebView, an Android WebView), Google's popup or
redirect can't happen, but `signInWithCustomToken` can. So a host can sign
people in with a code sent to their email:

```js
await fetch(`${functionsBase}/signin`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'send', email }) })                 // → { sent: true, expiresInSeconds: 300 }
const { customToken } = await (await fetch(`${functionsBase}/signin`, { method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ action: 'verify', email, code }) })).json()
await signInWithCustomToken(auth, customToken)
```

The session is an ordinary one: its ID token carries the address, verified, so
roles resolve as for any signed-in person.
- **The code:** six digits, good once, for 5 minutes, with 5 tries. At most 5
  codes an hour go to one address.
- **A link, too** (when the host sets `SIGNIN_LINK_PAGE`): the email also
  carries `<page>#email=<address>&code=<code>`, for signing in on the device
  that opens it. Your page reads the fragment and calls `verify` with them, as
  if they were typed: the same code, the same five tries, used up either way.
  The fragment is never sent to a server or in a Referer, so the code stays out
  of request logs, CDN caches and scripts' referrers. Have the page ask for a
  tap ("Sign in as …") before it calls `verify`: mail scanners open links, and
  some run the page.
- **What's stored:** only a salted hash of the code, under a hash of the
  address.
- **No account oracle:** `send` answers the same whether or not the address
  has an account.
- **New and unverified accounts:** a new address gets an account, created
  verified. An unverified account with the address is taken over by whoever
  proves it, which stops account pre-hijacking. Its sign-in methods and profile
  are reset: every other sign-in provider (a linked Google account, a phone) is
  unlinked, second factors and the profile's name and photo are cleared, any
  password is replaced, and its sessions end. (Its person,
  and what they hold, stay with it.)
- **Turning it on:** it's off until the host has a sender. Set one in
  `functions/.env.<alias>`:
  - `EMAIL_SENDER=test` sends nothing. It keeps each message in `system:outbox`
    in the host's database for 15 minutes, longer than the code in it lasts,
    where `bun scripts/read-outbox.js --alias <host> --to <email>` prints the
    latest. Each send deletes older messages, and Firestore's TTL policy
    (`firestore.indexes.json`) deletes the rest, usually within a day. **Not for
    real users:** anyone with the datastore can read their codes, and anyone can
    make the host keep an address for that while, since `send` is public. A real
    provider comes before sign-in ships. Before 0.9.0 it kept every message for
    good (#5171). `bun scripts/clear-outbox.js --alias <host>` counts what's
    left, and `--apply` deletes it.
  - `SIGNIN_APP_NAME=<name>` (optional) names the app in the email's subject.
  - `SIGNIN_LINK_PAGE=https://<your site>/code` (optional) is the page that
    completes a sign-in from the link: an https URL with no query or fragment.
    Without it, the email carries the code alone.
- **The functions' identity:** it mints tokens with the functions' service
  account, which the provisioner already lets sign (step 5c).

### Sign in another device by QR code (pairing, D33)

A device that is signed in signs in another: the new one shows a QR code (and
an eight-character code for typing), the signed-in one approves, and the new
one has a sign-in of its own, on the same person: the same library, purchases
and rows (D34). It carries **no role**, whoever approves it. Set `SIGNIN_PAIR_PAGE=https://<your
site>/pair` (the page your QR opens) in `functions/.env.<alias>`; pairing is off
without it. It needs no email sender.

```js
// The new device (signed out):
const { key, code, redeem, link } = await post({ action: 'pair' })  // show link as a QR, and code
// … poll every ~2 s with what only this page holds:
const r = await post({ action: 'redeem', key, redeem })  // 202 { pending }, 200 { customToken }, or 410
// The signed-in device (with its ID token), from the QR's #k=<key> or the typed code:
await post({ action: 'inspect', key })   // → { requester: { device: "Safari on macOS", at }, expiresInSeconds }
await post({ action: 'approve', key })   // → { approved: true }; or { code: "K7F2-9QXM" } for either
```

- **Three secrets:** `key` (in the QR) and `code` let a signed-in person
  approve; `redeem` never leaves the page that asked, so a photographed QR or a
  read-out code can't take the session. Only hashes are stored.
- **Three minutes, once:** approved once, redeemed once, then gone.
- **Guessing is bounded:** wrong codes count against the approver's account,
  ten an hour; a code is one in 2^40. A client starts at most ten pairings a
  minute.
- **A person approves, never an agent:** a capability token (§6) can't inspect,
  approve or end sessions, since approving would make a scoped token a whole
  session. A **paired sign-in** can't inspect or approve either: it can't add
  another way in. Both get the same plain `403 forbidden`.
- **What a paired sign-in can do:** reach what its person holds. Someone who
  holds a role on the host (owner, configurator…) may approve one like anyone
  else, and on that device they are an ordinary listener: no answer there
  mentions the role, and a token approved from it carries none. To use a role on
  that device, sign in there yourself.
- **It stays a paired sign-in for good,** even if it is given an address or a
  password later (Firebase lets any session do that to its own user). That
  address then signs in to the same person, still with no role. So don't change
  an address that way: add one with `link: true` (below), where they signed in
  themselves.
- **Its Auth user has no address and no provider.** Leave Identity Platform's
  automatic clean-up of anonymous users off on a host that uses pairing:
  Firebase doesn't say whether it counts such a user as anonymous.
- **Your approve screen is the defence against phishing.** A hostile site can
  show a genuine pairing QR. Show `requester.device` and the time, say "only
  approve a sign-in you just started, on a screen in front of you", and approve
  only on a tap.
- **Sign out everywhere:** `{ action: "end-all" }`, signed in as a person, ends
  every session of every way they sign in at once, paired devices' and this
  one's included (every request checks revocation), and any approved pairing not
  yet redeemed. Tokens the
  platform mints (pairing, an emailed code) carry a `tosijs_minted_at` claim,
  and `end-all` records when it ran, so a token minted, or a pairing approved,
  before it can't start a session after it. Proving an email address that sits
  unverified on an account ends its earlier sessions the same way.
  - **What's left:** another instance may honour a token from before the end
    for up to 10 seconds (role resolution caches the record); pairing approval
    and redeem read it fresh, so that can't become a lasting session.
  - **Per host:** the record is this host's. A second host in the same project
    keeps its own, so ending sessions on one doesn't reach the other's minted
    tokens (D31 keeps production hosts to one per project).
  - **One device alone:** `unlink` it (below).

### Let people manage how they sign in

A person can have several ways in: a Google account, an email address, devices
they paired (D34). All of these go to `/signin` with their ID token:

```js
// Add an address. The code goes to it; the session goes on.
await post({ action: 'send', email, link: true })
await post({ action: 'verify', email, code, link: true })   // → { linked: true }
await post({ action: 'sign-ins' })
// → { signIns: [{ id, how: "Google", address: "a…@example.org", since, current: true },
//               { id, how: "paired device", device: "Safari on iPadOS", since, current: false }] }
await post({ action: 'unlink', email })       // or { signIn: id } → { unlinked: true }
await post({ action: 'authorise', signIn })   // → { authorised: true }; and { action: 'withdraw', signIn }
```

- **`link: true` is what adds.** Without it, `verify` signs in, even from a
  signed-in page. Nothing is ever joined because two addresses match.
- **An address that already signs in to another account is refused:** `409
  address-taken`, and nothing changes. To move one, remove it there first:
  `unlink` it, or delete that account if it is the only way in.
- **The email carries the code alone,** with no link, and says that whoever
  enters it can have the address sign in to their account. The code works only
  for the account that asked for it.
- **`unlink` is for good:** its sessions end and its account is deleted. The
  address can then sign in as someone new, or be added again. The one in use now
  can't be removed (`409 conflict`), so to change an address: add the new one,
  sign in with it, then unlink the old one.
- **A weaker sign-in can't remove a stronger one** (`403`), so someone who takes
  over an old address of yours can't shut you out.
- **What is added** reaches what the person holds, and the author and editor
  roles. `authorise` lets one use the other roles too (§2), `withdraw` stops it,
  and the last authorised one can't be withdrawn. Both need a Google, Apple,
  Microsoft or GitHub sign-in from the last five minutes, and one that is
  authorised itself.
- **Not from a paired device,** nor with an agent's token.

### Delete an account from inside the app

App Review (5.1.1(v)) requires that an app which creates accounts lets people
delete them from inside it. `POST /signin { action: "delete-account", app:
"<ns>", confirm: true }`, with the person's ID token, answers `{ deleted: true }`.
`app` is the app's manifest; on a host where one app keeps accounts, leave it out.

1. The person's rows in that app go: in its collections that declare `account`,
   and in its entitlement capability's collection. Their account token there
   goes too.
2. Their **purchase claims are released, not deleted:** each keeps what it knows
   of refunds, so a refunded purchase claimed again by a new account is not
   granted, and the store's later notifications for it find no account.
3. **If that leaves them holding nothing here, they go too:** every way they
   sign in is deleted, paired devices' included, and every session ends, before
   anything is deleted, so no other device writes meanwhile.
4. If they hold something else, in another app or as a role, nothing else
   changes, their sessions included. So another device still signed in to this
   app can write there again until they sign out on it.

- **A person's sign-in, never an agent's token.** Someone holding a role on the
  host (owner, configurator…) keeps their role document and the sign-ins that
  carry it: a host can't lose its owner this way. The answer is `{ deleted:
  true }` either way, since saying a role was kept would point at the account.
  Asked from a sign-in too weak to use the role, such as a paired device, that
  sign-in goes as anyone's would, and the rest stays.
- **No recent sign-in is needed.**
- **`confirm: true`** is required: it can't be undone.
- **Finishing a partial run:** if it stops partway (500), sign in again and
  delete again. What is gone stays gone.
- **What it doesn't cover:** rows in collections that don't declare `account`,
  and files in storage areas.
- **What it keeps:** a record of when the account's sessions ended
  (`system:sessions-ended/<uid>`: the uid and a time, nothing else), so a sign-in
  token minted before the deletion can't recreate the account.

---

## 5e. Stored procedures, and purchases from the App Store

A manifest can carry code: **procedures**, stored ajs that runs on tjs-lang's VM
with only the capabilities it declares (D30). The first use is recording what a
purchase entitles an account to, from Apple's own signed notifications, with the
app's rules written as a procedure instead of a deployed function.

```json
{
  "collections": {
    "shop:entitlement": {
      "schema": { "type": "object" },
      "access": [{ "role": "public",
        "read": { "visible": { "field": "person", "op": "eq", "principal": "person" } },
        "list": { "visible": { "field": "person", "op": "eq", "principal": "person" } } }]
    }
  },
  "capabilities": {
    "shop:appstore": { "kind": "appstore", "bundleId": "com.example.shop",
      "appAppleId": 1234567890, "environments": ["Production", "Sandbox"] },
    "shop:entitlements": { "kind": "entitlement", "collection": "shop:entitlement",
      "names": ["unlimited", "cloud"] }
  },
  "procedures": {
    "shop:appstore-notification": {
      "source": "function notification({ input: { signedPayload: '' }, caller: null }) { … }",
      "capabilities": ["shop:appstore", "shop:entitlements"],
      "invoke": [{ "role": "public" }],
      "tests": [{ "name": "a renewal grants cloud", "input": { "signedPayload": "x" },
        "given": { "appstoreNotification": [{ "…": "the facts" }] },
        "expect": { "calls": { "entitlementApply": [{ "entitlement": "cloud", "action": "grant" }] } } }]
    }
  }
}
```

A whole working example, with its tests, is `functions/src/procedures/procedures.test.ts`.

- **Calling one:** `POST <functions base>/run/<namespace:name>` with the input
  as a JSON body. The answer is what the procedure returned: 404 if no such
  procedure is installed or its `invoke` doesn't admit you (one answer, so a
  caller can't tell which exist or who may call them), 400 if the body
  isn't what it takes, 422 if it failed (a payload that didn't verify, fuel
  exhausted), 503 if a capability couldn't finish (retry).
- **The source:** at most 8 KB. The last function is the entry, called with
  `{ input, caller }`: `input` is the body, `caller` is `{ uid, person, roles }`:
  the sign-in (null when nobody is signed in), whose it is (null until they
  first hold something) and their roles. The caller is for the procedure's own decisions; it
  never adds to what the procedure can do.
- **What it can do:** its capabilities' atoms and tjs-lang's pure core atoms
  (control flow, variables, operations on data in the run), and nothing else:
  no clock, no random source, no network, no model, and none of tjs-lang's
  atoms that keep state outside the run (`storeProcedure`, `agentRun`,
  `memoize`, the store atoms), which refuse. Runs are fuel-metered (`fuel`, default
  1000, at most 5000; a typical run costs about 20).
- **Tests are the gate:** at least one, and the install is refused unless they
  all pass. They run on the platform's mocks: `given` is what each atom answers,
  call by call, and must have the real atom's shape; `expect` is the `result`,
  an `error` it must contain, or the `calls` each atom received. Give
  `{ "refused": "VERIFICATION_FAILURE" }` to make a verify atom fail as a bad
  payload would.
- **Approval:** installing approves its procedures. On an upgrade, a new or
  changed procedure (source, capabilities, `invoke`, fuel) waits for approval of
  exactly that content, like an added capability; until then the old one runs.
  Changing only the tests needs no approval.
- **Explain it:** an optional `description` (plain text, up to 2000
  characters) on a procedure or a capability says what it is for. The approval
  page and the review pack show it as the proposer's words, beside the
  platform's own statement of what the capability can do. It changes nothing
  the code does, so rewording it needs no approval.

**The App Store flow:**

1. **The account's token.** `GET /user?app=<ns>`, signed in, includes
   `accountToken`, a UUID that names the person in that app, minted the first
   time it's asked for. The app sets it as StoreKit's `appAccountToken` on
   every purchase. Without `app`, or for an app with no `appstore` capability,
   it isn't there.
2. **Notifications.** Paste `<functions base>/run/<ns>:appstore-notification`
   into App Store Connect as both the production and the sandbox URL. The
   payload says which environment it came from.
3. **At purchase,** the app can also post the signed transaction to a second
   procedure that calls `appstoreTransaction({ signedTransaction })`, so the
   account knows at once. A purchase made **before sign-in** carries no token:
   when the signed-in app posts it, the procedure calls `entitlementClaim` to
   give it to the caller (below), then `entitlementApply` as usual.
4. **Reading.** The app reads `GET /docs?p=<ns>:entitlement`, which (with the
   rule above) returns only the caller's rows.

The atoms:

- **`appstoreNotification({ signedPayload })`** and
  **`appstoreTransaction({ signedTransaction })`** verify the JWS with Apple's
  own library (`@apple/app-store-server-library`): the chain to Apple Root CA -
  G3 (pinned), Apple's certificate OIDs, revocation, the bundle id, the
  environment, and in Production the app's Apple ID. They return the facts in
  Apple's names and values (dates in ms): `notificationType`, `subtype`,
  `notificationUUID`, `signedDate`, `productId`, `type`,
  `originalTransactionId`, `transactionId`, `purchaseDate`, `expiresDate`,
  `revocationDate`, `revocationReason`, `inAppOwnershipType`,
  `autoRenewStatus`, plus `environment`, `hasAccountToken` (whether the app
  set one on the purchase), `account` (whether the purchase belongs to an
  account here: its token's, or whoever claimed it) and a `handle`.
- **`entitlementApply({ handle, entitlement, action })`**, with `action`
  `grant` or `revoke`, writes `<collection>/<person>_<entitlement>`:
  `{ person, entitlement, source, environment, productId, originalTransactionId,
  transactionId, expiresAt, revokedAt, asOf }`. Everything but the entitlement's
  name comes from what Apple signed, through the handle. It answers
  `{ applied: true }`, or `{ applied: false, reason }` with `no-account`,
  `stale` or `held`.
  - **One purchase per row:** a row names the purchase that granted it. A
    revocation of another purchase leaves it alone, and a grant from another
    purchase doesn't replace it while it is active: both answer `held`. So a
    family copy claimed on the purchaser's own account can't revoke the
    purchaser's own purchase.
  - **Repeats and disorder:** a row changes only for something signed at or
    after its `asOf`, so a repeated notification writes the same thing and an
    older one is `stale`.
  - **Active** means `revokedAt` is null and `expiresAt` is null or later than
    now. The reader works that out.
  - **Who writes:** only this capability. The manifest is refused if any role
    may write its collection.
- **`entitlementClaim({ handle })`** gives a purchase made before sign-in to
  the caller. It answers `{ claimed: true }`, or `{ claimed: false, reason }`
  with `not-a-transaction`, `not-signed-in`, `has-token` or `claimed`.
  - **Only** for a handle from `appstoreTransaction` (never a notification),
    whose purchase has no token, for a signed-in caller. The account is the
    endpoint's verified caller; a procedure can't name one.
  - **The first claim wins**, on the store, environment and
    `originalTransactionId`. Someone else posting the same signed transaction
    later finds it already belongs to its claimant: `account` is true, and
    `entitlementApply` records it for the claimant, never for them.
  - **Afterwards** the purchase resolves to the claimant everywhere: the same
    run's `entitlementApply`, and every later notification for it (renewals
    keep the `originalTransactionId`). Claims live in `system:purchase-claim`.
  - **A refund before the claim is remembered.** A REFUND or REVOKE for an
    unclaimed purchase has no account to land on, so it is kept on the claim
    record. A later claim with a transaction signed before it records the
    entitlement revoked (`applied: false, reason: "stale"`), never granted.
  - **A claim is permanent** for now: deleting an account doesn't release it
    (#4887).
  - **Family Sharing:** a family member's transaction
    (`inAppOwnershipType: "FAMILY_SHARED"`) is always its member's to claim,
    whatever token it carries. Apple gives each member's transaction its own
    `originalTransactionId`, so each member claims their own, and a `REVOKE`
    for it (the purchaser stopped sharing, or was refunded) reaches that
    member's account.
- **Sandbox purchases** (TestFlight) arrive with `environment: "Sandbox"`. List
  only `"Production"` to refuse them, or let the procedure decide from the
  facts.

## 5f. Link previews for a page route

A link to your app pasted into Messages, Slack and the like shows the site's own
card, because crawlers don't run JavaScript. A **link preview** (D32) lets a
route show what it points at: your procedure says what, and the host writes the
tags into your site's own page.

1. **Tell the host where its site is:** `SITE_HOST=<your site's host name>` in
   `functions/.env.<alias>`. The page is the site's `/`, read without following
   redirects: your static `index.html`, which Hosting serves there before any
   rewrite (`/`, not `/index.html`, which `cleanUrls` redirects). Don't rewrite
   `/` to the preview function: it refuses its own page read (508), so the
   preview would be a 502, never a loop.
2. **Declare the route** in your manifest, naming a procedure:

   ```json
   "previews": { "/play": { "procedure": "myapp:preview", "description": "Episode cards" } },
   "procedures": {
     "myapp:preview": {
       "source": "function preview({ input, caller }) { … }",
       "capabilities": ["myapp:feeds"],
       "invoke": [{ "role": "public" }],
       "tests": [ … ]
     }
   }
   ```

   The procedure must admit `public` (it runs for whoever asks for the page, as
   nobody in particular) and may hold only `outbound` capabilities: a page view
   reads and never writes.
3. **Rewrite the route** to the function in your Hosting config, ahead of `**`:
   `{ "source": "/play", "function": { "functionId": "preview", "region": "<the host's region>" } }`.

- **The procedure** gets `{ path, query }`, the query's values as strings
  (absent ones absent), and returns `{ title, description?, image? }`, or
  anything without a title (`{}`) for no preview. The host trims and caps the
  text, keeps the image only when it is https, escapes everything, and sets
  og:url to the page's own address. `twitter:card` is `summary`.
- **`feedItem({ url, id })`** reads a feed through the outbound capability, with
  every check `/outbound` makes, and answers the show and the item with that id
  (an RSS guid, an Atom id): `{ show: { title, image }, item: { title, image } }`;
  `{ show, item: null, reason: "no-such-item" }`; or
  `{ show: null, item: null, reason }` with `refused`, `limited`,
  `unreachable`, `not-a-feed` or `too-large`. A feed on the capability's refuse
  list is never read, so it is your private-feed rule here too. At most two
  calls a run; feeds are cached for ten minutes.
- **In tests,** `given.feedItem` supplies the answers, in that shape. A URL the
  capability refuses answers `refused` without one, and a test can't make it
  answer anything else.
- **ajs notes:** assign a helper's result before using it (`let at = clock(t)`),
  and there is no `Number()`: `q.t * 1` converts a string.
- **What's served:** the preview, cached by the CDN for an hour. Anything short
  of one is the plain page, unchanged, for five minutes: no such route, a
  procedure that fails or returns no title, a feed that won't read, a client
  over the rate limit, or no answer within six seconds. Never an error page or a
  redirect. Without SITE_HOST, the function answers 503.
- **No record:** the function's request log is excluded at the project's log
  sink, as `/outbound`'s is, and it logs the route and the procedure, never the
  query.
- **Two manifests** declaring one route serve neither preview.

---

## 6. Give an agent its own identity

```bash
bun scripts/cli-login.js --host https://<region>-<project>.cloudfunctions.net \
  --label "ci × virta" --roles author --collections virta:task
```

Opens a browser, you approve, the token lands in `~/local-secrets/` at `0600`.
Add `--poll` on a machine with no browser — and read the warning it prints.

It prints an approval code, such as `ZR8-H76`, and the consent page shows the
same one. Approve only if they match. The label is the requester's to choose,
so a stranger's request can carry your own machine's name, but not your code
(#5132). `start` returns it as `userCode`, worked out from the request id: the
first six bytes of SHA-256(requestId), each `& 31`, in Crockford base 32, as
`XXX-XXX`. A client can print either.

`scripts/cli-login.js` is a readable reference client, not a package, so you can
reimplement the protocol in whatever language your agent is written in.

**What a token is:** `(principal, caveats)`. Effective authority is recomputed
on **every request** as `rolesOf(principal) ∩ caveats.roles`. So:

- a token never holds what its principal does not hold *right now*;
- **revoking the human revokes every agent they authorised**, instantly, with no
  revocation list and nothing to remember to do;
- `owner`, `configurator` and `developer` can never be carried by a token —
  each is authority over the system itself, and belongs to a human at an
  interactive session, not to a secret in a file;
- a token cannot mint another token;
- `DELETE` is not in the default methods. Ask for it explicitly.
- `methods: ['GET']` is read-only, and the token records `GET` and `LIST`: a
  list (`GET /docs`, the `since=` delta included) is checked as `LIST`. A token
  minted with only `GET` before this cannot list; mint a new one.

**The token is the provenance.** Its label — machine × repo — travels with every
write it makes, so "which agent wrote this" is answerable from the record rather
than from a field the writer chose to populate honestly.

The secret is shown once and is **never stored** — only a sha256. It is not
recoverable by anyone, including whoever reads the datastore. A lost token is
re-minted, never retrieved.

---

## What is NOT ready

Said plainly, because a release that oversells itself wastes your time:

| | |
|---|---|
| **Capability enforcement** | The manifest *shape* for capabilities is settled and validated (`blob`, `email`, `sms`, `outbound`, `turn`, `appstore`, `entitlement`). Enforced: `outbound` in its read form ([Read public feeds](#5c-read-public-feeds-the-outbound-capability)), and `appstore` and `entitlement`, which only a procedure holds ([Stored procedures](#5e-stored-procedures-and-purchases-from-the-app-store)); nothing consults the rest yet. The install response reports `unenforced: [...]` so you are never told you have a power you do not. See #11. A `blob` capability is **superseded**: file storage is a storage area (see [Store files](#5b-store-files)), and the install response lists any `blob` capability under `superseded` with that pointer. |
| **Large files** | Uploads pass through a Cloud Function, so 25 MB is the ceiling. Signed direct uploads to Cloud Storage for larger files do not exist yet. |
| **Sub-collections in manifests** | A manifest declares one segment. `virta:task/comment` works at runtime but cannot be declared. |
| **Composite (tuple) uniqueness** | Not supported. `unique: ["a", "b"]` makes each field unique **on its own**; there is no "the pair is unique" constraint. That would need a composite index, which is a deployment. |
| **Email sign-in for real users** | Only the `test` sender exists: it keeps each message, code included, in the host's database (`system:outbox`), so anyone with the datastore can read codes. A real provider comes before sign-in is for real users. |
| **Stored ajs, beyond procedures** | Procedures run with their declared capabilities ([Stored procedures](#5e-stored-procedures-and-purchases-from-the-app-store)). Not yet: a document-store capability, `beforeWrite`/`isWriteAllowed` rules in ajs, procedures calling procedures, Google Play. |
| **10 of the 12 universal-endpoint invariants** | Still `test.todo` (`isWriteAllowed`, procedures, capability VM enforcement, observability). They are acceptance criteria, not passing tests, so don't read a green suite as covering them. The no-op and server-written envelope invariants are real tests now. |
| **The platform's own rules as data** | A host can serve `role`, `module`, `config` and the platform's other collections from stored configs (`PLATFORM_CONFIGS_FROM_REGISTRY=true`; loewald.com does). It is **off by default**. Before turning it on, run `scripts/seed-registry.js --alias <a> --apply` and then `--check`: with the switch on and the registry unseeded, those collections are inaccessible. |

## Where to push hardest

The manifest format is the thing most worth breaking. It was designed against
three consumers at once and validated against one; if it cannot express
something your design needs, **that is the bug** — say so rather than bending
virta to fit it. A format weakness discovered now is a comment on an issue; the
same weakness discovered after adoption is a migration.

Issues: https://github.com/tonioloewald/tosijs-platform/issues
