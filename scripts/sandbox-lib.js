/**
 * Shared guards for the sandbox scripts.
 *
 * These scripts link billing, create databases, deploy, and — in the case of
 * `reset-sandbox.js` — run `firestore:delete --all-collections`, which is the
 * single most destructive command in this repo. Every guard that keeps them off
 * production lives HERE, in one file, so there is exactly one place to audit and
 * no chance of the two scripts disagreeing about what "production" means.
 *
 * The rule: a sandbox script must resolve its target through `resolveSandbox()`
 * and must never accept a bare project id from the command line. An alias in
 * `.firebaserc` is the only way to name a target, and the alias `default` is
 * refused outright.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import { execSync } from 'child_process'
import { randomBytes } from 'crypto'
import { fileURLToPath } from 'url'
import { functionsBase, isRegion, regionFrom } from '../functions/shared/region.ts'
import { hostSettings } from '../functions/shared/host.ts'
import { MINTED_AT, SIGNED_IN_BY } from '../functions/src/auth/sign-in-level.ts'
import { hostVariables } from './dotenv.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const projectRoot = path.resolve(__dirname, '..')

export const FIREBASE = 'npx -y firebase-tools@latest'

export const readRc = (root = projectRoot) => {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(root, '.firebaserc'), 'utf-8')
    )
  } catch {
    return { projects: {} }
  }
}

/**
 * The project id a deploy targets. firebase-tools sets `GCLOUD_PROJECT` to
 * whatever `-P` named, and that may be an alias from .firebaserc rather than
 * the id (#5116: a deploy by alias was refused, because the Logging API was
 * asked about `projects/<alias>`). Every predeploy hook reads its target
 * through this.
 */
export const deployTargetId = (target, rc = readRc()) => (target && rc.projects?.[target]) || target

export const writeRc = (rc, root = projectRoot) =>
  fs.writeFileSync(
    path.join(root, '.firebaserc'),
    JSON.stringify(rc, null, 2) + '\n'
  )

/**
 * The PLATFORM surface — what a consumer host actually needs (#21).
 *
 * A consumer provisioning a host for their own library was getting all of
 * loewald.com besides: fourteen public Cloud Run services, two placeholder
 * secrets for an LLM endpoint they never asked for, and a blog's seed data.
 * None of it broke anything; all of it is theirs to wonder about, and a
 * function list a host's owner cannot account for is a security surface they
 * cannot reason about.
 *
 * `hello` is in the list deliberately, despite reading like site furniture: it
 * is the only "what roles do I have?" probe, and #19 established that an agent
 * has to be able to ask. `stored` is NOT, for the same reason it is excluded
 * from the invoker bindings — storage.rules still allows world reads on
 * user-scoped paths (#3).
 */
export const PLATFORM_FUNCTIONS = [
  'doc',
  'docs',
  'user',
  'hello',
  'claim',
  'install',
  'token',
  'authorize',
  // Storage areas (#1136): files permissioned like collections.
  'blob',
  // Public resources an installed `outbound` capability reads (#4841).
  'outbound',
  // Sign-in with an emailed code, for apps in a native shell (#4840).
  'signin',
  // Installed stored procedures (D30), e.g. a store's purchase notifications.
  'run',
  // Link previews (D32): a host's site rewrites a declared route to it.
  'preview',
]

/**
 * Everything else this repo deploys — loewald.com's own surface. A shared
 * host's source does not even bind these (functions/src/index.ts, #4855).
 */
export const SITE_FUNCTIONS = [
  'prefetch',
  'prefetchData',
  'sitemap',
  'esm',
  'cachedQuery',
  'stored',
  'gen',
]

/**
 * The secrets the source declares (`gen`'s, functions/src/gen.ts) on a host
 * that binds the site's functions. The CLI refuses to deploy until each exists,
 * whatever `--only` leaves out, so the provisioner makes placeholders for them
 * on a host's own project. A shared host declares none (host.test.ts checks
 * both against what the CLI would find).
 */
export const PLACEHOLDER_SECRETS = [
  'gemini-api-key',
  'chatgpt-api-key',
]

/**
 * A host records WHOSE it is, at `system:host/identity` (#23).
 *
 * `resolveSandbox()` only ever asked "is this production?". That cannot tell a
 * throwaway project the maintainer made to test on from a host somebody else
 * is using — and the difference matters enormously, because the verify scripts
 * mint privileged principals, delete role documents and install libraries.
 *
 * Run against a consumer's host, `verify-install.js` deleted that consumer's
 * `configurator` role document: it mints `sandbox-installer@example.test`,
 * which is the SAME deterministic identity the consumer had used to claim,
 * because `sandbox-token.js` is the documented way to get an ID token. The
 * verifier could not tell the consumer's principal from its own.
 *
 * `system:host` is unregistered, so deny-default keeps it out of /doc.
 */
export const HOST_IDENTITY = { collection: 'system:host', doc: 'identity' }

/** The host marker in a database: { purpose, alias } or null. */
export async function readHostMarker(projectId, database) {
  const res = await api(
    'GET',
    `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${database}/documents/${encodeURIComponent(HOST_IDENTITY.collection)}/${HOST_IDENTITY.doc}`
  )
  if (!res.ok) return null
  return { purpose: res.json?.fields?.purpose?.stringValue ?? null, alias: res.json?.fields?.alias?.stringValue ?? null }
}

/** The host's purpose, or null when its database is unmarked or marked for another alias (0.6.0 re-review MB). */
export const readHostPurpose = async (projectId, options) => {
  if (!options?.alias) throw new Error(`readHostPurpose(${projectId}): pass the alias the script resolved`)
  const marker = await readHostMarker(projectId, hostDatabaseOf(projectId, options))
  return marker && marker.alias === options.alias ? marker.purpose : null
}

/**
 * Whether a script may act on a host, or why not: the ONE rule for every
 * script that writes to a host (0.6.0 review M1, re-review MB). It was five
 * copies, and the fix for M1 reached one of them.
 *
 * `marker` is read from the database the action touches. A shared host whose
 * functions/.env is missing or misread falls back to the app's defaults, and
 * the app's (default) database carries no marker of ours, or another host's.
 * So:
 * - no marker, or a marker naming another alias (or none): refused, whatever
 *   the flags;
 * - `need: 'platform-sandbox'` (wiping tools): only a platform sandbox;
 * - otherwise a platform sandbox, or a `consumer` host with --i-own-this-host,
 *   which overrides that marker only and never the read.
 * Production is exempt (it has its own guards), except from wiping tools.
 */
export function hostRefusal({ projectId, productionId, marker, alias, iOwnThisHost = false, need = 'host', database = '(default)' }) {
  if (projectId === productionId) return need === 'platform-sandbox' ? `${projectId} is production` : null
  if (!marker) {
    return (
      `Its database ${database} carries no host marker (system:host/identity), so this cannot be shown to be ` +
      'aimed at a host of ours. A shared host whose functions/.env file is missing or misread looks exactly like this, ' +
      "aimed at the app's (default) database, so --i-own-this-host does not override it. Provision the host (which marks it), " +
      `or check functions/.env.${alias}.`
    )
  }
  if (marker.alias !== alias) {
    return marker.alias
      ? `Its database ${database} belongs to host "${marker.alias}", not "${alias}". Check functions/.env.${alias}: without its settings this would land on the other host.`
      : `Its database ${database}'s marker names no alias, so it cannot be shown to be "${alias}"'s. Re-provision the host, which writes the alias into its marker.`
  }
  if (marker.purpose === 'platform-sandbox') return null
  if (need === 'platform-sandbox') return `It is marked \`${marker.purpose}\`, not platform-sandbox: this wipes only throwaway sandboxes.`
  if (iOwnThisHost) return null
  return marker.purpose === 'consumer'
    ? 'It is marked `consumer`: somebody else runs it. If it really is yours: --i-own-this-host'
    : `It is marked \`${marker.purpose}\`, which this script does not know. If it really is yours: --i-own-this-host`
}

/** Read the marker of the host's database and refuse (exit 1) if the rule says no. Every writing script calls this. */
export async function assertHost(projectId, { alias, argv = process.argv, need = 'host' } = {}) {
  if (!alias) throw new Error(`assertHost(${projectId}): pass the alias the script resolved`)
  const productionId = productionProjectId()
  const database = projectId === productionId ? '(default)' : hostDatabaseOf(projectId, { alias })
  const marker = projectId === productionId ? null : await readHostMarker(projectId, database)
  const refusal = hostRefusal({ projectId, productionId, marker, alias, iOwnThisHost: argv.includes('--i-own-this-host'), need, database })
  if (refusal) {
    console.error(`\nRefusing to run against ${projectId} (${alias}).\n  ${refusal}\n`)
    process.exit(1)
  }
}

/**
 * Refuse to run a destructive probe against somebody else's host.
 *
 * Fails CLOSED on an UNMARKED host too: every host provisioned before this
 * existed is unmarked, and one of them turned out to be a consumer's. "I could
 * not tell" must not read as "go ahead".
 */
/** Refuse to run a destructive probe against somebody else's host: assertHost, kept under its old name for the probes. */
export const assertProbeAllowed = (projectId, options) => assertHost(projectId, options)

/**
 * The address a PERSON is sent to: the host's own site, never its functions'
 * `…cloudfunctions.net` address. Google sign-in only works from a host's
 * authorized domains, and `<project>.web.app` always is one; the function
 * address never is (found live 2026-10-05). Hosting rewrites /authorize, /claim
 * and /install to their functions, so the same paths work on both.
 */
/**
 * How many rows an anonymous `/docs` list of `collection` returns (up to `c`),
 * or `null` when the host's answer cannot be read. A 404 is an answer: the
 * collection does not exist (or is not public), so 0. A network error, a 5xx
 * or a body that is not a list is NOT zero, and a guard that took it for zero
 * passed exactly when it could not see (0.4.0 review C4).
 */
export async function publicCount(fnBase, collection, { c = 1, fetchImpl = fetch } = {}) {
  let r
  try {
    r = await fetchImpl(`${fnBase}/docs?p=${collection}&f=path&c=${c}`)
  } catch {
    return null
  }
  if (r.status === 404) return 0
  if (!r.ok) return null
  const rows = await r.json().catch(() => null)
  return Array.isArray(rows) ? rows.length : null
}

export const siteBase = (projectId) => `https://${projectId}.web.app`

/**
 * What to do when a test identity's password sign-up is refused because the
 * host has no password sign-in (0.8.0 review F7), or null for another refusal.
 * A host provisioned with the platform profile has it only with
 * `--test-password-signin` (#4905 turned it off: anyone holding the public API
 * key can then make an account).
 */
export const passwordSignInRemedy = (reason) =>
  /OPERATION_NOT_ALLOWED|PASSWORD_LOGIN_DISABLED/.test(String(reason ?? ''))
    ? 'This host has no password sign-in, which the test identities (and the verify-*.js scripts) need. ' +
      'On a THROWAWAY host, provision it with --test-password-signin (anyone holding the public API key can then ' +
      'make an account), or turn on Email/Password in the console. A host with real users should not.'
    : null

/**
 * A host's `HOST_*` settings from the `functions/.env` files Firebase loads for
 * it: `.env`, then `.env.<alias>` or `.env.<projectId>` (the CLI refuses both).
 *
 * One project can hold two hosts under two aliases (a site host and a shared
 * sync host, say), each with its own file. So pass the alias where it is known;
 * without one, a project with more than one alias file is ambiguous and
 * throws rather than blend two hosts' settings.
 */
export function hostEnv(projectId, { alias, dir = path.join(projectRoot, 'functions') } = {}) {
  // The alias the script resolved, always: re-deriving it here picked a
  // different host from the one the script acts on (0.6.0 review M2).
  if (!alias) throw new Error(`hostEnv(${projectId}): pass the alias the script resolved`)
  // The CLI's own rule: .env.<alias> or .env.<projectId>, never both.
  const byAlias = `.env.${alias}`
  const byProject = `.env.${projectId}`
  const exists = (name) => fs.existsSync(path.join(dir, name))
  if (alias !== projectId && exists(byAlias) && exists(byProject)) {
    throw new Error(`${projectId} has both ${byProject} and ${byAlias}; the firebase CLI refuses that, so this does too`)
  }
  const own = exists(byAlias) ? byAlias : exists(byProject) ? byProject : null
  const env = {}
  for (const name of ['.env', own].filter(Boolean)) {
    const file = path.join(dir, name)
    if (!fs.existsSync(file)) continue
    // The CLI's grammar, so this and the deploy read the same settings (0.6.0 review M1).
    Object.assign(env, hostVariables(fs.readFileSync(file, 'utf-8'), name))
  }
  return env
}

/** The region a host's functions run in (#4844); us-central1 when it names none. */
export const hostRegion = (projectId, options) => regionFrom(hostEnv(projectId, options))

/** What a host owns in its project (#4845; functions/shared/host.ts). Throws on a half-shared host. */
export function hostSettingsOf(projectId, options) {
  const settings = hostSettings(hostEnv(projectId, options))
  // The project's default bucket and site are the app's (0.6.0 review).
  if (settings.shared && [`${projectId}.appspot.com`, `${projectId}.firebasestorage.app`].includes(settings.bucket)) {
    throw new Error(`HOST_BUCKET ${settings.bucket} is ${projectId}'s default bucket, the app's: a shared host needs its own`)
  }
  if (settings.shared && settings.site === projectId) {
    throw new Error(`HOST_SITE ${projectId} is the project's default site, the app's: use none, or a second site`)
  }
  // Its rewrites would reach functions a shared host never deploys, or the
  // app's of the same name (0.6.0 re-review). Not designed yet: #4847.
  if (settings.shared && settings.site !== 'none') {
    throw new Error(`HOST_SITE ${settings.site}: a shared host with its own site is not supported yet (#4847); use none`)
  }
  return settings
}

/** The host's Firestore database id: `(default)`, or a shared host's own. */
export const hostDatabaseOf = (projectId, options) => hostSettingsOf(projectId, options).database

/** The storage deploy target a shared host's bucket is mapped to in `.firebaserc`. */
export const HOST_STORAGE_TARGET = 'host'

/** The storage rules a shared host deploys: deny all, trusting no claim. */
export const SHARED_STORAGE_RULES = 'storage.shared.rules'

/**
 * The Firebase config a SHARED host deploys with (#4845): only its own
 * codebase, its own database's rules and indexes, its own bucket's rules (by
 * deploy target), and Hosting only for its own site. Nothing in it can reach
 * the app's functions, database, bucket or site, which is the point: the CLI
 * deploys, and with --force deletes, only within what the config names.
 */
export function hostFirebaseConfig(base, settings) {
  const one = (x) => (Array.isArray(x) ? x[0] : x)
  const functions = (Array.isArray(base.functions) ? base.functions : [base.functions])
    .filter((f) => (f.codebase ?? 'default') === 'default')
    .map((f) => ({ ...f, codebase: settings.codebase }))
  const config = {
    functions,
    firestore: [{ database: settings.database, rules: one(base.firestore).rules, indexes: one(base.firestore).indexes }],
    // Not the project's storage.rules: those trust the project-wide `roles`
    // claim, which the app or another host may set (0.6.0 review M4).
    storage: [{ target: HOST_STORAGE_TARGET, rules: SHARED_STORAGE_RULES }],
  }
  if (settings.site !== 'none') config.hosting = { ...one(base.hosting), site: settings.site }
  return config
}

/**
 * Write the config a shared host deploys with, beside firebase.json (paths in
 * it are relative to its folder), and map its bucket to the storage target in
 * `.firebaserc`. Returns the config's path, or null for a host that owns its
 * project and deploys with firebase.json itself.
 */
export function writeHostFirebaseConfig(alias, projectId, { settings = hostSettingsOf(projectId, { alias }), root = projectRoot } = {}) {
  if (!settings.shared) return null
  const base = JSON.parse(fs.readFileSync(path.join(root, 'firebase.json'), 'utf-8'))
  const file = path.join(root, `firebase.${alias}.json`)
  fs.writeFileSync(file, JSON.stringify(hostFirebaseConfig(base, settings), null, 2) + '\n')
  const rc = readRc(root)
  const targets = (rc.targets ??= {})
  const project = (targets[projectId] ??= {})
  const storage = (project.storage ??= {})
  if (JSON.stringify(storage[HOST_STORAGE_TARGET]) !== JSON.stringify([settings.bucket])) {
    storage[HOST_STORAGE_TARGET] = [settings.bucket]
    writeRc(rc, root)
  }
  return file
}

/** A host's functions base URL, in its region. */
export const functionsBaseOf = (projectId, options) => functionsBase(projectId, hostRegion(projectId, options))

/**
 * Where a PERSON is sent for /claim, an install approval or /authorize: the
 * host's own site (siteBase), or, on a host whose Hosting is an app's
 * (HOST_SITE=none, #4905), its functions' address. That site has no /claim or
 * /install (#4848: install-manifest's proposal answered 404 there), and the
 * functions' address then has to be in Auth's authorized domains for Google
 * sign-in to work on it (`signInDomainNote`).
 */
export const personBaseOf = (projectId, options) =>
  hostSettingsOf(projectId, options).site === 'none' ? functionsBaseOf(projectId, options) : siteBase(projectId)

/** What to tell a person sent to a functions' address, or '' for a host's own site. */
export const signInDomainNote = (base) =>
  base.endsWith('.cloudfunctions.net')
    ? `  (Google sign-in there needs ${new URL(base).host} in the project's Authentication > Settings > Authorized domains.)`
    : ''

/**
 * The `functions/.env` file a host's settings go in. `.env.<alias>` when it
 * exists; else `.env.<projectId>` if that is this host's (no other alias names
 * the project); else a new `.env.<alias>`. Never a projectId file beside an
 * alias file: the CLI refuses a host with both, and a project holding two
 * hosts needs one file per alias.
 */
export function hostEnvFile(projectId, alias, { dir = path.join(projectRoot, 'functions'), rc = readRc() } = {}) {
  const byAlias = path.join(dir, `.env.${alias}`)
  if (fs.existsSync(byAlias)) return byAlias
  const byProject = path.join(dir, `.env.${projectId}`)
  if (!fs.existsSync(byProject)) return byAlias
  const others = Object.entries(rc.projects ?? {}).filter(([a, p]) => p === projectId && a !== alias)
  if (others.length) {
    throw new Error(
      `${projectId} already has a host with its settings in .env.${projectId}. A second host there needs ` +
        `one file per alias: rename that file to .env.<its alias> (${others.map(([a]) => a).join(' or ')}) first`
    )
  }
  return byProject
}

/**
 * `.env` text with `HOST_REGION=<region>` in it (#4844). Refuses to change a
 * region the text already names: moving a live host's functions leaves the
 * old ones running, so it is its own operation, not a provisioning step.
 */
export function withHostRegion(text, region) {
  if (!isRegion(region)) throw new Error(`${JSON.stringify(region)} is not a region (for example europe-west1)`)
  const current = hostVariables(text).HOST_REGION
  if (current === region) return text
  if (current) {
    throw new Error(
      `this host already runs in ${current}; moving it to ${region} deletes its functions there and ` +
        'recreates them under new URLs, so do that deliberately, not by provisioning'
    )
  }
  const block = `# Where this host's functions run (#4844; functions/shared/region.ts).\nHOST_REGION=${region}\n`
  if (!text) return block
  return `${text}${text.endsWith('\n') ? '' : '\n'}\n${block}`
}

/** The production project id. Anything equal to this is off limits, always. */
export const productionProjectId = () => readRc().projects?.default ?? null

/**
 * Resolve an alias to a project id, refusing anything that could be production.
 *
 * Four independent checks, because one guard is a typo away from being no guard:
 *   1. the alias may not be `default`;
 *   2. the alias must exist in `.firebaserc` (no bare project ids);
 *   3. the resolved id may not equal the production id;
 *   4. the resolved id must not be the known-live project, by name.
 *
 * (4) is belt-and-braces against someone "helpfully" repointing `default`.
 */
const KNOWN_PRODUCTION = 'liquid-force-425209-g2'

export function resolveSandbox(alias) {
  if (!alias || alias === 'default') {
    throw new Error(
      `Refusing to operate on alias "${alias ?? '(none)'}". ` +
        'Sandbox scripts never target the default/production project.'
    )
  }
  const projects = readRc().projects ?? {}
  const id = projects[alias]
  if (!id) {
    throw new Error(
      `No alias "${alias}" in .firebaserc. Known: ${Object.keys(projects).join(', ') || '(none)'}\n` +
        'Add it first — sandbox scripts will not accept a raw project id.'
    )
  }
  const prod = productionProjectId()
  if (id === prod) {
    throw new Error(
      `Alias "${alias}" resolves to "${id}", which is the DEFAULT (production) project. Refusing.`
    )
  }
  if (id === KNOWN_PRODUCTION) {
    throw new Error(
      `Alias "${alias}" resolves to the known production project "${KNOWN_PRODUCTION}". Refusing.`
    )
  }
  return { alias, projectId: id }
}

export const token = () =>
  execSync('gcloud auth print-access-token', {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

export async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token()}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { raw: text }
  }
  return { ok: res.ok, status: res.status, json }
}

export const run = (command, { dryRun, cwd = projectRoot } = {}) => {
  if (dryRun) {
    console.log(`   [dry-run] ${command}`)
    return null
  }
  console.log(`   $ ${command}`)
  return execSync(command, { cwd, stdio: 'inherit' })
}

export const capture = (command, { cwd = projectRoot } = {}) =>
  execSync(command, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })

export const parseArgs = (argv) => {
  const args = argv.slice(2)
  const has = (n) => args.includes(`--${n}`)
  const val = (n) => {
    const i = args.indexOf(`--${n}`)
    return i !== -1 ? args[i + 1] : undefined
  }
  return { args, has, val }
}

/**
 * The Cloud Storage location that sits with a Firestore location: a bucket
 * belongs where its data is, and a default bucket's location is permanent.
 * Firestore's multi-regions name their own sets (nam5, nam7, eur3); a regional
 * id (europe-west1) is the same in both.
 */
export function storageLocationFor(firestoreLocation) {
  const loc = String(firestoreLocation ?? '').toLowerCase()
  if (loc === 'nam5' || loc === 'nam7') return 'US'
  if (loc === 'eur3') return 'EU'
  if (/^[a-z]+-[a-z]+\d+$/.test(loc)) return loc.toUpperCase()
  return null
}

/**
 * Refuse a flag a script does not know, before it acts on the ones it does:
 * a mistyped flag beside --apply should stop the run, not be ignored. Returns
 * the unknown flags.
 */
export function unknownFlags(argv, { values = [], switches = [] }) {
  const args = argv.slice(2)
  const unknown = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) continue
    const name = a.slice(2)
    if (values.includes(name)) i++
    else if (!switches.includes(name)) unknown.push(a)
  }
  return unknown
}

export const homeBackupRoot = (projectId) =>
  path.join(os.homedir(), 'Backups', 'tosijs-platform', projectId)

/**
 * Refuse a production write without a complete snapshot (`bun run backup`)
 * under `maxHours` old: returns `{ newest, ageHours }` or throws, saying how
 * to fix it. One copy for every script that writes production directly
 * (0.4.0 review B2: set-post-keywords.js and migrate-schema-residue.js each had
 * their own). A snapshot is complete when it has its manifest.json.
 */
export function assertRecentBackup(projectId, { root = homeBackupRoot(projectId), maxHours = 24, now = Date.now() } = {}) {
  const snaps = fs.existsSync(root)
    ? fs
        .readdirSync(root, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}T/.test(e.name) && fs.existsSync(path.join(root, e.name, 'manifest.json')))
        .map((e) => e.name)
        .sort()
    : []
  const newest = snaps[snaps.length - 1]
  if (!newest) throw new Error(`No complete snapshot under ${root}. Run: bun run backup`)
  let takenAt = NaN
  try {
    takenAt = new Date(JSON.parse(fs.readFileSync(path.join(root, newest, 'manifest.json'), 'utf-8')).takenAt).getTime()
  } catch {
    // An unreadable manifest says nothing about when the snapshot was taken.
  }
  if (!Number.isFinite(takenAt)) throw new Error(`The newest snapshot (${newest}) has no readable takenAt. Run: bun run backup`)
  const ageHours = (now - takenAt) / 36e5
  if (ageHours > maxHours) {
    throw new Error(`Newest backup is ${ageHours.toFixed(1)}h old (${newest}). Run: bun run backup`)
  }
  return { newest, ageHours }
}

/**
 * Classify a role document left behind by fixtures, or null.
 *
 * The 0.2.0-beta.3 fix for the seed (#23) protects hosts seeded FROM NOW ON.
 * Hosts seeded earlier still carry the old documents, and nothing removes them
 * — `seed-production` only ever `.set()`s. This is the classifier behind
 * `audit-host.js`, kept pure so it is tested rather than trusted.
 *
 * Two severities, because they call for different actions:
 *
 *   `claimable` — somebody else could sign in and hold it: a contact on a
 *   real, registrable fixture address (`owner@gmail.com` …, the old seed), or a
 *   FIXED sandbox identity (`sandbox-<role>`, or `-pin`) whose password was a
 *   constant in this repo. Fails the audit.
 *
 *   `leftover` — a per-run verify grant (`sandbox-<role>-<8 hex>`). Its
 *   password was random and never printed, so nobody can claim it; it is
 *   clutter worth deleting, not a hole. Reported, never fails the audit —
 *   otherwise a host the verify scripts touched could never report clean.
 *
 * A `sandbox-*` document whose contact is a REAL address is the operator's
 * own (clone-to-sandbox writes `role/sandbox-owner` for the gcloud account)
 * and is not flagged at all.
 */
export const OLD_SEED_ADDRESSES = [
  'owner@gmail.com',
  'admin@gmail.com',
  'writer@gmail.com',
  'rando@gmail.com',
]

const FIXTURE_DOMAIN = /@example\.test$/
const PER_RUN = /^sandbox-.+-[0-9a-f]{8}$/

/** Classify a fixture Auth user by email, or null. Same severities. */
export function fixtureUser(email) {
  const e = String(email ?? '').toLowerCase()
  if (OLD_SEED_ADDRESSES.includes(e)) {
    return { severity: 'claimable', why: 'an old seed address' }
  }
  if (!/^sandbox-/.test(e) || !FIXTURE_DOMAIN.test(e)) return null
  return PER_RUN.test(e.replace(FIXTURE_DOMAIN, ''))
    ? { severity: 'leftover', why: 'a per-run verify identity (random password)' }
    : { severity: 'claimable', why: 'a FIXED sandbox identity (its password was public)' }
}

/**
 * The id of `uid`'s person on a host (D34), made if it has none, straight in
 * the datastore: what `functions/src/persons.ts` does for a first write. Role
 * documents name persons, so a script that grants a test identity a role needs
 * its person first. For test identities made moments ago: it takes no
 * transaction, so it must not race the identity's own first write.
 */
export async function hostPersonFor(projectId, database, uid, { apiFn = api, make = true } = {}) {
  const documents = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${database}/documents`
  const signIn = `${documents}/system%3Asign-in/${encodeURIComponent(uid)}`
  const found = await apiFn('GET', signIn)
  const held = found.ok ? found.json?.fields?.person?.stringValue : undefined
  if (held || !make) return held ?? null
  if (!found.ok && found.status !== 404) throw new Error(`could not read the sign-in record: ${found.status}`)
  const person = randomBytes(15).toString('base64url')
  const _created = { stringValue: new Date().toISOString() }
  for (const [url, fields] of [
    [`${documents}/system%3Aperson/${person}`, { signIns: { arrayValue: { values: [{ stringValue: uid }] } }, _created }],
    [signIn, { person: { stringValue: person }, _created }],
  ]) {
    const wrote = await apiFn('PATCH', url, { fields })
    if (!wrote.ok) throw new Error(`could not make a person: ${wrote.status}`)
  }
  return person
}

export function claimableGrant(id, doc) {
  const roles = doc?.roles ?? []
  const granting = roles.length ? `, granting ${roles.join(',')}` : ''
  const emails = (doc?.contacts ?? [])
    .filter((c) => c?.type === 'email')
    .map((c) => String(c.value ?? '').toLowerCase())

  const seeded = emails.find((e) => OLD_SEED_ADDRESSES.includes(e))
  if (seeded) {
    return { severity: 'claimable', why: `keyed on the old seed address ${seeded}${granting}` }
  }
  if (/^sandbox-/.test(id)) {
    // The operator's own grant (a real contact) is not a fixture.
    if (emails.some((e) => !FIXTURE_DOMAIN.test(e))) return null
    return PER_RUN.test(id)
      ? { severity: 'leftover', why: `a per-run verify grant${granting}` }
      : { severity: 'claimable', why: `a FIXED sandbox grant, password once public${granting}` }
  }
  const fixture = emails.find((e) => FIXTURE_DOMAIN.test(e))
  if (fixture && roles.length) {
    return fixtureUser(fixture)?.severity === 'leftover'
      ? { severity: 'leftover', why: `keyed on ${fixture}${granting}` }
      : { severity: 'claimable', why: `keyed on the fixture address ${fixture}${granting}` }
  }
  return null
}

/**
 * Why a stored NAME would publish contact details, or null (0.2.1).
 *
 * `_by.name` never publishes an email or a contact value now (enforced where
 * `_by` is made), but role documents named that way before 0.2.1 — /claim
 * named every host's first owner after their email — lose their curated name
 * until renamed, and documents written before 0.2.1 still carry it. Same rule
 * as principalIdentity: contains `@`, or equals one of the given contacts.
 */
export function namePublishesContact(name, contacts = []) {
  const n = String(name ?? '').trim()
  if (!n) return null
  if (n.includes('@')) return 'looks like an email address'
  const values = contacts.map((c) => String(c?.value ?? '').trim().toLowerCase())
  if (values.includes(n.toLowerCase())) return 'equals one of its contacts'
  return null
}

/**
 * The account the functions actually RUN as — read from a deployed service,
 * not assumed (a host may set its own).
 */
export async function functionsAccount(projectId, { region, probe = 'user', apiFn = api }) {
  const svc = await apiFn('GET', `https://run.googleapis.com/v2/projects/${projectId}/locations/${region}/services/${probe}`)
  const account = svc.ok ? svc.json?.template?.serviceAccount : null
  if (account) return account
  const proj = await apiFn('GET', `https://cloudresourcemanager.googleapis.com/v1/projects/${projectId}`)
  if (!proj.ok) throw new Error(`cannot read project ${projectId}: ${proj.status}`)
  return `${proj.json.projectNumber}-compute@developer.gserviceaccount.com`
}

/**
 * Sign a test identity in at D34's `provider` level, on a sandbox: a custom
 * token for `uid`, signed as the project's own functions account and marked
 * `operator` (functions/src/auth/sign-in-level.ts), exchanged for an ID token.
 *
 * A password sign-in is `basic`, too weak for the owner, configurator and
 * developer roles (#5037), and no host can lower that. So a script that needs
 * one signs its test person in as the operator, which takes the "Service
 * Account Token Creator" role on that one account: a grant to make on a
 * sandbox, never on production, whose callers refuse it before they get here.
 * `provenAt` (ms) makes it a sign-in from earlier, for acts that need a fresh
 * one. `by: null` leaves out how it was earned, as every token minted before
 * 0.9.0 did.
 */
export async function operatorSignIn(projectId, { region, uid, apiKey, provenAt = Date.now(), by = 'operator', apiFn = api, exchange } = {}) {
  const account = await functionsAccount(projectId, { region, apiFn })
  const now = Date.now()
  const iat = Math.floor(now / 1000)
  const payload = JSON.stringify({
    iss: account,
    sub: account,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat,
    exp: iat + 600,
    uid,
    claims: { [MINTED_AT]: provenAt, ...(by ? { [SIGNED_IN_BY]: by } : {}) },
  })
  const signed = await apiFn('POST', `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${account}:signJwt`, { payload })
  if (!signed.ok) {
    throw new Error(
      `cannot sign a test identity in at provider level (${signed.status}). On a sandbox, let yourself sign as its functions account, once:\n` +
        `  gcloud iam service-accounts add-iam-policy-binding ${account} --project ${projectId} \\\n` +
        '    --member="user:$(gcloud config get-value account)" --role=roles/iam.serviceAccountTokenCreator\n' +
        '  It takes a minute or two to work. Or sign in at basic, for a test that needs no more: --level basic'
    )
  }
  const swap =
    exchange ??
    ((body) =>
      fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((r) => r.json()))
  const session = await swap({ token: signed.json.signedJwt, returnSecureToken: true })
  if (!session.idToken) throw new Error(`Auth refused the signed token: ${session.error?.message ?? 'no idToken'}`)
  return session.idToken
}

/**
 * Let the functions SIGN URLs: grant their runtime service account "Service
 * Account Token Creator" ON ITSELF (D22). Signed URLs need `signBlob`; without
 * it /blob and /stored stream every file through the function.
 *
 * Narrow on purpose: the binding is on the service account's OWN policy, so it
 * can sign as itself and nothing else — not the project-wide grant the console
 * steers you to, which lets it impersonate every service account in the
 * project. Idempotent: reads, merges, writes back only if missing.
 *
 * Returns { account, changed }. Reads happen on a dry run; only the write is
 * suppressed.
 */
export async function grantSelfSigning(projectId, { dryRun = false, region, probe = 'blob' } = {}) {
  if (!region) throw new Error(`grantSelfSigning(${projectId}): pass the host's region`)
  const account = await functionsAccount(projectId, { region, probe })
  const base = `https://iam.googleapis.com/v1/projects/${projectId}/serviceAccounts/${account}`
  const current = await api('POST', `${base}:getIamPolicy`, {})
  // In a fresh project the default account appears only once the provisioner's
  // [2] enables compute.googleapis.com, which a dry run does not do (#4855).
  if (dryRun && current.status === 404) return { account, changed: true }
  if (!current.ok) throw new Error(`cannot read the policy of ${account}: ${current.status} ${JSON.stringify(current.json).slice(0, 200)}`)
  const policy = current.json ?? {}
  const role = 'roles/iam.serviceAccountTokenCreator'
  const member = `serviceAccount:${account}`
  const bindings = policy.bindings ?? []
  const existing = bindings.find((b) => b.role === role)
  if (existing?.members?.includes(member)) return { account, changed: false }
  if (dryRun) return { account, changed: true }
  const next = existing
    ? bindings.map((b) => (b.role === role ? { ...b, members: [...b.members, member] } : b))
    : [...bindings, { role, members: [member] }]
  const set = await api('POST', `${base}:setIamPolicy`, { policy: { ...policy, bindings: next } })
  if (!set.ok) throw new Error(`cannot grant signing to ${account}: ${set.status} ${JSON.stringify(set.json).slice(0, 200)}`)
  return { account, changed: true }
}

/**
 * Let browsers READ signed-URL responses (D22): give the default bucket a CORS
 * rule for GET/HEAD from any origin. Needed once signing is on: /blob and
 * /stored answer with a 302 to storage.googleapis.com, and a page's fetch()
 * that follows it is cross-origin (an <img> does not care; fetch does). Found
 * by virta's upgrade (board #2488).
 *
 * `origin: *` is safe here: the SIGNED URL is the credential. CORS only lets a
 * page read what that URL already grants; it grants nothing by itself.
 * Merged: an existing rule for other methods or origins is kept. Idempotent.
 */
const SIGNED_URL_CORS = {
  origin: ['*'],
  method: ['GET', 'HEAD'],
  responseHeader: ['Content-Type', 'Content-Length', 'Content-Range', 'Cache-Control'],
  maxAgeSeconds: 3600,
}
export async function ensureSignedUrlCors(projectId, { dryRun = false, bucket: named = null } = {}) {
  // A shared host's own bucket (#4845); otherwise the project's default one.
  let bucket = named
  if (!bucket) {
    const def = await api('GET', `https://firebasestorage.googleapis.com/v1beta/projects/${projectId}/defaultBucket`)
    bucket = def.ok ? def.json?.bucket?.name?.split('/').pop() : null
    // A dry run whose step 3b has not made the default bucket yet: it would be
    // made, then allowed, so say that rather than fail (#4905).
    if (!bucket && dryRun && def.status === 404) return { bucket: 'the default bucket (made by step 3b)', changed: true }
    if (!bucket) throw new Error(`cannot find the default bucket of ${projectId}: ${def.status}`)
  }
  const meta = await api('GET', `https://storage.googleapis.com/storage/v1/b/${bucket}?fields=cors`)
  // A dry run provisioning a shared host has not made its bucket yet.
  if (meta.status === 404 && dryRun) return { bucket, changed: true }
  if (!meta.ok) throw new Error(`cannot read CORS of ${bucket}: ${meta.status}`)
  const cors = meta.json?.cors ?? []
  const covered = cors.some(
    (r) => (r.origin ?? []).includes('*') && ['GET', 'HEAD'].every((m) => (r.method ?? []).includes(m))
  )
  if (covered) return { bucket, changed: false }
  if (dryRun) return { bucket, changed: true }
  const set = await api('PATCH', `https://storage.googleapis.com/storage/v1/b/${bucket}?fields=cors`, {
    cors: [...cors, SIGNED_URL_CORS],
  })
  if (!set.ok) throw new Error(`cannot set CORS on ${bucket}: ${set.status} ${JSON.stringify(set.json).slice(0, 200)}`)
  return { bucket, changed: true }
}


/**
 * Get a scoped AGENT token through the /authorize browser loop: no secret is
 * pasted anywhere. Starts a request (poll mode), prints and opens the consent
 * page, and waits for a person to approve it. The token carries exactly the
 * caveats asked for, and never more than the approver holds.
 */
export async function agentToken(base, { label, caveats, open = true, timeoutMs = 5 * 60 * 1000 }) {
  const { createHash } = await import('crypto')
  const verifier = randomBytes(32).toString('base64url')
  const post = (action, body) =>
    fetch(`${base}/authorize?action=${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }))
  const started = await post('start', {
    label,
    caveats,
    codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    mode: 'poll',
  })
  if (!started.json?.requestId) throw new Error(`could not start authorization: ${started.status} ${JSON.stringify(started.json)}`)
  const url = started.json.consentUrl ?? `${base}/authorize?request=${started.json.requestId}`
  console.log(`\nApprove this agent ("${label}") in your browser:\n  ${url}\n`)
  if (open) {
    try {
      execSync(`open "${url}"`)
    } catch {
      // no browser to open: the link above is enough
    }
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500))
    const got = await post('exchange', { requestId: started.json.requestId, verifier })
    if (got.json?.status === 'ready' && got.json.secret) return got.json.secret
    if (got.json?.status && got.json.status !== 'pending') throw new Error(`authorization ${got.json.status}`)
  }
  throw new Error('authorization timed out')
}

/** The project's default Storage bucket name. */
export async function defaultBucket(projectId) {
  const def = await api('GET', `https://firebasestorage.googleapis.com/v1beta/projects/${projectId}/defaultBucket`)
  const bucket = def.ok ? def.json?.bucket?.name?.split('/').pop() : null
  if (!bucket) throw new Error(`cannot find the default bucket of ${projectId}: ${def.status}`)
  return bucket
}

/**
 * A file name /blob accepts: letters, digits, `.`, `_`, `-`, starting with a
 * letter or digit. Runs of anything else become one `-`.
 */
export const cleanName = (name) =>
  name
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[-.]+$/, '') || 'file'


/**
 * The settings a host provisioned with `--shared <name>` takes (#4845): a
 * database, a codebase and a bucket of its own, all named after it, and no
 * Hosting unless a site is given.
 */
export function sharedHostEnv(projectId, name, { site = 'none' } = {}) {
  return {
    HOST_DATABASE: name,
    HOST_BUCKET: `${projectId}-${name}`,
    HOST_CODEBASE: name,
    HOST_SITE: site,
  }
}

/**
 * `.env` text with these HOST_* settings in it. Like `withHostRegion`, it adds
 * what is missing and refuses to change a value already there: re-pointing a
 * live host at another database or bucket strands what it stored.
 */
export function withHostEnv(text, settings) {
  let next = text
  const added = []
  for (const [key, value] of Object.entries(settings)) {
    const current = hostVariables(next)[key]
    if (current === value) continue
    if (current !== undefined) throw new Error(`this host already has ${key}=${current}; it is not changed to ${value}`)
    added.push(`${key}=${value}`)
  }
  if (!added.length) return next
  const block = `# What this host owns in its project (#4845, #4905; functions/shared/host.ts).\n${added.join('\n')}\n`
  if (!next) return block
  return `${next}${next.endsWith('\n') ? '' : '\n'}\n${block}`
}

/** Create a named Firestore database if it is missing. Returns 'exists' | 'created' | 'would create'. */
export async function ensureNamedDatabase(projectId, databaseId, locationId, { dryRun = false } = {}) {
  const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases`
  const existing = await api('GET', `${base}/${databaseId}`)
  if (existing.ok) return 'exists'
  if (dryRun) return 'would create'
  const res = await api('POST', `${base}?databaseId=${encodeURIComponent(databaseId)}`, { locationId, type: 'FIRESTORE_NATIVE' })
  if (!res.ok) throw new Error(`creating database ${databaseId} failed: ${res.status} ${JSON.stringify(res.json).slice(0, 200)}`)
  return 'created'
}

/**
 * Create a bucket of the host's own in its region and link it to Firebase, so
 * storage rules deploy to it. Returns 'exists' | 'created' | 'would create'.
 */
export const HOST_BUCKET_LABEL = 'service-compris-host'

export async function ensureHostBucket(projectId, bucket, location, { dryRun = false, alias, markedHost = false } = {}) {
  const existing = await api('GET', `https://storage.googleapis.com/storage/v1/b/${bucket}?fields=name,labels`)
  let state = 'exists'
  if (existing.ok) {
    // Never adopt a bucket that is not this host's (0.6.0 review): it must
    // carry our label, or (made before labels) belong to a host whose own
    // database already carries this host's marker, in which case it is labelled now.
    const label = existing.json?.labels?.[HOST_BUCKET_LABEL]
    if (label !== alias) {
      if (label || !markedHost) {
        throw new Error(`bucket ${bucket} already exists and is not this host's (label ${label ?? 'none'}); choose another --shared name`)
      }
      if (!dryRun) {
        const labelled = await api('PATCH', `https://storage.googleapis.com/storage/v1/b/${bucket}?fields=labels`, {
          labels: { ...(existing.json?.labels ?? {}), [HOST_BUCKET_LABEL]: alias },
        })
        if (!labelled.ok) throw new Error(`labelling bucket ${bucket} failed: ${labelled.status}`)
      }
    }
  } else {
    if (dryRun) return 'would create'
    const made = await api('POST', `https://storage.googleapis.com/storage/v1/b?project=${projectId}`, {
      name: bucket,
      location,
      labels: { [HOST_BUCKET_LABEL]: alias },
      iamConfiguration: { uniformBucketLevelAccess: { enabled: true } },
    })
    if (!made.ok) throw new Error(`creating bucket ${bucket} failed: ${made.status} ${JSON.stringify(made.json).slice(0, 200)}`)
    state = 'created'
  }
  if (dryRun) return state
  const linked = await api('POST', `https://firebasestorage.googleapis.com/v1beta/projects/${projectId}/buckets/${bucket}:addFirebase`, {})
  // Linking an already linked bucket answers 409.
  if (!linked.ok && linked.status !== 409) {
    throw new Error(`linking bucket ${bucket} to Firebase failed: ${linked.status} ${JSON.stringify(linked.json).slice(0, 200)}`)
  }
  return state
}

/** deploy.js's refusal: the shared rule, for a deploy. */
export const deployRefusal = (args) => hostRefusal({ ...args, need: 'host' })

/**
 * Functions whose platform request log must not be kept (#4841). Cloud Run logs
 * every request with its full URL, and `outbound`'s URL names what was read: its
 * promise is no record of what, or for whom. `preview`'s names what someone
 * shared or opened (a show and an episode), so the same holds for it (D32). So the project's `_Default` sink
 * drops their request logs, and both deployers make that exclusion and check it
 * before deploying (`ensureRequestLogExclusion`).
 */
export const UNLOGGED_FUNCTIONS = ['outbound', 'preview']

/** Which functions answer without CORS, so the deploy check knows them by `Allow: GET` instead. */
export const NO_CORS_FUNCTIONS = ['outbound', 'preview']

/** Did our code answer the deploy check's OPTIONS probe (not Google's front end)? */
export const answeredByUs = (name, headers) =>
  NO_CORS_FUNCTIONS.includes(name) ? /^GET(, HEAD)?$/.test(headers.get('allow') ?? '') : headers.get('access-control-allow-origin') !== null

export const requestLogExclusionFilter = (service) =>
  `resource.type="cloud_run_revision" AND resource.labels.service_name="${service}" AND log_id("run.googleapis.com/requests")`

const sameFilter = (a, b) => String(a ?? '').replace(/\s+/g, ' ').trim() === b

/**
 * Make sure the project's `_Default` log sink drops these functions' request
 * logs. Returns { present, added } (on a dry run, `added` is what would be).
 * Throws when the sink cannot be read or written: the caller refuses to deploy.
 */
export async function ensureRequestLogExclusion(projectId, services = UNLOGGED_FUNCTIONS, { dryRun = false, apiFn = api } = {}) {
  const url = `https://logging.googleapis.com/v2/projects/${projectId}/sinks/_Default`
  const sink = await apiFn('GET', url)
  if (!sink.ok) throw new Error(`cannot read the _Default log sink of ${projectId}: ${sink.status} ${JSON.stringify(sink.json).slice(0, 160)}`)
  const exclusions = sink.json?.exclusions ?? []
  const covers = (service) => exclusions.some((e) => !e.disabled && sameFilter(e.filter, requestLogExclusionFilter(service)))
  const present = services.filter(covers)
  const missing = services.filter((service) => !covers(service))
  if (!missing.length || dryRun) return { present, added: missing }
  const name = (service) => `no-request-log-${service}`
  const next = [
    ...exclusions.filter((e) => !missing.some((service) => e.name === name(service))),
    ...missing.map((service) => ({
      name: name(service),
      description: `service-compris: ${service} keeps no record of what it was asked for (#4841)`,
      filter: requestLogExclusionFilter(service),
    })),
  ]
  const put = await apiFn('PUT', `${url}?updateMask=exclusions`, { ...sink.json, exclusions: next })
  if (!put.ok) throw new Error(`cannot add the request-log exclusion to ${projectId}: ${put.status} ${JSON.stringify(put.json).slice(0, 160)}`)
  const check = await apiFn('GET', url)
  const after = check.json?.exclusions ?? []
  const still = missing.filter((service) => !after.some((e) => !e.disabled && sameFilter(e.filter, requestLogExclusionFilter(service))))
  if (!check.ok || still.length) throw new Error(`the request-log exclusion for ${still.join(', ') || missing.join(', ')} is not in ${projectId}'s _Default sink after writing it`)
  return { present, added: missing }
}

/**
 * A Google API answers 403 "has not been used … or it is disabled" for a minute
 * or so after `gcloud services enable` returns (#4855).
 */
export const serviceStillDisabled = (res) =>
  res.status === 403 && /SERVICE_DISABLED|has not been used|is disabled/.test(JSON.stringify(res.json ?? ''))

/**
 * The functions in one region of a project, as [{ id, codebase }]; a function
 * with no codebase label is `default`'s. `waitSeconds`: how long to wait for an
 * API that was just enabled to answer (the provisioner's deploy step; 0 refuses
 * at once, which the check made before enabling anything relies on).
 */
export async function listFunctions(
  projectId,
  region,
  { apiFn = api, waitSeconds = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}
) {
  const found = []
  let pageToken = ''
  do {
    const url = `https://cloudfunctions.googleapis.com/v2/projects/${projectId}/locations/${region}/functions?pageSize=500${pageToken ? `&pageToken=${pageToken}` : ''}`
    let res = await apiFn('GET', url)
    for (let waited = 0; serviceStillDisabled(res) && waited < waitSeconds; waited += 15) {
      if (!waited) console.log(`   the Cloud Functions API does not answer yet (just enabled?); waiting up to ${waitSeconds}s`)
      await sleep(15_000)
      res = await apiFn('GET', url)
    }
    if (!res.ok) throw new Error(`cannot list the functions of ${projectId} in ${region}: ${res.status} ${JSON.stringify(res.json).slice(0, 160)}`)
    for (const f of res.json?.functions ?? []) {
      found.push({ id: f.name.split('/').pop(), codebase: f.labels?.['firebase-functions-codebase'] ?? 'default' })
    }
    pageToken = res.json?.nextPageToken ?? ''
  } while (pageToken)
  return found
}

const indexKey = (collection, fields) =>
  `${collection}: ${fields
    .filter((f) => f.fieldPath !== '__name__')
    .map((f) => `${f.fieldPath} ${f.order ?? f.arrayConfig}`)
    .join(', ')}`

/**
 * Wait until every composite index the repo declares can be used.
 *
 * `firebase deploy --only firestore` returns once an index is REQUESTED, and
 * Firestore then builds it for some minutes, even over a handful of documents.
 * Functions that query it meanwhile fail with FAILED_PRECONDITION: the
 * sandbox answered 500 to every signed-in request for about five minutes after
 * the deploy that added `role.persons` (2026-12-23, #5036). So a deploy waits
 * here, with the old functions, which don't need it, still serving.
 *
 * Throws when one needs repair, or after `timeoutMs`: nothing is broken then,
 * and deploying again carries on from where it was.
 */
export async function waitForIndexes(
  projectId,
  database,
  { declared, apiFn = api, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), timeoutMs = 30 * 60_000, everyMs = 10_000 } = {}
) {
  const wanted = declared ?? JSON.parse(fs.readFileSync(path.join(projectRoot, 'firestore.indexes.json'), 'utf-8')).indexes
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${database}/collectionGroups/-/indexes`
  for (let waited = 0; ; waited += everyMs) {
    const states = new Map()
    let pageToken = ''
    do {
      // No pageSize: this method refuses any but 0.
      const res = await apiFn('GET', `${url}${pageToken ? `?pageToken=${pageToken}` : ''}`)
      if (!res.ok) throw new Error(`cannot read the indexes of ${projectId}: ${res.status}`)
      for (const i of res.json?.indexes ?? []) states.set(indexKey(i.name.split('/collectionGroups/')[1].split('/')[0], i.fields), i.state)
      pageToken = res.json?.nextPageToken ?? ''
    } while (pageToken)
    const left = wanted.map((i) => indexKey(i.collectionGroup, i.fields)).filter((key) => states.get(key) !== 'READY')
    if (!left.length) return { waitedMs: waited }
    const broken = left.filter((key) => states.get(key) === 'NEEDS_REPAIR')
    if (broken.length) throw new Error(`index needs repair: ${broken.join('; ')}`)
    if (waited >= timeoutMs) throw new Error(`still not built after ${Math.round(waited / 60_000)} minutes: ${left.join('; ')}`)
    if (!waited) console.log(`   waiting for Firestore to build: ${left.join('; ')}`)
    await sleep(everyMs)
  }
}

/**
 * Functions this deploy would take over (0.6.0 review B1). The CLI files an
 * existing function into the deploying codebase by project, region and id
 * before it looks at the codebase label, so a same-named function of another
 * codebase is silently UPDATED to run our code and relabelled ours, with or
 * without --force (reproduced on the sandbox at 15.38.1). Any id we deploy
 * that exists here under another codebase is refused, by name.
 * Upstream: https://github.com/firebase/firebase-tools/issues/11670 (UPSTREAM.md).
 * Drop this guard only once a released CLI refuses it, checked by a live repro.
 */
export function functionTakeovers(existing, ids, codebase) {
  const ours = new Set(ids.map((id) => id.toLowerCase()))
  return existing
    .filter((f) => ours.has(f.id.toLowerCase()) && f.codebase !== codebase)
    .map((f) => `${f.id} (owned by codebase ${f.codebase})`)
}

/**
 * The host's bucket: a shared host's own, else the project's default one as
 * the API reports it (0.6.0 review M3). Scripts ask this, never assume
 * `<project>.appspot.com`: in a shared project the default bucket is the app's.
 */
export async function hostBucketName(projectId, options) {
  return hostSettingsOf(projectId, options).bucket ?? (await defaultBucket(projectId))
}

/**
 * `--database '<id>'`, quoted for the shell (0.6.0 re-review MA): an unquoted
 * `(default)` is a syntax error to /bin/sh, so the reset could not run at all.
 */
export function databaseFlag(database) {
  if (!/^\(default\)$|^[a-z][a-z0-9-]{2,61}[a-z0-9]$/.test(database)) throw new Error(`not a database id: ${JSON.stringify(database)}`)
  return `--database '${database}'`
}

/** The command reset-sandbox runs: the host's own database, by alias. */
export const resetCommand = ({ database, alias }) => `${FIREBASE} firestore:delete --all-collections --force ${databaseFlag(database)} -P ${alias}`

/**
 * Everything that must hold before a deploy, in one place, so deploy.js and the
 * provisioner run the same checks and a test can pin that both call it (0.6.0
 * re-review MD): the host rule on the database the deploy writes, and no
 * function of another codebase taken over in the region.
 */
export function preDeployRefusals({ projectId, productionId, marker, alias, iOwnThisHost, database, listing, ids, codebase, region }) {
  const refusals = []
  const host = hostRefusal({ projectId, productionId, marker, alias, iOwnThisHost, need: 'host', database })
  if (host) refusals.push(host)
  const takeovers = functionTakeovers(listing, ids, codebase)
  if (takeovers.length) {
    refusals.push(
      `in ${region} this would take over ${takeovers.join(', ')}. A function belongs to one codebase per region: ` +
        'choose another HOST_REGION for this host, or another name.'
    )
  }
  return refusals
}

/** Is this API answer a service that was never enabled? Nothing can exist behind it. */
const serviceDisabled = (res) => res.status === 403 && /SERVICE_DISABLED|has not been used|is disabled/.test(JSON.stringify(res.json ?? {}))

/**
 * What an own-project provisioning must know about a project before it writes
 * anything (0.6.0 re-review MC). Each item is `{ found }` (true/false) or
 * `{ unknown: why }` when the lookup failed for any reason but a confirmed
 * absence (404, or an API never enabled).
 */
export async function ownProjectEvidence(projectId, { apiFn = api } = {}) {
  const evidence = {}
  const look = async (name, fn) => {
    try {
      evidence[name] = await fn()
    } catch (e) {
      evidence[name] = { unknown: String(e.message ?? e).slice(0, 120) }
    }
  }
  const read = async (method, url, body) => {
    const res = await apiFn(method, url, body)
    if (res.ok) return res
    if (res.status === 404 || serviceDisabled(res)) return null
    throw new Error(`${res.status} from ${url.split('?')[0]}`)
  }
  await look('marker', async () => {
    const res = await read('GET', `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${encodeURIComponent(HOST_IDENTITY.collection)}/${HOST_IDENTITY.doc}`)
    return { found: Boolean(res), purpose: res?.json?.fields?.purpose?.stringValue ?? null, alias: res?.json?.fields?.alias?.stringValue ?? null }
  })
  // Every database holding data, and any marker of ours in a NAMED database:
  // a host converting from shared mode to owning its project (#4905) has its
  // marker in its old database, not yet in (default).
  const sharedMarkers = []
  await look('data', async () => {
    const dbs = await read('GET', `https://firestore.googleapis.com/v1/projects/${projectId}/databases`)
    const withData = []
    let where = ''
    for (const db of dbs?.json?.databases ?? []) {
      const id = db.name.split('/').pop()
      const cols = await read('POST', `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${id}/documents:listCollectionIds`, { pageSize: 5 })
      const own = (cols?.json?.collectionIds ?? []).filter((c) => c !== HOST_IDENTITY.collection)
      if (own.length) {
        withData.push(id)
        where ||= `${id}: ${own.join(', ')}`
      }
      if (id !== '(default)') {
        const marker = await read('GET', `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${id}/documents/${encodeURIComponent(HOST_IDENTITY.collection)}/${HOST_IDENTITY.doc}`)
        const alias = marker?.json?.fields?.alias?.stringValue
        if (alias) sharedMarkers.push({ database: id, alias })
      }
    }
    return withData.length ? { found: true, where, databases: withData } : { found: false, databases: [] }
  })
  evidence.sharedMarkers = evidence.data?.unknown ? { unknown: evidence.data.unknown } : { markers: sharedMarkers }
  await look('functions', async () => {
    const res = await read('GET', `https://cloudfunctions.googleapis.com/v2/projects/${projectId}/locations/-/functions?pageSize=50`)
    const names = (res?.json?.functions ?? []).map((f) => f.name.split('/').slice(-3).join('/'))
    return { found: names.length > 0, where: names.slice(0, 5).join(', ') }
  })
  await look('hosting', async () => {
    const res = await read('GET', `https://firebasehosting.googleapis.com/v1beta1/sites/${projectId}/releases?pageSize=1`)
    return { found: (res?.json?.releases ?? []).length > 0 }
  })
  await look('bucket', async () => {
    const def = await read('GET', `https://firebasestorage.googleapis.com/v1beta/projects/${projectId}/defaultBucket`)
    const bucket = def?.json?.bucket?.name?.split('/').pop()
    if (!bucket) return { found: false }
    const objs = await read('GET', `https://storage.googleapis.com/storage/v1/b/${bucket}/o?maxResults=1&fields=items(name)`)
    return { found: (objs?.json?.items ?? []).length > 0, where: bucket }
  })
  return evidence
}

/**
 * Why an own-project provisioning must not proceed, or null (0.6.0 re-review
 * MC). It writes (default), the default bucket, the default codebase and the
 * default site, so the project must be this host's already (its marker, with
 * this alias) or provably empty. Anything else is somebody's, and "could not
 * tell" is a refusal, not a pass.
 */
/** The named database this host is converting from (its marker there, with this alias), or null. */
export function conversionFrom(evidence, alias) {
  return (evidence.sharedMarkers?.markers ?? []).find((m) => m.alias === alias)?.database ?? null
}

export function ownProjectRefusal(evidence, alias) {
  const marker = evidence.marker
  if (marker?.unknown) return `cannot tell whose project this is (marker: ${marker.unknown})`
  if (marker?.found) {
    return marker.alias === alias ? null : `its (default) database is host "${marker.alias ?? 'unnamed'}"'s, not "${alias}"'s`
  }
  // This host, converting from shared mode to owning its project (#4905): its
  // marker is in its old named database. Its functions are its own and the
  // Hosting is the app's; the data must be in that database alone ((default),
  // which will receive it, empty), and the default bucket empty.
  const from = conversionFrom(evidence, alias)
  if (from) {
    if (evidence.data?.unknown) return `could not check data in its databases (${evidence.data.unknown})`
    const elsewhere = (evidence.data?.databases ?? []).filter((id) => id !== from)
    if (elsewhere.length) return `host "${alias}" is converting from its database ${from}, but other databases hold data: ${elsewhere.join(', ')}`
    if (evidence.bucket?.unknown) return `could not check its default bucket (${evidence.bucket.unknown})`
    if (evidence.bucket?.found) return `host "${alias}" is converting from its database ${from}, but the default bucket already holds objects (${evidence.bucket.where})`
    return null
  }
  const problems = []
  for (const [name, label] of [['data', 'data in its databases'], ['functions', 'functions'], ['hosting', 'a Hosting release'], ['bucket', 'objects in its default bucket']]) {
    const item = evidence[name]
    if (item?.unknown) problems.push(`could not check ${label} (${item.unknown})`)
    else if (item?.found) problems.push(`it has ${label}${item.where ? ` (${item.where})` : ''}`)
  }
  return problems.length
    ? `this project is not empty and carries no marker of ours: ${problems.join('; ')}. To put a host beside an app, provision with --shared <name>.`
    : null
}
