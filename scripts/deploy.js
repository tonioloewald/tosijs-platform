#!/usr/bin/env bun
/**
 * Deploy EVERYTHING a host needs, in the right order, then check it worked.
 *
 *   bun run deploy                    # this repo's own host (alias `default`)
 *   bun scripts/deploy.js --alias sandbox
 *   bun scripts/deploy.js --alias sandbox --dry-run
 *
 * ## Why one command
 *
 * `firebase deploy --only …` deploys what you name and silently leaves the
 * rest. 0.3.0 changed functions, `storage.rules` AND the hosting headers
 * together; deploying functions alone would have shipped `/blob` with the old
 * rules, which exposed private storage areas. So the default is the whole set:
 *
 *   1. point the checkout at the target (client config + CLI) and build both;
 *   2. Firestore rules and INDEXES first — sign-in needs its indexes before the
 *      functions that query them — and wait until they are BUILT (BETA.md);
 *   3. functions, storage rules and hosting together;
 *   4. put the checkout back on the project it was on;
 *   5. check, from outside: every endpoint runs OUR code (a CORS preflight
 *      answered by us, not Google's 401/403), the bucket root cannot be listed,
 *      and the site serves.
 *
 * `firebase deploy --only …` stays available for experts; this is the path
 * that cannot forget a piece.
 *
 * ## Whose host
 *
 * Refuses a host marked `consumer` (somebody else's — e.g. virta's) and an
 * unmarked host other than this repo's production, unless `--i-own-this-host`.
 */
import fs from 'fs'
import path from 'path'
import * as lib from './sandbox-lib.js'
import { moduleGraph, fetchModule } from './module-graph.js'
import { firestoreRest, string } from './firestore-rest.js'
import { DEPLOYED, deployRefusal, loadHost, planPersons } from './persons-lib.js'

const { has, val } = lib.parseArgs(process.argv)
const alias = val('alias') ?? 'default'
const dryRun = has('dry-run')

const rc = lib.readRc()
const projectId = rc.projects?.[alias]
if (!projectId) {
  console.error(`No project for alias "${alias}" in .firebaserc`)
  process.exit(2)
}

// ── what does this host own in its project? ──────────────────────────────────
// A host sharing an app's project deploys with a generated config naming only
// its own codebase, database, bucket and site (#4845), so nothing here can
// replace the app's rules or, with --force, delete its functions or indexes.
let settings
try {
  settings = lib.hostSettingsOf(projectId, { alias })
} catch (e) {
  console.error(`\nRefusing to deploy to ${projectId}: ${e.message}\n`)
  process.exit(1)
}
// A shared host deploys the platform's functions only: the site's would be
// seven more names to collide with the app's, and `gen` would bind the app's
// project-wide secrets (0.6.0 review).
// A host whose Hosting is an app's (HOST_SITE=none, its own project otherwise:
// D31, #4905) has no site of ours either, so none of the site's functions.
const platformOnly = has('platform') || settings.shared || settings.site === 'none'

// ── may this deploy go ahead? ───────────────────────────────────────────────
// One call, shared with the provisioner (0.6.0 re-review MD): the host rule on
// the database this deploy writes, read even under --i-own-this-host (M1), and
// no same-named function of another codebase in the region, which the CLI
// would silently take over (B1). Dry run or not.
{
  const productionId = lib.productionProjectId()
  const marker = projectId === productionId ? null : await lib.readHostMarker(projectId, settings.database)
  const refusals = lib.preDeployRefusals({
    projectId,
    productionId,
    marker,
    alias,
    iOwnThisHost: has('i-own-this-host'),
    database: settings.database,
    listing: await lib.listFunctions(projectId, settings.region),
    ids: platformOnly ? lib.PLATFORM_FUNCTIONS : [...lib.PLATFORM_FUNCTIONS, ...lib.SITE_FUNCTIONS],
    codebase: settings.codebase,
    region: settings.region,
  })
  if (refusals.length) {
    console.error(`\nRefusing to deploy to ${projectId} (${alias}).\n  ${refusals.join('\n  ')}\n`)
    process.exit(1)
  }
}

// ── the request logs this host must not keep (#4841) ────────────────────────
// `outbound` promises no record of what it read or for whom, and Cloud Run logs
// every request's URL. So the project's _Default sink drops its request log.
// The functions predeploy hook makes it (scripts/ensure-log-exclusion.js), on
// every deploy path; here it is only READ, so an unreadable sink refuses early
// and a deploy refused below has changed nothing (0.7.0 review M5).
{
  try {
    const { present, added } = await lib.ensureRequestLogExclusion(projectId, lib.UNLOGGED_FUNCTIONS, { dryRun: true })
    for (const f of present) console.log(`   ok  ${f}: request log excluded at the _Default sink`)
    for (const f of added) console.log(`   ${f}'s request log will be excluded at the _Default sink by the predeploy hook`)
  } catch (e) {
    console.error(`\nRefusing to deploy to ${projectId}: ${e.message}\n`)
    process.exit(1)
  }
}

// ── are the blog's documents where this code reads them? ─────────────────────
// Since D28 posts and pages are `blog:post` and `blog:page`. Code that reads
// them, deployed to a host whose posts are still in the bare `post`, serves an
// empty blog, so a host with posts in `post` and none in `blog:post` is refused
// until scripts/migrate-blog-collections.js has moved them. Public reads only.
{
  const fnBase = `${lib.functionsBaseOf(projectId, { alias })}`
  const [moved, legacy] = await Promise.all([lib.publicCount(fnBase, 'blog:post'), lib.publicCount(fnBase, 'post')])
  if ((moved === null || legacy === null) && !has('allow-unmigrated-blog')) {
    // An unreadable answer is not "no posts": the guard would pass exactly
    // when it cannot see (0.4.0 review C4).
    console.error(
      `\nRefusing to deploy to ${projectId}: cannot tell where its posts are ` +
        `(blog:post ${moved === null ? 'unreadable' : moved}, post ${legacy === null ? 'unreadable' : legacy}).\n` +
        '  Check the host answers /docs, or deploy anyway: --allow-unmigrated-blog\n'
    )
    process.exit(1)
  }
  if (!moved && legacy && !has('allow-unmigrated-blog')) {
    console.error(
      `\nRefusing to deploy to ${projectId}: its posts are still in \`post\`, and this code reads \`blog:post\` (D28).\n` +
        '  Install the blog manifest 1.1.0 and run scripts/migrate-blog-collections.js first.\n' +
        '  To deploy anyway: --allow-unmigrated-blog\n'
    )
    process.exit(1)
  }
}

// ── do this host's records name persons? ─────────────────────────────────────
// Since 0.9.0 roles and rows belong to persons (D34). This code, deployed to a
// host whose records still name sign-ins, gives nobody their roles or their
// data, so it waits for scripts/migrate-persons.js. Reads only.
const store = firestoreRest({ projectId, database: settings.database, token: lib.token })
{
  let refusal
  try {
    refusal = deployRefusal(planPersons(await loadHost(store), { root: store.root, startedAt: new Date().toJSON(), newId: () => 'planned' }))
  } catch (e) {
    refusal = `cannot read its records (${e.message})`
  }
  if (refusal && !has('allow-unmigrated-persons')) {
    console.error(
      `\nRefusing to deploy to ${projectId}: ${refusal}.\n` +
        `  Run scripts/migrate-persons.js --alias ${alias} first (its header has the order).\n` +
        '  To deploy anyway: --allow-unmigrated-persons\n'
    )
    process.exit(1)
  }
}

// ── which checkout config are we on now (to restore it after)? ───────────────
const configNow = fs.readFileSync(path.join(lib.projectRoot, 'src/firebase-config.ts'), 'utf-8')
const previousProject = configNow.match(/PROJECT_ID = '([^']+)'/)?.[1]
const previousAlias = Object.entries(rc.projects ?? {}).find(([, p]) => p === previousProject)?.[0]

const step = (title) => console.log(`\n▸ ${title}`)
const run = (cmd, opts = {}) => lib.run(cmd, { dryRun, ...opts })

const hasSite = settings.site !== 'none'
const siteUrl = `https://${settings.site ?? projectId}.web.app`

step(
  `Target: ${alias} → ${projectId}${platformOnly ? ' (platform functions only)' : ''}` +
    (settings.shared
      ? `\n  shared project: database ${settings.database}, bucket ${settings.bucket}, codebase ${settings.codebase}, ` +
        (hasSite ? `site ${settings.site}` : 'no Hosting')
      : '')
)
run(`bun scripts/use-project.js ${alias}`)
let failed = false
try {
  // A dry run writes nothing: not the generated config, not .firebaserc's targets.
  const hostConfig = !settings.shared ? null : dryRun ? `firebase.${alias}.json` : path.relative(lib.projectRoot, lib.writeHostFirebaseConfig(alias, projectId, { settings }))
  const config = hostConfig ? ` --config ${hostConfig}` : ''
  if (hostConfig) console.log(`   deploying with ${hostConfig} (generated: this host's resources only)${dryRun ? ' [dry run: not written]' : ''}`)

  step('Build client and functions')
  if (hasSite) run('bun run build')
  run('npm run build', { cwd: path.join(lib.projectRoot, 'functions') })

  step('Firestore rules and indexes (first: sign-in needs the contacts index)')
  run(`${lib.FIREBASE} deploy -P ${alias} --only firestore --force${config}`)

  if (!dryRun) {
    // Requested is not built, and functions that query an index still building
    // answer 500 to every signed-in request (sandbox-lib.js waitForIndexes).
    const { waitedMs } = await lib.waitForIndexes(projectId, settings.database)
    console.log(`   ok  every index is ready${waitedMs ? ` (waited ${Math.round(waitedMs / 1000)}s)` : ''}`)
  }

  step(hasSite ? 'Functions, storage rules, hosting' : 'Functions and storage rules (no Hosting)')
  // A codebase other than `default` must be named in a filter, or the CLI reads
  // `functions:<name>` as a codebase.
  const functions = platformOnly
    ? lib.PLATFORM_FUNCTIONS.map((f) => (settings.shared ? `functions:${settings.codebase}:${f}` : `functions:${f}`)).join(',')
    : 'functions'
  run(`${lib.FIREBASE} deploy -P ${alias} --only ${functions},storage${hasSite ? ',hosting' : ''} --force${config}`)
} catch (e) {
  failed = true
  console.error(`\nDeploy failed: ${e.message}`)
} finally {
  if (previousAlias && previousAlias !== alias) {
    step(`Putting the checkout back on ${previousAlias}`)
    run(`bun scripts/use-project.js ${previousAlias}`)
    run('bun run build') // so dist/ matches the checkout again
  }
}
if (failed) process.exit(1)
if (dryRun) {
  console.log('\n(dry run — nothing deployed, nothing checked)')
  process.exit(0)
}

// ── check it from outside ────────────────────────────────────────────────────
step('Checking the deployed host')
const base = `${lib.functionsBaseOf(projectId, { alias })}`
const names = platformOnly ? lib.PLATFORM_FUNCTIONS : [...lib.PLATFORM_FUNCTIONS, ...lib.SITE_FUNCTIONS]
const problems = []
for (const name of names) {
  const r = await fetch(`${base}/${name}`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://deploy-check.test', 'Access-Control-Request-Method': 'GET' },
  }).catch((e) => ({ status: 0, headers: new Headers(), error: e }))
  const ours = lib.answeredByUs(name, r.headers)
  console.log(`   ${ours ? 'ok ' : 'BAD'} ${name.padEnd(13)} ${r.status}${ours ? '' : ' — not answered by our code (invoker? not deployed?)'}`)
  if (!ours) problems.push(`${name}: ${r.status}`)
}

// An answer is not proof the new code is serving: when a new revision fails
// to start (a missing dependency, say), traffic stays on the old one, which
// still answers. A redeploy of the same source then skips the function as
// unchanged, and only this shows it.
let stuck = 0
for (const name of names) {
  const r = await lib
    .api('GET', `https://run.googleapis.com/v2/projects/${projectId}/locations/${lib.hostRegion(projectId, { alias })}/services/${name.toLowerCase()}`)
    .catch((e) => ({ ok: false, status: 0, json: { error: String(e) } }))
  const { latestReadyRevision: ready, latestCreatedRevision: created } = r.json ?? {}
  if (!r.ok || !ready || ready !== created) {
    stuck++
    const why = r.ok ? `serving ${ready?.split('/').pop()}, newest ${created?.split('/').pop()} never became ready` : `status ${r.status}`
    console.log(`   BAD ${name.padEnd(13)} ${why}`)
    problems.push(`${name}: ${why}`)
  }
}
if (!stuck) console.log(`   ok  all ${names.length} functions serve their newest revision`)

const configFile = path.join(lib.projectRoot, `src/firebase-config.${alias}.ts`)
const bucket = settings.bucket ?? (fs.existsSync(configFile)
  ? fs.readFileSync(configFile, 'utf-8').match(/storageBucket:\s*['`]([^'`]+)['`]/)?.[1]?.replace('${PROJECT_ID}', projectId)
  : null)
if (bucket) {
  const r = await fetch(`https://firebasestorage.googleapis.com/v0/b/${bucket}/o?prefix=`)
  const ok = r.status === 403
  console.log(`   ${ok ? 'ok ' : 'BAD'} bucket root listing ${r.status}${ok ? ' (denied)' : ' — storage.rules not deployed?'}`)
  if (!ok) problems.push(`bucket root listing: ${r.status}`)
}

// A host with no Hosting (a shared project's, #4845) has no site to check.
if (!hasSite) {
  console.log('   --  no site: this host has no Hosting')
} else {
  const site = await fetch(`${siteUrl}/`).catch(() => ({ status: 0 }))
  console.log(`   ${site.status === 200 ? 'ok ' : 'BAD'} site ${site.status}`)
  if (site.status !== 200) problems.push(`site: ${site.status}`)

  // The chunks load on demand (the editor, the Markdown viewer), so a missing
  // one breaks only whoever opens it, and Safari keeps the failure until reload.
  if (site.status === 200) {
    const graph = await moduleGraph(`${siteUrl}/index.js`, fetchModule)
    console.log(`   ${graph.problems.length ? 'BAD' : 'ok '} client modules: ${graph.modules.length} reachable${graph.problems.length ? `, ${graph.problems.length} broken` : ''}`)
    for (const problem of graph.problems) problems.push(`client module ${problem}`)
  }

  // Render on store serves a post as readable HTML, not only as JSON for the
  // client (#4063). Silent if it breaks: people see the app, fetchers see nothing.
  const envFile = path.join(lib.projectRoot, `functions/.env.${projectId}`)
  const renderOnStore = fs.existsSync(envFile) && /^RENDER_ON_STORE=true\s*$/m.test(fs.readFileSync(envFile, 'utf-8'))
  if (renderOnStore) {
    const [newest] = await fetch(`${base}/docs?p=blog:post&f=path,title&o=date(desc)&c=1`)
      .then((r) => r.json())
      .catch(() => [])
    const html = newest?.path ? await fetch(`${siteUrl}/blog/${newest.path}`).then((r) => r.text(), () => '') : ''
    const text = (html.split('<body>')[1] ?? '').replace(/<(script|style)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, ' ')
    const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }
    const visible = text.replace(/&(amp|lt|gt|quot|#39);/g, (e) => entities[e]).replace(/\s+/g, ' ').trim()
    const chars = visible.length
    // A real post can be short; its title and a paragraph's worth of text are the floor.
    const ok = chars >= 100 && Boolean(newest?.title) && visible.includes(String(newest.title).replace(/\s+/g, ' ').trim())
    console.log(`   ${ok ? 'ok ' : 'BAD'} post readable without JS: ${chars} characters${ok ? '' : ` (/blog/${newest?.path ?? '?'})`}`)
    if (!ok) problems.push(`post without JS: ${chars} characters`)
  }
}

if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n  ${problems.join('\n  ')}\n`)
  process.exit(1)
}
// What the deployed code reads, so migrate-persons.js knows when the records
// only the code before it read may go. Only a deploy that checked out says so.
await store.commit([{ update: { name: `${store.root}/${DEPLOYED.collection}/${DEPLOYED.doc}`, fields: { data: string(DEPLOYED.data), at: string(new Date().toJSON()) } } }])
console.log('\nDeployed and checked.\n')
