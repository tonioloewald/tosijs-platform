# CLAUDE.md

> **Shared engineering practices** live at
> **https://github.com/tonioloewald/tosijs-coding-practices** — and, when checked out beside
> this repo, at [`../tosijs-coding-practices`](../tosijs-coding-practices/README.md). Read that
> index first for the cross-project defaults (development, testing, code quality, performance,
> review, releasing, deployment, and the **observant** tosijs/tjs stack). This file records only
> what is **specific to or divergent from** those defaults — when they conflict, this file wins.
>
> Those docs are **living, not graven in stone.** Don't rewrite them unprompted, but do speak up:
> voice concerns, flag inconsistencies, and suggest improvements as you work. Continuous
> improvement is the goal — see the repo's `CONTRIBUTING.md`.


This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

This is **tosijs-platform**, a full-stack web application platform built on Firebase and tosijs. It provides a CMS-like system with blog, pages, and custom content types, using Cloud Functions for secure REST API access with role-based access control.

## Direction (read before large changes)

Architectural decisions are recorded in **[DECISIONS.md](DECISIONS.md)** (dated, append-only, each
entry naming the repo it lands in). Read that before proposing a change to RBAC, the access model,
SSR, or the endpoint surface — several of those questions are settled and the reasoning matters more
than the conclusion.

The platform is pivoting — see **[ROADMAP.md](ROADMAP.md)** (direction settled 2026-08-24, amended
by D28 on 2026-11-27). **The backend consolidates** into `/doc` + `/docs` + one universal stored-ajs
endpoint, with everything else expressed as collection config or stored ajs. **The blog and the
asset manager stay in this repo as installable extensions of that core** (D28), published from here
as components; generic client pieces go upstream to tosijs-ui.
Its own hosting becomes a standard **tosijs-ui build deployed to Firestore**, served via `/prefetch`
as cached SSR HTML. Consequences for any work here:

- **The blog and asset manager are product: build them as installable extensions (D28).** A host
  gets them by installing a manifest plus components, so the core must not special-case them:
  whatever they need that a manifest cannot express is a core gap to close (D28 lists them).
  Keep this client code good (upgrades, deprecations, tests). Generic bits → upstream to
  tosijs-ui. `page.ts` and `sitemap.ts` are removed; `prefetch.ts`'s SSR-*data-injection* role is removed and
  re-cast as a cached-HTML page server.
- **The backend is where value concentrates.** `doc.ts`/`docs.ts` (the universal document atom),
  the auth atom (`user.ts`), and hardened `gen`/`stored` are the trusted core (TCB); the backend
  half of tjs-lang's reference universal endpoint consolidates *here*.
- **The ajs/security design is NOT frozen.** It is grounded on **tjs-lang**, pinned exactly at
  **0.14.2** in `functions/package.json` (2026-12-04, from 0.14.0; GHSA-q4jm-6mqc-w3g2
  affects tjs-lang through 0.14.1), and is *provisional*: re-validate against the
  pinned version's primitives before building backend internals. The VM spike is a test,
  `functions/src/collections/tjs-lang.baseline.test.ts`, so re-validating is `bun test` on it. The
  silent-value bugs (#52, #54 and #59, and bare bindings) are fixed upstream and kept there as
  regression cases. A failed run still returns a truthy `{$error: true}`, so a rule host checks
  `r.error` first. The old "design invariants — don't relitigate"
  framing is **retired**; see ROADMAP.md.
- **Testability falls out of the split:** once unique code is all backend and ajs is deterministic
  (mock the capabilities), the write-path oracle (`validate.test.ts`, `access.test.ts`,
  `write-path.integration.test.ts`) runs without emulators.

## Development Commands

```bash
bun start              # Dev server at https://localhost:8020 (uses self-signed TLS)
bun start-emulated     # Start with Firebase emulators
bun seed               # Seed emulators with initial_state data
bun seed-clear         # Clear emulators and reseed
bun run serve:local    # The whole platform in one Bun process: SQLite + a files dir, no Firebase (port 5001)
bun run import:local -- <backup dir> [--data .local]  # Load a `bun run backup` snapshot for serve:local
bun run test           # Client + scripts tests, then functions tests
bun run site           # The doc site (service-compris.tosijs.net) at https://localhost:8789, with test checklists
bun run build:site     # Build the doc site into docs/ (GitHub Pages serves main's docs/); commit the result
bun build              # Build client to dist/
bun format             # Format code with Prettier
bun run deploy         # THE deploy: whole host in order (indexes → functions+rules+hosting), then checks it
bun run backup         # Snapshot production Firestore (always, before a production deploy; files are not included)
bun scripts/migrate-persons.js --alias <alias>  # 0.9.0: move a host's records from sign-ins to persons (dry run; its header has the order)
bun run backup:key     # Once per Mac: the key the off-site archive is sealed with (copy it to a password manager: the Keychain doesn't sync)
bun run backup:decrypt <file|folder> [--key-stdin]  # Open sealed off-site archives or blobs for a restore
bun scripts/refresh-hosting-edges.ts  # Re-vendor the Hosting edge ranges the rate limit trusts (production also refreshes daily)
bun run deploy:sandbox # Same, to the sandbox alias (refuses consumer/unmarked hosts, e.g. virta)
bun deploy-functions   # Expert: functions only — ships no rules or headers changed alongside
bun deploy-hosting     # Expert: hosting only
bun latest             # Upgrade Bun + reinstall root and functions deps
bun seed-production    # Seed production Firestore (scripts/seed-production.js)
bun initial-deploy     # First-time deploy bootstrap (scripts/initial-deploy.js)
```

### Handing work over: a test checklist

Hand a feature or fix the owner will judge over as a checklist, not as a summary in chat
(practices `testing.md`): `bun start`, then `bunx tosijs-checklist post checks.json` and
`bunx tosijs-checklist wait --timeout=3600` (exit 0: all 👍; 1: a 👎, which is a failing test;
2: timed out, so unverified). Every page of `https://localhost:8020` shows the badge. The
endpoint is `/__checklist`, mounted in `dev.ts`, and answers this machine only. `post` says "no
dev server is running" even when one is (tosijs-ui #4734); the list still lands. Paste
`tosijs-checklist status` into the card as the acceptance record, and release on an all-👍
list. A change with nothing to see (a backend rule with its test) says so on the card instead.
The functions' own pages (claim, consent) are served by the functions host, not `dev.ts`, so
they can't show the badge yet.

### Functions development

```bash
cd functions
bun test                                    # Run all tests (*.test.ts)
bun test src/collections/access.test.ts     # Run a single test file
bun test -t "pattern"                       # Run tests matching a name pattern
bun run build                               # Compile TypeScript to lib/
npm run lint                                # Lint (eslint, google config)
```

Tests come in two flavors. Unit tests (`*.test.ts`, e.g. `access.test.ts`) run standalone. Integration tests (`*.integration.test.ts`, e.g. `access.integration.test.ts`) hit live endpoints through `collections/integration-target.test.ts`: the Firebase emulators when their functions answer, otherwise the **Bun host started in-process** (`adapters/bun/serve.ts`, SQLite, dev identities). So they **do** exercise the code on every `bun test`, without Java. `INTEGRATION_TARGET=emulators|local` forces one. Against the emulators they run compiled code from `lib/`, so **rebuild and restart emulators** after changing functions.

Run client tests as `bun test ./src ./scripts ./extensions` (what `bun run test` does). The root `bunfig.toml` ignores `functions/` (`pathIgnorePatterns`): under the client's happy-dom preload the functions suite **hangs** at `rooms-socket.test.ts`, and a bare `bun test` or `bun test src` from the root used to reach it. So functions tests run only from `functions/` (or through `bun run test`). `bun run preflight` runs every gate in order: the library build, typecheck, client tests, functions tests, lint and an import of the packed tarball.

The Firestore emulator the tests use is `127.0.0.1:8080`. When something else holds that port, start the emulator on another and set `TEST_FIRESTORE_EMULATOR_HOST=127.0.0.1:<port>`; `functions/test-setup.ts` refuses anything that isn't loopback.

**Emulator note:** the global `firebase-tools` was **10.1.0** until late September 2026, which crashed the functions emulator under firebase-functions v7 (it calls the removed `functions.config()`). It is now **15.x** (15.28.2 as of 2026-10-01), so that failure should be gone, but `bun start-emulated` has not been re-verified since the upgrade. The scripts here use `npx -y firebase-tools@latest`, which always works:

```bash
npx -y firebase-tools@latest emulators:start --only auth,functions,firestore
```

Emulator ports (see `firebase.json`): UI 4000, functions 5001, hosting 5002, firestore 8080, auth 9099, storage 9199. `bun run kill-ports` stops whatever of ours is listening on them (the emulators, `serve:local`, the rooms host); anything else there is named and left running, and the script exits 1. `start-emulated` runs it first.

Note: `functions/` is npm-managed — `firebase.json`'s `predeploy` runs `npm run lint` + `npm run build` — even though the root project uses Bun. **No lockfile is tracked**: `.gitignore` excludes `package-lock.json`, so deploys resolve the semver ranges in `functions/package.json` afresh. `bun test` still works there for running tests.

Cloud Functions installs with `NODE_ENV=production`, which **skips devDependencies**. A package the deployed code loads must be in `dependencies`, or the new revision fails to start while the old one keeps serving (it happened with `marked`). `deploy-dependencies.test.ts` scans the sources for this, and the deploy check fails when a function is not serving its newest revision.

The root `bun start` connects directly to **production** Firebase over HTTPS — use emulators + `bun seed` for isolated local work.

## Architecture

### Client-Server Split

- **`src/`** - Client-side TypeScript, built with Bun to `dist/`
- **`functions/src/`** - Firebase Cloud Functions (Node.js 22, `engines` in `functions/package.json`), compiled to `functions/lib/`
- **`functions/shared/`** - TypeScript types shared between client and server

`functions/shared/` is imported by *both* tiers by relative path — client files do
`import { Page } from '../functions/shared/page'`, reaching outside `src/`. It is not listed in
`functions/tsconfig.json`'s `include`, but gets pulled into the build via those imports, which is
why output lands in `lib/shared/` + `lib/src/` and `functions/package.json` declares
`main: "lib/src/index.js"`. **Editing a file in `shared/` changes both the client bundle and the
deployed functions** — check both sides.

A build quirk worth knowing: `functions/tsconfig.json` lists `src/gen.ts` under `exclude`, but
`exclude` only stops tsc from *picking a file up on its own*. `src/index.ts` imports `gen`, so it
compiles and ships anyway (checked 2026-10-01: `lib/src/gen.js` is current and `gen` is deployed).
`firebase.json` no longer ignores `gen`.

### Key REST Endpoints (Cloud Functions)

All Firestore access goes through Cloud Functions, not the client SDK:

- **`/doc`** - CRUD for single documents (GET, POST, PUT, PATCH, DELETE)
- **`/docs`** - Collection queries with filtering
- **`/esm`** - Dynamic ES module serving from Firestore
- **`/prefetch`** (+ `/prefetchData`) - Server-side rendering for SEO. With `RENDER_ON_STORE=true` (production) pages come from stored render artifacts (D23, `functions/src/render/`). A published post's page also carries the post itself as plain HTML (`<article data-ssr>`, written from an allowlist by `render/markdown.ts`) for readers without JavaScript; the client removes it when it mounts. Bump `RENDER_VERSION` in `render/store.ts` when the artifact shape changes
- **`/gen`** - LLM text generation (Gemini); uses `defineSecret` for API keys; 300s timeout
- **`/blob`** - Files in **storage areas** (manifest collections with `blob` limits; D21). PUT/GET/DELETE `/blob/<area>/<path>`, POST move. Decisions in `collections/blob.ts`, request handling in `blob-handler.ts`, wiring in `blob-endpoint.ts`
- **`/stored`** - LEGACY file reader: Admin SDK, so `storage.rules` never applies to it; serves only the allowlisted legacy folders (`legacy-storage.ts`, mirrored in `storage.rules`, agreement tested)
- **`/install`**, **`/claim`**, **`/token`**, **`/authorize`** - Library install, host bootstrap (D16), scoped agent tokens, and the browser loop that issues them (see BETA.md)
- **`/cachedQuery`** - Fetches a JSON URL for a caller holding a role, cached for 24 h. Only public addresses, checked again on every redirect (`egress.ts`), and at most 1 MB
- **`/outbound`** - One public RSS/Atom URL fetched for whoever an installed `outbound` capability admits (#4841): sniffed, answered inert, no CORS header, every redirect re-checked against the capability; its request log is excluded at the `_Default` sink by the functions predeploy hook
- **`/signin`** - Sign-in with an emailed code for apps in a native shell (#4840): `send`, then `verify` → a custom token. Off unless `EMAIL_SENDER` is set (only `test` so far). Also pairing by QR code (D33, `functions/src/pairing.ts`: `pair`/`inspect`/`approve`/`redeem`, off unless `SIGNIN_PAIR_PAGE`), `end-all`, and `delete-account` (#4982, `functions/src/account-delete.ts`: rows in collections that declare `account`, entitlements, the account token, pairings; claims released)
- **`/run`** - Installed stored procedures (D30): ajs from a manifest's `procedures`, run on tjs-lang's `vm-ast` with only its declared capabilities (`appstore`, `entitlement`, `outbound`'s `feedItem`; `functions/src/procedures/`). Installed only when its own tests pass (D12)
- **`preview`** - Link previews (D32): a host's Hosting rewrites a route a manifest declares in `previews` to it; it answers the site's own page (`https://<SITE_HOST>/`, read with a marker it refuses, so it can't call itself) with Open Graph tags its procedure describes, or the plain page. Request log excluded at the sink like `/outbound`'s (`functions/src/preview/`)
- **`/sitemap`** - Sitemap generation
- **`/user`** - User and role management
- **`/room`** + the **`/rooms`** WebSocket - Game rooms (D26, D27): make, join, leave and close rooms, and relay messages between members. **Host-only** (`HOST_ONLY_ENDPOINTS` in `kernel.ts`): Firebase does not deploy it, since Cloud Functions cannot hold a socket. Rules in `rooms/rooms.ts`, relay in `rooms/relay.ts`, socket in `adapters/bun/rooms-socket.ts`; the client is the `tosijs-rooms` package

**The rooms host** (`adapters/bun/rooms-host.ts`, D27) serves `/guest`, `/room` and `/rooms` and nothing else, on SQLite, with host-signed guest tokens (`adapters/local/guest-identity.ts`) instead of accounts. It runs on the preview box at `rooms.dev.tosijs.net`, compiled to one executable (`bun run build:rooms-host`) and deployed with `bun scripts/deploy-rooms-host.ts --go` (dry run without `--go`; needs `PREVIEW_HOST` from `~/local-secrets/tosijs-preview.env`). That is a deploy to a box other projects share: the script validates Caddy before reloading and rolls back a binary that fails `/health`.

Endpoints are plain handlers (the HTTP port, `functions/src/http.ts`) listed in **`ENDPOINTS` in `functions/src/kernel.ts`**, which names no vendor. `functions/src/index.ts` only binds each one to a Firebase v2 function with `firebaseEndpoint(ENDPOINTS.<name>)` (`adapters/firebase/http.ts`, which applies `PUBLIC_ENDPOINT` so the function stays publicly invocable across deploys); `adapters/bun/serve.ts` binds the same table to one Bun server. New endpoints follow `functions/src/hello.ts`: handle CORS via `optionsResponse`, get roles via `getUserRoles` (both from `utilities.ts`), add the entry to `ENDPOINTS` (with `secrets` and `timeoutSeconds` when needed: the default limit is 60s, and `gen` has 300 because a proofread takes longer), export it from `index.ts` under the same name (a test checks; an endpoint only the Bun host can serve goes in `HOST_ONLY_ENDPOINTS` instead), and add the name to `PLATFORM_FUNCTIONS` or `SITE_FUNCTIONS` in `scripts/sandbox-lib.js` (the deploy check probes those).

### Access Control System

Defined in `functions/src/collections/access.ts`. Each collection has a `CollectionConfig`:

```typescript
COLLECTIONS.module = {          // functions/src/collections/module.ts, abridged
  schema: ModuleSchema,         // tosijs-schema for validation
  unique: ['name'],             // unique constraints
  validate: async (data, userRoles, existing) => { ... }, // returns the data, or an Error
  access: {
    [ROLES.public]: {           // a predicate per document: the document, or an Error
      read: async (module) => (module.tags.includes('public') ? module : new Error('not public')),
    },
    [ROLES.developer]: { read: ALL, write: ALL, list: ALL },
  },
}
```

A grant can also name fields (`write: ['title', 'body']`) or allow `delete: true`, and a config
can set `cacheLatencySeconds` for read caching.

Roles are **independent, not a hierarchy**: `getMethodAccess` collects the `public` grant plus a grant for each role the caller actually holds, and joins them. Roles are `public`, `author`, `editor`, `admin`, `developer`, `configurator` and `owner`. `owner` is authority over rules and roles (D4), and on its own it grants nothing on `blog:post`; someone who administers and writes holds both roles.

### Collection Configs

The `COLLECTIONS` map is defined in `functions/src/collections/index.ts`; the access-control engine and role definitions live in `functions/src/collections/access.ts` and `roles.ts`. Individual collection configs register themselves by mutating `COLLECTIONS` (e.g. `COLLECTIONS.module = {...}`) when their module is imported.

Config files live in `functions/src/collections/` (core/internal collections: `module`, `config`, `role`, the install records) and are activated only by being imported in `functions/src/kernel.ts`.

**The blog's posts and pages are not platform collections** (D28). They are `blog:post` and `blog:page`, declared in **`manifests/blog.json`** with the blog's storage areas, and a host has them only once that manifest is installed (`bun scripts/install-manifest.js manifests/blog.json`; test hosts and `bun seed` install it as the operator, `install/operator.ts`). A change to their rules goes in the manifest, as a new version, and `install/blog-manifest.test.ts` pins their behaviour. The names are `POST_COLLECTION` and `PAGE_COLLECTION` in `functions/shared/`. `blog.ts` and `page.ts` register prefetch handlers, and `blog.ts` the blog-cache clear, attached by exact name through `PLATFORM_HOOKS` (`collections/hooks.ts`; render on store adds its own in `render/hooks.ts`). Until 2026-11 they were the bare `post` and `page`; `scripts/migrate-blog-collections.js` moves a host's data.

To add a content type: create the config module, assign to `COLLECTIONS.<name>`, and add a side-effect `import './<name>'` in `functions/src/kernel.ts`. A collection with no config is fully inaccessible (deny-by-default).

**Production reads the platform collections' rules from the registry, not from this TypeScript** (`system:registry`, live since 2026-09-26). Their data form is `functions/src/collections/seed-configs.ts`, compiled by `install/compile.ts`; a change to `role`, `module`, `config`… goes in **both** places (the seed-parity tests compare them) and reaches production only when the registry is re-seeded with `scripts/seed-registry.js` (a dry run by default; `--apply` writes, and production also needs `--production`). That is a production write. Transforms are closed `derive` ops, not code: for example, a post's empty `author` is filled from the writer's published name or the write is refused (D24).

### Client Data Access

`src/firebase.ts` exports `service`, a **nested Proxy** — `service.<endpoint>.<method>(data)`
(e.g. `fb.service.module.post({...})`, `service.record.put({...})`). There are no declared
per-endpoint members, so grep and autocomplete won't reveal the surface: any property name
resolves to an endpoint URL, and any HTTP verb resolves to a request function. It attaches the
Firebase ID token as a `Bearer` header automatically, and routes `GET`/`DELETE` payloads to the
query string vs. `POST`/`PUT`/`PATCH` to the body. `TEST_MODE` switches `baseServiceUrl` between
emulators and production.

Global client state lives in `src/app.ts` as a `tosi({ app: {...} })` proxy, imported directly by
components rather than passed down. It is exposed on `window` (alongside `blog`, `fb`, `tosi`)
by `src/index.ts`, which is useful for poking at state in the browser console.

### tosijs Framework Patterns

See `.claude/tosijs-notes.md` for detailed framework notes. Key points:

- **Properties**: Initialize to non-undefined (including `null`) for elementCreator to pass them through
- **`content()` vs `render()`**: `content()` runs once on hydration; `render()` runs when properties change
- **Parts**: Use `part="name"` attribute, access via `this.parts.name`
- **Observer pattern**: Build both states in DOM, show/hide based on state (not conditional rendering)
- **`.value`**: Use `proxy.value = newValue` for TypeScript-friendly deep assignment with change
  detection; `tosiValue(proxy)` unwraps a proxy to a plain object. The `xin*` spellings
  (`.xinValue`, `xinValue()`) are deprecated — as of tosijs 1.7 `xinValue` is no longer declared
  on `XinProps`, so `.xinValue` still works at runtime but no longer typechecks.

### tosijs-schema

Validation library used server-side. Key API:
- `s.string`, `s.number`, `s.boolean`, `s.email`, `s.url`
- Modifiers: `.min()`, `.max()`, `.pattern()`, `.optional`
- `s.object({...})`, `s.array(schema)`, `s.enum([...])`
- `validate(value, schema, { onError, fullScan })`

## Project Structure

```
src/                    # Client code (tosijs components)
  index.ts             # App entry, main UI shell
  app.ts               # The `app` tosi state proxy (global singleton)
  firebase.ts          # Firebase client wrapper with REST calls
  blog.ts              # Blog component
  style.ts             # Theme configuration
extensions/            # Installable extensions (D28), published as service-compris/<name>
  assets/              # The asset manager: component, blobFiles client, manifest.json
functions/
  src/                 # Cloud Functions
    collections/       # Access control configs per collection
      access.ts        # Core access control system
    doc.ts            # Single document CRUD
    docs.ts           # Collection queries
    utilities.ts      # Shared helpers (getUserRoles, optionsResponse)
  shared/             # Shared TypeScript types
initial_state/        # Seed data for Firestore emulators
public/               # Static assets copied to dist/
reference/            # Endpoint/component reference (see caveat below)
docs/                 # GENERATED doc site (service-compris.tosijs.net): never edit, wiped on build
dev.ts                # HTTPS dev server with hot reload
```

`reference/` holds the long-form reference for each subsystem — `FIRESTORE_API.md` (`/doc`, `/docs`,
roles), `CLOUD_FUNCTIONS.md`, `ESM_MODULES.md`, `PREFETCH.md`, `GEN_ENDPOINT.md`,
`STORED_ENDPOINT.md`, `SCHEMA_VALIDATION.md`, `BLOG_COMPONENT.md`, `PAGE_COMPONENT.md`. Useful for
intent, but **the file paths in them predate the `collections/` reorg** — `access.ts`, `roles.ts`,
`module.ts`, and the `COLLECTIONS` map are cited as `functions/src/*.ts` when they now live in
`functions/src/collections/`. Trust the code over these paths.

## Firebase Configuration

- **`.firebaserc`** - Project ID binding
- **`firebase.json`** - Hosting, functions, emulator config
- **`firestore.rules`** - Deny-all (all access through functions)
- **`storage.rules`** - Reads are an ALLOWLIST of legacy folders (`blog/`, `public/`, `users/`), no default rule. Storage areas share the bucket and are served only by `/blob` (D21)
- **`src/firebase-config.ts`** - Client-side Firebase config (API keys)

**Hosting rewrites matter more than they look.** `firebase.json` routes `/sitemap.xml` → `sitemap`,
`/esm/*` → `esm`, `/stored/**` → `stored`, `/blob/**` → `blob`, and then **`**` → `prefetch`** — so every request not
matching a static file in `dist/` is served by the `prefetch` function, not by static hosting. That
catch-all is what makes SSR/SEO work, and it means a routing or 404 bug in production is usually a
`prefetch.ts` bug. (Per ROADMAP Phase 2, `prefetch.ts` and `sitemap.ts` are slated for removal —
so change these rewrites deliberately, not incidentally.) `hosting.headers` also sets a CSP that
allows `unsafe-eval` and a specific CDN allowlist; dynamically loaded `/esm` modules depend on it.
Hosting's headers **replace** headers a function sets, so the sandbox for files served from the
site's own origin is a second header rule, `/@(blob|stored)/**`, placed after the site-wide one and
equal to `SANDBOX_CSP` in `blob-handler.ts` (tests pin both).
