#!/usr/bin/env bun
/**
 * Make sure the deploy target's `_Default` log sink drops the request logs of
 * the functions that promise no record (`outbound`, #4841), or refuse the deploy.
 *
 * A functions `predeploy` hook in firebase.json, so it guards every
 * `firebase deploy` of functions: `bun run deploy`, `initial-deploy`,
 * `deploy-functions`, the sandbox scripts, and a plain CLI deploy alike.
 * Until 0.7.0 only deploy.js and the provisioner made the exclusion, so a host
 * stood up the documented way logged every `?url=` it fetched (0.7.0 review M5).
 *
 * firebase-tools sets GCLOUD_PROJECT to the resolved target. The account
 * deploying needs `logging.sinks.update` (owners have it) and gcloud signed in.
 */
import * as lib from './sandbox-lib.js'

/** The hook, injectable for tests. Returns the exit code. */
export async function run({ env = process.env, ensure = lib.ensureRequestLogExclusion, say = console.log, warn = console.error } = {}) {
  const projectId = env.GCLOUD_PROJECT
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
    warn(
      `\nRefusing to deploy functions to ${projectId}: ${e instanceof Error ? e.message : String(e)}\n` +
        `  The outbound function promises no record of what it fetched, so its request log must be excluded\n` +
        `  at the project's _Default log sink first. Sign gcloud in as a project owner (gcloud auth login) and retry.\n`
    )
    return 1
  }
}

if (import.meta.main) process.exit(await run())
