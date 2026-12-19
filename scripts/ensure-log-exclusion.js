#!/usr/bin/env bun
/**
 * Make sure the deploy target's `_Default` log sink drops the request logs of
 * the functions that promise no record (`outbound`, #4841; `preview`, D32), or refuse the deploy.
 *
 * A functions `predeploy` hook in firebase.json, so it guards every
 * `firebase deploy` of functions: `bun run deploy`, `initial-deploy`,
 * `deploy-functions`, the sandbox scripts, and a plain CLI deploy alike.
 * Until 0.7.0 only deploy.js and the provisioner made the exclusion, so a host
 * stood up the documented way logged every `?url=` it fetched (0.7.0 review M5).
 *
 * firebase-tools sets GCLOUD_PROJECT to what `-P` named: the project id, or
 * an alias, which .firebaserc turns into the id (#5116). The account
 * deploying needs `logging.sinks.update` (owners have it) and gcloud signed in.
 * firebase-tools runs predeploy hooks on `--dry-run` too, with no way to tell,
 * so a dry run also makes the exclusion (it is idempotent).
 */
import * as lib from './sandbox-lib.js'

/** The hook, injectable for tests. Returns the exit code. */
export async function run({ env = process.env, rc = lib.readRc(), ensure = lib.ensureRequestLogExclusion, say = console.log, warn = console.error } = {}) {
  const projectId = lib.deployTargetId(env.GCLOUD_PROJECT, rc)
  if (!projectId) {
    warn('ensure-log-exclusion: GCLOUD_PROJECT is not set; run this as a firebase predeploy hook')
    return 1
  }
  try {
    const { present, added } = await ensure(projectId, lib.UNLOGGED_FUNCTIONS)
    for (const f of present) say(`   ok  ${f}: request log excluded at the _Default sink`)
    for (const f of added) say(`   excluded ${f}'s request log at the _Default sink`)
    return 0
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    // gcloud missing or signed out reads differently from a refusal (0.7.0 re-review m2).
    const noGcloud = /gcloud|ENOENT|not found|print-access-token/i.test(message)
    warn(
      `\nRefusing to deploy functions to ${projectId}: ${message}\n` +
        `  The outbound and preview functions promise no record of what they fetched or previewed, so their request logs must be excluded\n` +
        `  at the project's _Default log sink first. ` +
        (noGcloud
          ? 'This needs the gcloud CLI, installed and signed in (gcloud auth login) as a project owner.\n'
          : 'The signed-in account needs logging.sinks.update on the project (owners have it).\n')
    )
    return 1
  }
}

if (import.meta.main) process.exit(await run())
