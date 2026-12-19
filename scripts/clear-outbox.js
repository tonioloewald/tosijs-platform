#!/usr/bin/env bun
/**
 * Delete everything a host's test email sender kept in `system:outbox` (#5171).
 *
 *   bun scripts/clear-outbox.js --alias <host> [--apply] [--i-own-this-host]
 *
 * Until #5171 the test sender (`EMAIL_SENDER=test`, functions/src/email.ts)
 * kept every message for good, each one an address and a sign-in code. Since
 * then each send deletes the messages past `OUTBOX_KEEP_MS`, and Firestore's
 * TTL policy deletes the rest. Neither reaches messages kept before #5171 on
 * a host that has stopped sending. Only messages written since carry
 * `expireAt`, and a host that doesn't send never sweeps. This deletes them all.
 *
 * Without `--apply` it only counts. Never production, which has no test
 * sender, and only a host you may change (the shared host rule;
 * `--i-own-this-host` for one marked as someone's).
 */
import * as lib from './sandbox-lib.js'

const { val } = lib.parseArgs(process.argv)
const alias = val('alias')
const apply = process.argv.includes('--apply')
if (!alias) {
  console.error('usage: bun scripts/clear-outbox.js --alias <host> [--apply] [--i-own-this-host]')
  process.exit(2)
}
const { projectId } = lib.resolveSandbox(alias)
await lib.assertHost(projectId, { alias })

const database = lib.hostDatabaseOf(projectId, { alias })
const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${encodeURIComponent(database)}/documents/${encodeURIComponent('system:outbox')}`
const names = []
let pageToken = ''
do {
  // Names only: the messages themselves are never read or printed.
  const res = await lib.api('GET', `${base}?pageSize=300&mask.fieldPaths=at${pageToken ? `&pageToken=${pageToken}` : ''}`)
  if (!res.ok) {
    console.error(`cannot list system:outbox in ${projectId} (${database}): ${res.status}`)
    process.exit(1)
  }
  for (const doc of res.json.documents ?? []) names.push(doc.name)
  pageToken = res.json.nextPageToken ?? ''
} while (pageToken)

if (!apply) {
  console.log(`${names.length} message(s) in ${alias}'s system:outbox. Run again with --apply to delete them.`)
  process.exit(0)
}
let failed = 0
for (const name of names) {
  const res = await lib.api('DELETE', `https://firestore.googleapis.com/v1/${name}`)
  if (!res.ok) failed++
}
console.log(`deleted ${names.length - failed} of ${names.length} message(s) from ${alias}'s system:outbox`)
process.exit(failed ? 1 : 0)
