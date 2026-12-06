#!/usr/bin/env bun

/**
 * Provision a throwaway Firebase project as a deploy/test target.
 *
 * Stands up everything the platform needs on an empty Firebase project, so you
 * can deploy, install, break and reset without touching the live blog.
 *
 * ## What it does (each step is idempotent — re-running is safe)
 *
 *   1. link a billing account         — Blaze is REQUIRED; Cloud Functions v2
 *                                        will not deploy on the Spark plan
 *   2. enable the needed Google APIs
 *   3. create the Firestore database  (us-central, native mode)
 *   4. create a Web App and GENERATE `src/firebase-config.<alias>.ts` from
 *      `apps:sdkconfig` — apiKey/appId/messagingSenderId are per-project and
 *      cannot be derived from the project id, so this is the step that makes
 *      the whole thing automatable rather than a console copy-paste
 *   5. deploy functions, hosting, firestore rules and storage rules
 *   5b. grant `allUsers` the run.invoker role on the public endpoints
 *   6. seed from initial_state/
 *
 * ## What it CANNOT do
 *
 * **Google sign-in must be enabled by hand, once, in the console.** Enabling an
 * OAuth sign-in provider needs an OAuth client that Firebase only provisions
 * through console flows; the Identity Toolkit admin API cannot create one. This
 * platform is Google-sign-in-only, so until you click it no human can
 * authenticate against the sandbox (anonymous/public paths still work). The
 * script prints the exact URL and stops short of pretending otherwise.
 *
 * ## Safety
 *
 * - **DRY RUN BY DEFAULT.** `--apply` is required to change anything.
 * - Targets are named by `.firebaserc` ALIAS only — never a raw project id —
 *   and the alias `default` is refused. See `sandbox-lib.js`, which holds every
 *   production guard in one auditable place.
 *
 * ## Usage
 *
 *   bun scripts/provision-sandbox.js --alias sandbox --project service-compris-test
 *   bun scripts/provision-sandbox.js --alias sandbox --apply
 *
 * `--project` is only needed the first time, to write the alias into
 * `.firebaserc`. After that the alias is enough.
 *
 * `--functions-region europe-west1` puts the functions there (us-central1
 * otherwise), recorded as `HOST_REGION` in the host's `functions/.env` file so
 * deploys, the client config and every script follow it (#4844). Pair it with
 * `--location`, which places the Firestore database.
 *
 * Prerequisites: `gcloud auth login` (for the access token) and
 * `firebase login`. A newer gcloud is nice but not required — billing and
 * Firestore go through REST here precisely so an old gcloud without the `beta`
 * components still works.
 */

import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import { isRegion } from '../functions/shared/region.ts'
import { hostSettings } from '../functions/shared/host.ts'
import {
  projectRoot,
  FIREBASE,
  readRc,
  writeRc,
  resolveSandbox,
  productionProjectId,
  api,
  grantSelfSigning,
  hostEnvFile,
  hostRegion,
  withHostRegion,
  hostSettingsOf,
  sharedHostEnv,
  withHostEnv,
  ensureNamedDatabase,
  ensureHostBucket,
  writeHostFirebaseConfig,
  readHostMarker,
  listFunctions,
  functionTakeovers,
  preDeployRefusals,
  ownProjectEvidence,
  ownProjectRefusal,
  conversionFrom,
  productionProjectId as productionId,
  ensureSignedUrlCors,
  run,
  capture,
  parseArgs,
  storageLocationFor,
  unknownFlags,
  PLATFORM_FUNCTIONS,
  SITE_FUNCTIONS,
  PLACEHOLDER_SECRETS,
  UNLOGGED_FUNCTIONS,
  ensureRequestLogExclusion,
  HOST_IDENTITY,
} from './sandbox-lib.js'

/**
 * Fail on a missing gcloud token BEFORE printing anything (#17).
 *
 * Everything here authenticates with one `gcloud auth print-access-token`.
 * When gcloud cannot start — on this machine it refuses under the system
 * Python 3.9 — the failure surfaced several sections into the report, which
 * reads as "the provisioner broke" rather than "gcloud is not working". And
 * the message said only that a command failed, when the entire fix is one
 * environment variable.
 */
const requireGcloud = () => {
  try {
    execSync('gcloud auth print-access-token', { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    const detail = String(e.stderr ?? e.message ?? '')
    console.error('\nCannot get a Google access token — gcloud is not usable.\n')
    if (/Python/i.test(detail)) {
      console.error(
        'gcloud refused to start under this machine\'s Python. Point it at any\n' +
          '  Python 3.10+ and re-run:\n\n' +
          '    export CLOUDSDK_PYTHON=$(which python3.12)   # or any >= 3.10\n'
      )
    } else {
      console.error('  Run `gcloud auth login`, then try again.\n')
    }
    console.error(detail.split('\n').slice(0, 3).join('\n'))
    process.exit(1)
  }
}

const { has, val } = parseArgs(process.argv)

// Every flag, so a mistyped one stops the run instead of being ignored (and
// --help prints this list rather than running a dry run for the default alias).
const VALUE_FLAGS = ['alias', 'project', 'billing', 'location', 'profile', 'functions-region', 'shared', 'site', 'bucket-location']
const SWITCH_FLAGS = ['apply', 'help', 'test-password-signin']
if (has('help')) {
  console.log(
    'usage: bun scripts/provision-sandbox.js --alias <alias> [--project <id>] [--billing <account>]\n' +
      '         [--location <firestore location>] [--bucket-location <storage location>] [--functions-region <region>]\n' +
      '         [--profile full|platform] [--site none] [--shared <name>] [--test-password-signin] [--apply]\n' +
      'A dry run unless --apply. See the comment at the top of this file.'
  )
  process.exit(0)
}
{
  const unknown = unknownFlags(process.argv, { values: VALUE_FLAGS, switches: SWITCH_FLAGS })
  if (unknown.length) {
    console.error(`unknown flag${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')} (bun scripts/provision-sandbox.js --help)`)
    process.exit(2)
  }
}
const APPLY = has('apply')
const ALIAS = val('alias') ?? 'sandbox'
const NEW_PROJECT = val('project')
const BILLING = val('billing')
// `nam5` (US multi-region) — matches production. NOT `us-central`: that is an
// App Engine location id, and the Firestore API rejects it with a confusing
// 403 "Permission denied on 'locations/us-central' (or it may not exist)".
// Valid ids here are nam5/nam7/eur3 or regional ones like europe-west1.
const LOCATION = val('location') ?? 'nam5'
/**
 * `--profile platform` provisions a CONSUMER host: the platform routes only,
 * no site secrets, no blog seed. The default stays `full`, because
 * loewald.com's own sandboxes need the whole thing (#21).
 */
const PROFILE = val('profile') ?? 'full'
const PLATFORM_ONLY = PROFILE === 'platform'
/**
 * Cloud Run region for the deployed functions — NOT `LOCATION`, which is the
 * Firestore multi-region (`nam5`). They are different namespaces that both get
 * called "location", and using the Firestore one here 404s every service, which
 * this script would have reported as a harmless "skipped".
 */
const REGION_FLAG = val('functions-region')
if (REGION_FLAG !== undefined && !isRegion(REGION_FLAG)) {
  console.error(`--functions-region ${JSON.stringify(REGION_FLAG)} is not a region (for example europe-west1)`)
  process.exit(1)
}
/** Set once the project is known: the flag, else what the host already names, else the default (#4844). */
let FUNCTIONS_REGION
/**
 * `--shared <name>`: a host in a project an app already uses (#4845). It gets a
 * database, a codebase and a bucket of its own named <name>, and no Hosting
 * (`--site <id>` gives it a second site instead). It deploys over none of the
 * app's functions, database, rules, bucket or site, and writes no Auth claims.
 * What it does touch, project-wide: it enables APIs, links billing if there is
 * none, and grants the default compute service account Token Creator on itself
 * (for /blob's signed URLs). It runs as that account, which is normally the
 * app's too, so its isolation from the app is in code, not in IAM (0.6.0
 * review M5).
 */
const SHARED = val('shared')
const SITE = val('site')
if (SHARED !== undefined && !PLATFORM_ONLY) {
  console.error('--shared needs --profile platform: a host sharing an app\'s project is a platform host')
  process.exit(1)
}
// `--site none` without --shared: a host that owns its project but leaves its
// Hosting to an app (HOST_SITE=none alone; D31, #4905).
if (SHARED === undefined && SITE !== undefined && (SITE !== 'none' || !PLATFORM_ONLY)) {
  console.error('--site without --shared takes only "none", with --profile platform: a host whose Hosting is an app\'s')
  process.exit(1)
}
/** What the host owns, set once the project is known. */
let SETTINGS
/** The (default) database's location, set at step 3 (the default bucket goes beside it). */
let DATABASE_LOCATION
/** The named database a host converting from shared mode is leaving, if this run is that (#4905). */
let CONVERTING_FROM = null

const dry = !APPLY
const step = (n, title) => console.log(`\n[${n}] ${title}`)

async function main() {
  // BEFORE anything is printed. A token failure reported three sections into
  // the report reads as "the provisioner broke"; reported first, it reads as
  // what it is (#17).
  requireGcloud()
  if (PLATFORM_ONLY) {
    console.log(
      '\nPROFILE: platform — the platform routes only, no site secrets, no seed.\n' +
        `  deploying: ${PLATFORM_FUNCTIONS.join(', ')}\n` +
        `  NOT deploying: ${SITE_FUNCTIONS.join(', ')}\n`
    )
  }

  // --- Alias registration -------------------------------------------------
  const rc = readRc()
  rc.projects = rc.projects ?? {}
  if (NEW_PROJECT) {
    if (NEW_PROJECT === productionProjectId()) {
      throw new Error(
        `--project "${NEW_PROJECT}" is the production project. Refusing.`
      )
    }
    if (rc.projects[ALIAS] && rc.projects[ALIAS] !== NEW_PROJECT) {
      console.log(
        `Alias "${ALIAS}" currently points at ${rc.projects[ALIAS]}; repointing to ${NEW_PROJECT}`
      )
    }
    if (!dry) {
      rc.projects[ALIAS] = NEW_PROJECT
      writeRc(rc)
      console.log(`.firebaserc: ${ALIAS} -> ${NEW_PROJECT}`)
    } else {
      console.log(`   [dry-run] .firebaserc: ${ALIAS} -> ${NEW_PROJECT}`)
      rc.projects[ALIAS] = NEW_PROJECT
    }
  }

  // Resolve through the shared guard. Throws on anything production-shaped.
  const { projectId } =
    dry && NEW_PROJECT
      ? { projectId: NEW_PROJECT }
      : resolveSandbox(ALIAS)

  console.log(
    `\n${dry ? 'DRY RUN' : 'APPLYING'} — provisioning "${ALIAS}" (${projectId})`
  )

  // --- Where the functions run (#4844) ---------------------------------------
  // The flag, recorded as HOST_REGION in the .env file Firebase loads for this
  // host, so the functions, the client config and every script follow it.
  // Without the flag, whatever the host already names (us-central1 if none).
  FUNCTIONS_REGION = REGION_FLAG ?? hostRegion(projectId, { alias: ALIAS })
  if (REGION_FLAG) {
    const envFile = hostEnvFile(projectId, ALIAS)
    const before = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : ''
    const after = withHostRegion(before, REGION_FLAG)
    if (after === before) console.log(`   functions region ${FUNCTIONS_REGION} (already in ${path.relative(projectRoot, envFile)})`)
    else if (dry) console.log(`   [dry-run] functions region ${FUNCTIONS_REGION}: HOST_REGION into ${path.relative(projectRoot, envFile)}`)
    else {
      fs.writeFileSync(envFile, after)
      console.log(`   functions region ${FUNCTIONS_REGION}: wrote HOST_REGION into ${path.relative(projectRoot, envFile)}`)
    }
  } else {
    console.log(`   functions region ${FUNCTIONS_REGION}`)
  }
  if (SHARED !== undefined) {
    // D31: no new shared host until a shared host can run as a service account
    // of its own (#4906). An existing one, already recorded, re-provisions.
    const existingEnv = hostEnvFile(projectId, ALIAS)
    const recorded = fs.existsSync(existingEnv) && /^\s*HOST_DATABASE\s*=/m.test(fs.readFileSync(existingEnv, 'utf-8'))
    if (!recorded) {
      console.error(
        '\nRefusing --shared for a new host (D31). Give the host a project of its own, or, when an app whose\n' +
          'clients use only Auth and this host owns the project, make it that project\'s host with --site none.\n' +
          'A shared host waits for a service account of its own (#4906).\n'
      )
      process.exit(1)
    }
    const shared = sharedHostEnv(projectId, SHARED, { site: SITE ?? 'none' })
    SETTINGS = hostSettings({ ...shared, HOST_REGION: FUNCTIONS_REGION }) // validates the names
    const envFile = hostEnvFile(projectId, ALIAS)
    const before = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : ''
    const after = withHostEnv(before, shared)
    const what = `database ${SETTINGS.database}, bucket ${SETTINGS.bucket}, codebase ${SETTINGS.codebase}, ${SETTINGS.site === 'none' ? 'no Hosting' : `site ${SETTINGS.site}`}`
    if (after === before) console.log(`   shared project: ${what} (already in ${path.relative(projectRoot, envFile)})`)
    else if (dry) console.log(`   [dry-run] shared project: ${what}, into ${path.relative(projectRoot, envFile)}`)
    else {
      fs.writeFileSync(envFile, after)
      console.log(`   shared project: ${what}, written into ${path.relative(projectRoot, envFile)}`)
    }
  } else {
    if (SITE === 'none') {
      const envFile = hostEnvFile(projectId, ALIAS)
      const before = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf-8') : ''
      const after = withHostEnv(before, { HOST_SITE: 'none' })
      if (after === before) console.log(`   no Hosting of ours: HOST_SITE=none (already in ${path.relative(projectRoot, envFile)})`)
      else if (dry) console.log(`   [dry-run] no Hosting of ours: HOST_SITE=none, into ${path.relative(projectRoot, envFile)}`)
      else {
        fs.writeFileSync(envFile, after)
        console.log(`   no Hosting of ours: wrote HOST_SITE=none into ${path.relative(projectRoot, envFile)}`)
      }
    }
    // On a dry run the file isn't written, so the setting is applied here too.
    SETTINGS = { ...hostSettingsOf(projectId, { alias: ALIAS }), ...(SITE === 'none' ? { site: 'none' } : {}) }
  }

  // --- Whose project is this? (0.6.0 review M1, re-review MC) ----------------
  // A host that owns its project writes its (default) database, default bucket,
  // default codebase and default site. So the project must already be this
  // host's (its marker, with this alias) or provably empty: data in any
  // database, functions, a Hosting release or objects in the default bucket
  // mean it is somebody's, and a lookup that fails is "cannot tell", a refusal.
  if (!SETTINGS.shared) {
    const evidence = await ownProjectEvidence(projectId)
    const refusal = ownProjectRefusal(evidence, ALIAS)
    if (refusal) throw new Error(`${projectId}: ${refusal}`)
    const from = conversionFrom(evidence, ALIAS)
    if (from) {
      CONVERTING_FROM = from
      console.log(`   converting host "${ALIAS}" from shared mode: its marker is in database ${from}; (default) is empty and receives its data (#4905)`)
    }
  }

  // Whose functions would this host take over? (0.6.0 review B1) The CLI
  // silently updates a same-named function of another codebase in the same
  // region. Checked here where it can be (a new project may not have the API
  // yet) and again, without exception, just before the deploy.
  const takeoverIds = SETTINGS.shared || PLATFORM_ONLY ? PLATFORM_FUNCTIONS : [...PLATFORM_FUNCTIONS, ...SITE_FUNCTIONS]
  const checkTakeovers = async ({ mustList }) => {
    let existing
    try {
      existing = await listFunctions(projectId, FUNCTIONS_REGION)
    } catch (e) {
      if (mustList) throw e
      console.log(`   could not list functions yet (${e.message.slice(0, 80)}); checked again before the deploy`)
      return
    }
    const takeovers = functionTakeovers(existing, takeoverIds, SETTINGS.codebase)
    if (takeovers.length && dry && CONVERTING_FROM) {
      // A conversion's dry run, before the cutover deletes the old codebase's
      // functions: say what must go first. --apply still refuses until it has.
      console.log(`   [dry-run] converting: delete ${takeovers.join(', ')} before --apply (#4905, cutover step 2)`)
      return
    }
    if (takeovers.length) {
      throw new Error(
        `in ${FUNCTIONS_REGION} this host would take over ${takeovers.join(', ')}. ` +
          'A function belongs to one codebase per region: choose another --functions-region, or another name.'
      )
    }
  }
  await checkTakeovers({ mustList: false })
  console.log(`Production is "${productionProjectId()}" and is not touched.`)

  // --- 1. Billing ---------------------------------------------------------
  step(1, 'Billing (Blaze required for Cloud Functions v2)')
  const billingInfo = await api(
    'GET',
    `https://cloudbilling.googleapis.com/v1/projects/${projectId}/billingInfo`
  )
  if (billingInfo.json?.billingEnabled) {
    console.log(`   already enabled (${billingInfo.json.billingAccountName})`)
  } else {
    let account = BILLING
    if (!account) {
      const list = await api(
        'GET',
        'https://cloudbilling.googleapis.com/v1/billingAccounts'
      )
      const open = (list.json?.billingAccounts ?? []).filter((a) => a.open)
      if (open.length === 1) {
        account = open[0].name
        console.log(`   using the only open account: ${open[0].displayName}`)
      } else {
        console.log('   Open billing accounts:')
        for (const a of open) console.log(`     ${a.name}  ${a.displayName}`)
        throw new Error(
          'Multiple open billing accounts — pass --billing billingAccounts/XXXX'
        )
      }
    }
    if (!account.startsWith('billingAccounts/')) {
      account = `billingAccounts/${account}`
    }
    if (dry) {
      console.log(`   [dry-run] link ${projectId} -> ${account}`)
    } else {
      const res = await api(
        'PUT',
        `https://cloudbilling.googleapis.com/v1/projects/${projectId}/billingInfo`,
        { billingAccountName: account }
      )
      if (!res.ok) {
        throw new Error(`Billing link failed: ${JSON.stringify(res.json)}`)
      }
      console.log(`   linked -> ${account}`)
    }
  }

  // --- 2. APIs ------------------------------------------------------------
  step(2, 'Enable APIs')
  const SERVICES = [
    'firestore.googleapis.com',
    'firebase.googleapis.com',
    'cloudfunctions.googleapis.com',
    'cloudbuild.googleapis.com',
    'run.googleapis.com',
    'artifactregistry.googleapis.com',
    'eventarc.googleapis.com',
    'storage.googleapis.com',
    'identitytoolkit.googleapis.com',
    'firebasestorage.googleapis.com',
    // `gen.ts` calls defineSecret(), so deploy reads Secret Manager even though
    // nothing else here uses it. Without this the deploy dies late, after the
    // functions build, with a raw 403 from secretmanager.googleapis.com.
    'secretmanager.googleapis.com',
    'firebaseextensions.googleapis.com',
    // The functions run as the default compute service account, which exists
    // only once this is on; [5c] grants it Token Creator (#4855).
    'compute.googleapis.com',
  ]
  run(`gcloud services enable ${SERVICES.join(' ')} --project ${projectId}`, {
    dryRun: dry,
  })

  // --- 3. Firestore -------------------------------------------------------
  step(3, `Firestore database (${LOCATION}, native mode)`)
  if (SETTINGS.shared) {
    // The app's (default) database is the app's: create only the host's own.
    const state = await ensureNamedDatabase(projectId, SETTINGS.database, LOCATION, { dryRun: dry })
    console.log(`   ${SETTINGS.database}: ${state}${state === 'exists' ? '' : ` in ${LOCATION}`}`)
    if (state === 'exists') {
      // Never adopt a database that is not this host's (0.6.0 review).
      const marker = await readHostMarker(projectId, SETTINGS.database)
      if (marker?.alias !== ALIAS) {
        throw new Error(`database ${SETTINGS.database} already exists and is not this host's (marker: ${marker ? marker.alias : 'none'}); choose another --shared name`)
      }
    } else if (state === 'created') {
      // Marked at once, so a later failure cannot leave an unclaimed database
      // that a re-run would refuse as someone else's. The database is created
      // by a long-running operation, so the write is retried until it is ready,
      // and a write that never lands stops the run (0.6.0 re-review).
      let marked = null
      for (let attempt = 0; attempt < 20; attempt++) {
        marked = await api('PATCH', `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${SETTINGS.database}/documents/${encodeURIComponent(HOST_IDENTITY.collection)}/${HOST_IDENTITY.doc}`, {
          fields: { purpose: { stringValue: 'consumer' }, alias: { stringValue: ALIAS }, at: { stringValue: new Date().toISOString() } },
        })
        if (marked.ok) break
        await new Promise((resolve) => setTimeout(resolve, 3000))
      }
      if (!marked?.ok) throw new Error(`could not mark the new database ${SETTINGS.database} as this host's: ${marked?.status}`)
    }
  }
  const existing = SETTINGS.shared ? { ok: true, json: {}, skip: true } : await api(
    'GET',
    `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)`
  )
  // Where the host's data lives: the existing (default) database's location,
  // else the one this run creates it in. The default bucket goes beside it.
  DATABASE_LOCATION = existing.ok && !existing.skip ? (existing.json?.locationId ?? LOCATION) : LOCATION
  if (existing.skip) {
    // done above
  } else if (existing.ok) {
    console.log(`   already exists (${existing.json?.locationId ?? '?'})`)
  } else if (dry) {
    console.log(`   [dry-run] create (default) in ${LOCATION}`)
  } else {
    // REST rather than `gcloud firestore databases create` — the flag for
    // location changed between gcloud versions and this machine's is from 2022.
    const res = await api(
      'POST',
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases?databaseId=(default)`,
      { locationId: LOCATION, type: 'FIRESTORE_NATIVE' }
    )
    if (!res.ok) throw new Error(`Firestore create failed: ${JSON.stringify(res.json)}`)
    console.log('   created (this is a long-running op; it may take a minute)')
  }

  // --- 3b. Firebase Storage ------------------------------------------------
  // `firebase deploy` hard-fails with "Firebase Storage has not been set up …
  // click 'Get Started'" if the default bucket does not exist, because
  // firebase.json declares storage rules. It reads like a console-only step and
  // is not: this API does it. The empty-body call returns a bare 400
  // INVALID_ARGUMENT; `location` is required and wants a GCS location ("US"),
  // not a Firestore one ("nam5").
  step('3b', SETTINGS.shared ? 'The host\'s own bucket' : 'Firebase Storage default bucket')
  if (SETTINGS.shared) {
    const marked = (await readHostMarker(projectId, SETTINGS.database))?.alias === ALIAS
    const state = await ensureHostBucket(projectId, SETTINGS.bucket, FUNCTIONS_REGION, { dryRun: dry, alias: ALIAS, markedHost: marked })
    console.log(`   ${SETTINGS.bucket}: ${state}${state === 'exists' ? '' : ` in ${FUNCTIONS_REGION}`}, linked to Firebase`)
  } else {
    // Its location is permanent, so it sits with the data (#4905: it was
    // hard-coded to US, which would have put a europe-west1 host's files there).
    const derived = storageLocationFor(DATABASE_LOCATION)
    const asked = val('bucket-location')
    if (!derived && !asked) throw new Error(`cannot tell which Storage location goes with Firestore's ${DATABASE_LOCATION}: pass --bucket-location`)
    if (asked && derived && asked.toUpperCase() !== derived) {
      throw new Error(`--bucket-location ${asked} is not where the database is (${DATABASE_LOCATION}, so ${derived}); a default bucket's location is permanent`)
    }
    const bucketLocation = (asked ?? derived).toUpperCase()
    if (dry) {
      console.log(`   [dry-run] create default bucket (location ${bucketLocation}, beside the database in ${DATABASE_LOCATION}) unless it exists`)
    } else {
      const res = await api(
        'POST',
        `https://firebasestorage.googleapis.com/v1beta/projects/${projectId}/defaultBucket`,
        { location: bucketLocation }
      )
      if (res.ok) {
        console.log(`   created ${res.json?.bucket?.name?.split('/').pop() ?? ''} in ${bucketLocation}`)
      } else if (res.status === 409) {
        console.log('   already exists')
      } else {
        throw new Error(`Storage init failed: ${JSON.stringify(res.json)}`)
      }
    }
  }

  // --- 3c. Placeholder secrets --------------------------------------------
  // `gen.ts` declares `gemini-api-key` and `chatgpt-api-key` via defineSecret().
  // At deploy time the CLI requires each to EXIST; when one does not it prompts
  // for a value, which hangs a non-interactive run forever.
  //
  // Placeholders, deliberately: the sandbox exists to exercise the install,
  // auth and write paths, none of which call an LLM. `/gen` will fail at
  // runtime with an invalid key, which is the honest outcome — better than
  // copying a live billable credential into a throwaway project. Put a real key
  // in by hand if you ever need /gen here.
  //
  // The CLI demands them whatever `--only` leaves out, so a platform host on
  // its own project needs them too, though it never deploys `gen` (0.6.0 made
  // none for any platform host, and a fresh project could not deploy: #4855).
  // A shared host makes none: its source binds no `gen` (functions/src/index.ts),
  // so nothing lands in the app's Secret Manager (0.6.0 review).
  step('3c', 'Placeholder secrets for defineSecret()')
  // Likewise a host with no site of ours (HOST_SITE=none, #4905): no `gen` is bound.
  const noSiteOfOurs = SETTINGS.shared || SETTINGS.site === 'none'
  if (noSiteOfOurs) {
    console.log("   none: this host's source declares no secrets (it binds only the platform's functions)")
  } else if (PLATFORM_ONLY) {
    console.log("   for `gen`, which this host does not deploy: the CLI demands every secret the source declares")
  }
  for (const secret of noSiteOfOurs ? [] : PLACEHOLDER_SECRETS) {
    if (dry) {
      console.log(`   [dry-run] ensure secret ${secret}`)
      continue
    }
    const exists = await api(
      'GET',
      `https://secretmanager.googleapis.com/v1/projects/${projectId}/secrets/${secret}`
    )
    if (exists.ok) {
      console.log(`   ${secret}: already exists`)
      continue
    }
    const created = await api(
      'POST',
      `https://secretmanager.googleapis.com/v1/projects/${projectId}/secrets?secretId=${secret}`,
      { replication: { automatic: {} } }
    )
    if (!created.ok) {
      throw new Error(`Could not create ${secret}: ${JSON.stringify(created.json)}`)
    }
    const value = Buffer.from('placeholder-not-a-real-key').toString('base64')
    const added = await api(
      'POST',
      `https://secretmanager.googleapis.com/v1/projects/${projectId}/secrets/${secret}:addVersion`,
      { payload: { data: value } }
    )
    if (!added.ok) {
      throw new Error(`Could not seed ${secret}: ${JSON.stringify(added.json)}`)
    }
    console.log(`   ${secret}: created with a placeholder value`)
  }

  // --- 4. Web app + generated client config -------------------------------
  step(4, 'Web app and client config')
  const configFile = path.join(projectRoot, 'src', `firebase-config.${ALIAS}.ts`)
  if (fs.existsSync(configFile)) {
    console.log(`   ${path.relative(projectRoot, configFile)} exists — leaving it`)
  } else if (dry) {
    console.log(`   [dry-run] apps:create WEB, then write ${path.relative(projectRoot, configFile)}`)
  } else {
    let appId
    try {
      const list = capture(`${FIREBASE} apps:list WEB --project ${projectId} --json`)
      appId = (JSON.parse(list)?.result ?? [])[0]?.appId
    } catch {
      /* fall through to create */
    }
    if (!appId) {
      run(`${FIREBASE} apps:create WEB "${ALIAS}" --project ${projectId}`, {
        dryRun: false,
      })
      const list = capture(`${FIREBASE} apps:list WEB --project ${projectId} --json`)
      appId = (JSON.parse(list)?.result ?? [])[0]?.appId
    }
    if (!appId) throw new Error('Could not determine the web appId')
    const sdk = JSON.parse(
      capture(`${FIREBASE} apps:sdkconfig WEB ${appId} --project ${projectId} --json`)
    )
    const c = sdk?.result?.sdkConfig ?? sdk?.sdkConfig ?? {}
    fs.writeFileSync(
      configFile,
      `// GENERATED by scripts/provision-sandbox.js — do not hand-edit.\n` +
        `// Sandbox project "${ALIAS}". Gitignored, like every firebase-config.\n` +
        `const PROJECT_ID = '${projectId}'\n\n` +
        `export const PRODUCTION_BASE = \`//${FUNCTIONS_REGION}-\${PROJECT_ID}.cloudfunctions.net/\`\n\n` +
        `export const config = {\n` +
        `  authDomain: \`\${PROJECT_ID}.firebaseapp.com\`,\n` +
        `  projectId: PROJECT_ID,\n` +
        `  storageBucket: '${c.storageBucket ?? `${projectId}.appspot.com`}',\n` +
        `  apiKey: '${c.apiKey ?? ''}',\n` +
        `  messagingSenderId: '${c.messagingSenderId ?? ''}',\n` +
        `  appId: '${c.appId ?? appId}',\n` +
        `}\n`
    )
    console.log(`   wrote ${path.relative(projectRoot, configFile)}`)
  }

  // --- 5. Deploy ----------------------------------------------------------
  step(5, 'Deploy')
  // Marked BEFORE the deploy, so the deploy's own checks (preDeployRefusals,
  // shared with deploy.js) see whose host this is (0.6.0 re-review MD).
  const purpose = PLATFORM_ONLY ? 'consumer' : 'platform-sandbox'
  const hostMarker = { purpose, alias: ALIAS }
  if (!dry) {
    const marked = await api(
      'PATCH',
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${SETTINGS.database}/documents/${encodeURIComponent(HOST_IDENTITY.collection)}/${HOST_IDENTITY.doc}`,
      { fields: { purpose: { stringValue: purpose }, alias: { stringValue: ALIAS }, at: { stringValue: new Date().toISOString() } } }
    )
    if (!marked.ok) throw new Error(`could not mark ${SETTINGS.database} as this host's: ${marked.status}`)
  }
  {
    let listing = []
    try {
      // [2] may have enabled the API seconds ago (#4855).
      listing = await listFunctions(projectId, FUNCTIONS_REGION, { waitSeconds: dry ? 0 : 180 })
    } catch (e) {
      if (!dry) throw e
      console.log(`   could not list functions (${e.message.slice(0, 80)}); a real run refuses here`)
    }
    const refusals = preDeployRefusals({
      projectId,
      productionId: productionId(),
      marker: dry ? hostMarker : await readHostMarker(projectId, SETTINGS.database),
      alias: ALIAS,
      // The provisioner is making this host: it owns what it marked. The marker
      // must still name this alias, so it cannot deploy over another host.
      iOwnThisHost: true,
      database: SETTINGS.database,
      // A conversion's dry run reported the old codebase's functions above, as
      // ones to delete first; a real run lists them here and refuses (#4905).
      listing: dry && CONVERTING_FROM ? [] : listing,
      ids: takeoverIds,
      codebase: SETTINGS.codebase,
      region: FUNCTIONS_REGION,
    })
    if (refusals.length) throw new Error(refusals.join(' '))
    // The request logs this host must not keep (#4841), before anything serves.
    const { present, added } = await ensureRequestLogExclusion(projectId, UNLOGGED_FUNCTIONS, { dryRun: dry })
    for (const f of present) console.log(`   ${f}: request log already excluded`)
    for (const f of added) console.log(`   ${f}: request log ${dry ? 'would be ' : ''}excluded at the _Default sink`)
  }
  // Point the checkout at the sandbox BEFORE building. Without this the client
  // is built from whatever `src/firebase-config.ts` happens to hold — which is
  // production — and that bundle then gets deployed to the sandbox's hosting,
  // so the sandbox site would read and WRITE the live database. This is the
  // exact client/CLI mismatch `use-project.js` exists to prevent, and the
  // provisioner walked straight into it.
  run(`bun scripts/use-project.js ${ALIAS}`, { dryRun: dry })
  run('bun run build', { dryRun: dry })
  run('bun run build', { dryRun: dry, cwd: path.join(projectRoot, 'functions') })
  // `--force` accepts the Artifact Registry cleanup-policy prompt. Without it a
  // FULLY SUCCESSFUL deploy still exits non-zero ("could not set up cleanup
  // policy"), which reads as a failed deploy and stops the script one step from
  // the finish line. The policy is also worth having: it expires old container
  // images that otherwise accrue a small monthly bill forever.
  if (SETTINGS.shared) {
    // Only what the generated config names: the host's codebase, database,
    // bucket (and site, if it has one). The app's are never in it.
    const hasSite = SETTINGS.site !== 'none'
    const configPath = dry ? `firebase.${ALIAS}.json` : path.relative(projectRoot, writeHostFirebaseConfig(ALIAS, projectId, { settings: SETTINGS }))
    const only = [
      ...PLATFORM_FUNCTIONS.map((f) => `functions:${SETTINGS.codebase}:${f}`),
      'firestore',
      'storage',
      ...(hasSite ? ['hosting'] : []),
    ].join(',')
    run(`${FIREBASE} deploy -P ${ALIAS} --only ${only} --force --config ${configPath}`, { dryRun: dry })
  } else if (PLATFORM_ONLY) {
    // The site's functions are never created, so a consumer's function list
    // contains only what they are responsible for. Hosting still deploys: the
    // consent page for `/authorize` is served by the function, but a signed-in
    // browser session — needed for the claim — comes from the hosted app.
    const only = [
      ...PLATFORM_FUNCTIONS.map((f) => `functions:${f}`),
      // Not when the project's Hosting is an app's (HOST_SITE=none, #4905).
      ...(SETTINGS.site === 'none' ? [] : ['hosting']),
      'firestore',
      'storage',
    ].join(',')
    run(`${FIREBASE} deploy -P ${ALIAS} --only ${only} --force`, { dryRun: dry })
  } else {
    run(`${FIREBASE} deploy -P ${ALIAS} --force`, { dryRun: dry })
  }

  // --- 4a. Record whose host this is --------------------------------------
  //
  // The verify scripts read this and refuse a `consumer` host (#23). Written
  // before anything else could tempt somebody to probe it.
  step('4a', 'Host identity marker')
  console.log(`   purpose: ${purpose}${dry ? ' [dry-run]' : ''} (written before the deploy)`)
  if (!dry) {
    await api(
      'PATCH',
      `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${SETTINGS.database}` +
        `/documents/${encodeURIComponent(HOST_IDENTITY.collection)}/${HOST_IDENTITY.doc}`,
      {
        fields: {
          purpose: { stringValue: purpose },
          alias: { stringValue: ALIAS },
          at: { stringValue: new Date().toISOString() },
        },
      }
    )
  }

  // --- 4b. Email/password sign-in, the scripted-test affordance ------------
  //
  // `sandbox-token.js` mints tokens with email/password precisely so
  // automation needs no human at a browser — and `provision-sandbox` enabled
  // the Identity Toolkit API but never turned the provider ON, so the very
  // first scripted step failed with OPERATION_NOT_ALLOWED. A fresh consumer
  // was left with only the browser path, which is the path the sandbox exists
  // to avoid (#17).
  //
  // Google sign-in still cannot be enabled from here — that needs an OAuth
  // client only the console flows create — so the manual step below stays.
  step('4b', 'Email/password sign-in (test affordance)')
  // For loewald.com's own sandboxes (the full profile), so scripted tests can
  // sign in. A platform host's project, a conversion included, is its owner's,
  // and so are its sign-in settings: password sign-in there lets anyone make an
  // account with the public API key (#4905, the owner's call). Only an explicit
  // --test-password-signin turns it on for one.
  const passwordSignIn = !SETTINGS.shared && (!PLATFORM_ONLY || has('test-password-signin'))
  if (SETTINGS.shared) console.log("   skipped: a shared project's sign-in settings are the app's")
  else if (!passwordSignIn) console.log("   skipped: a platform host's project's sign-in settings are its owner's (--test-password-signin to enable)")
  else console.log(
    '   enabling password sign-in so scripted tests can authenticate' +
      (dry ? ' [dry-run]' : '')
  )
  if (!dry && passwordSignIn) {
    const signIn = await api(
      'PATCH',
      `https://identitytoolkit.googleapis.com/admin/v2/projects/${projectId}/config` +
        '?updateMask=signIn.email',
      { signIn: { email: { enabled: true, passwordRequired: true } } }
    )
    console.log(
      signIn.ok
        ? '   password sign-in enabled'
        : `   FAILED (${signIn.status}) ${JSON.stringify(signIn.json).slice(0, 140)}`
    )
  }

  // --- 5b. Make the public endpoints actually reachable --------------------
  //
  // A freshly created Cloud Run service does NOT necessarily get the allUsers
  // invoker binding, and when it does not the endpoint answers 401 with an
  // HTML body from GOOGLE — before our code runs at all. That reads exactly
  // like an auth bug in the platform, and it cost four separate debugging
  // detours in one week (`claim`, `install`, `token`, `authorize`). The tell
  // is the headers: our own 401 carries CORS and rate-limit headers.
  //
  // "Publicly invocable" is not "publicly authorized" — every one of these
  // enforces its own RBAC from the Firebase ID token or capability token. The
  // binding only decides whether the request reaches that code.
  //
  // Done over REST rather than through `gcloud`, for the same reason billing
  // and Firestore are: an older gcloud (or one broken by a system Python)
  // still works. Idempotent — the policy is read, merged and written back, so
  // re-running changes nothing and nothing else in the policy is clobbered.
  step('5b', 'Public invoker bindings')
  await grantPublicInvokers(projectId, dry)

  // --- 5c. Let the functions sign URLs (D22) -------------------------------
  // Without this /blob and /stored stream every file through the function.
  // The console flow for it is awful; this is one narrow binding, set here.
  step('5c', 'URL signing for /blob and /stored')
  {
    const { account, changed } = await grantSelfSigning(projectId, { dryRun: dry, region: FUNCTIONS_REGION })
    console.log(`   ${account}: ${changed ? (dry ? 'would grant Token Creator on itself' : 'granted Token Creator on itself') : 'already can sign'}`)
    const cors = await ensureSignedUrlCors(projectId, { dryRun: dry, bucket: SETTINGS.bucket })
    console.log(`   ${cors.bucket}: ${cors.changed ? (dry ? 'would allow cross-origin GET' : 'allows cross-origin GET') : 'already allows cross-origin GET'}`)
  }

  // --- 6. Seed ------------------------------------------------------------
  step(6, 'Seed from initial_state/')
  if (PLATFORM_ONLY) {
    // A consumer's host starts EMPTY. The platform needs no seeded documents:
    // roles arrive through the claim ceremony, and collections arrive through
    // an install. Seeding a blog's content here would be somebody else's data
    // in their database.
    console.log('   skipped — a platform host starts empty; claim it, then install')
  } else {
    run(`bun scripts/seed-production.js --project ${projectId} --alias ${ALIAS}`, { dryRun: dry })
  }

  // --- The manual step ----------------------------------------------------
  console.log('\n' + '='.repeat(70))
  if (dry) {
    console.log('DRY RUN — nothing was changed. Re-run with --apply.')
  } else {
    console.log(`Sandbox "${ALIAS}" (${projectId}) is provisioned.`)
  }
  console.log('='.repeat(70))
  console.log(
    '\nONE MANUAL STEP REMAINS — Google sign-in cannot be enabled from the CLI:\n' +
      `  https://console.firebase.google.com/project/${projectId}/authentication/providers\n` +
      '  Enable "Google" as a sign-in provider.\n' +
      '\nUntil then no human can sign in to the sandbox; public/anonymous paths work.\n' +
      `\nThen:  bun scripts/claim.js --alias ${ALIAS}   # arms the claim for you and opens the page: sign in, click Claim\n` +
      `       bun run use ${ALIAS}     # point this checkout at it\n` +
      (purpose === 'platform-sandbox' ? `       bun scripts/reset-sandbox.js --alias ${ALIAS}   # wipe + reseed whenever you want a clean slate\n` : '')
  )
}

/**
 * Endpoints meant to be reachable by anyone, each of which authorizes its own
 * callers. `stored` is deliberately ABSENT: it is reachable only through
 * `storage.rules`, which currently allows world reads on user-scoped paths
 * (tosijs-platform#3), so making it publicly invocable would propagate a known
 * hazard to every new host. Add it here when #3 is fixed, not before.
 *
 * Note this only ever GRANTS. It will not revoke a binding somebody added
 * deliberately — removing access is not something a provisioning script should
 * do behind your back.
 */
const PUBLIC_FUNCTIONS = [
  'doc',
  'docs',
  'hello',
  'prefetch',
  'prefetchData',
  'sitemap',
  'user',
  'esm',
  'cachedQuery',
  'gen',
  'claim',
  'install',
  'token',
  'authorize',
  'outbound',
  'signin',
  'run',
]

async function grantPublicInvokers(projectId, dry) {
  const base = `https://run.googleapis.com/v2/projects/${projectId}/locations/${FUNCTIONS_REGION}/services`
  for (const name of PLATFORM_ONLY
    ? PUBLIC_FUNCTIONS.filter((f) => PLATFORM_FUNCTIONS.includes(f))
    : PUBLIC_FUNCTIONS) {
    // Cloud Run service names are lowercase, so a camelCase export deploys as
    // `prefetchdata`, not `prefetchData`. Looking it up under the export name
    // finds nothing and reports "not deployed" — which is how this very check,
    // on its first honest dry run, found that two endpoints would have been
    // left unreachable on every freshly provisioned host.
    const service = name.toLowerCase()
    // The READS happen even on a dry run. A dry run that reports fourteen
    // pending changes when the real answer is zero is how people learn to
    // stop reading dry runs; only the write below is suppressed.
    // Existence is checked on the SERVICE, not on its policy: `getIamPolicy`
    // answers 200 with an empty policy for a service that does not exist, so
    // testing that instead would try to grant on nothing and report a failure
    // for a function that is simply not deployed. The set of exports changes
    // over time and a missing one must not look like a problem.
    const exists = await api('GET', `${base}/${service}`)
    if (!exists.ok) {
      console.log(`   ${name}: not deployed, skipped`)
      continue
    }
    const current = await api('GET', `${base}/${service}:getIamPolicy`)
    if (!current.ok) {
      console.log(`   ${name}: could not read policy (${current.status})`)
      continue
    }
    const policy = current.json ?? {}
    const bindings = policy.bindings ?? []
    const invoker = bindings.find((b) => b.role === 'roles/run.invoker')
    if (invoker?.members?.includes('allUsers')) {
      console.log(`   ${name}: already public`)
      continue
    }
    // Merge rather than replace: setIamPolicy overwrites, and blowing away an
    // unrelated binding would be a quiet way to break something else.
    const next = invoker
      ? bindings.map((b) =>
          b.role === 'roles/run.invoker'
            ? { ...b, members: [...(b.members ?? []), 'allUsers'] }
            : b
        )
      : [...bindings, { role: 'roles/run.invoker', members: ['allUsers'] }]

    if (dry) {
      console.log(`   ${name}: WOULD GRANT allUsers run.invoker`)
      continue
    }
    const set = await api('POST', `${base}/${service}:setIamPolicy`, {
      policy: { ...policy, bindings: next },
    })
    console.log(
      set.ok
        ? `   ${name}: granted`
        : `   ${name}: FAILED (${set.status}) ${JSON.stringify(set.json).slice(0, 120)}`
    )
  }
}

main().catch((e) => {
  console.error(`\nprovision-sandbox failed: ${e.message}`)
  process.exit(1)
})
