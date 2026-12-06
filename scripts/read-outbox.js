#!/usr/bin/env bun
/**
 * The latest message a host's test email sender kept for an address (#4840).
 *
 *   bun scripts/read-outbox.js --alias <host> --to <email> [--i-own-this-host]
 *
 * A host with `EMAIL_SENDER=test` (functions/src/email.ts) sends nothing: it
 * keeps each message in `system:outbox` in its own database. This prints the
 * newest one to the address, so a sign-in code can be typed in. Never for
 * production, and only for a host you may probe (the shared host rule;
 * `--i-own-this-host` for one marked as someone's).
 */
import * as lib from './sandbox-lib.js'

const { val } = lib.parseArgs(process.argv)
const alias = val('alias')
const to = val('to')?.trim().toLowerCase()
if (!alias || !to) {
  console.error('usage: bun scripts/read-outbox.js --alias <host> --to <email> [--i-own-this-host]')
  process.exit(2)
}
const { projectId } = lib.resolveSandbox(alias)
await lib.assertHost(projectId, { alias })

const database = lib.hostDatabaseOf(projectId, { alias })
const base = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${encodeURIComponent(database)}/documents/${encodeURIComponent('system:outbox')}`
const messages = []
let pageToken = ''
do {
  const res = await lib.api('GET', `${base}?pageSize=300${pageToken ? `&pageToken=${pageToken}` : ''}`)
  if (!res.ok) {
    console.error(`cannot read system:outbox in ${projectId} (${database}): ${res.status}`)
    process.exit(1)
  }
  for (const doc of res.json.documents ?? []) {
    const field = (name) => doc.fields?.[name]?.stringValue ?? ''
    if (field('to') === to) messages.push({ at: field('at'), subject: field('subject'), text: field('text') })
  }
  pageToken = res.json.nextPageToken ?? ''
} while (pageToken)

const latest = messages.sort((a, b) => a.at.localeCompare(b.at)).at(-1)
if (!latest) {
  console.error(`no message to ${to} in ${projectId}'s outbox (is EMAIL_SENDER=test set for ${alias}?)`)
  process.exit(1)
}
console.log(`${latest.at}  ${latest.subject}\n\n${latest.text}`)
