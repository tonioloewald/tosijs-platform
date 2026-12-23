#!/usr/bin/env bun
/**
 * Move a host from sign-ins to persons (D34, board #5036): the upgrade to
 * 0.9.0. What changes and why it is safe is in persons-lib.js.
 *
 *   bun scripts/migrate-persons.js --alias sandbox                 # what would change
 *   bun scripts/migrate-persons.js --alias sandbox --apply
 *   bun scripts/migrate-persons.js --alias sandbox --finish        # what finishing would remove
 *   bun scripts/migrate-persons.js --alias sandbox --finish --apply
 *   bun scripts/migrate-persons.js --alias sandbox --check         # exit 1 until there is nothing left to do
 *   bun scripts/migrate-persons.js --emulator 127.0.0.1:8080 --project demo-x --apply
 *
 * ## The order, for a live host (each production step needs the owner's go-ahead)
 *
 *   1. `bun run backup`: finishing deletes, and this is the way back;
 *   2. this, `--apply`. The code now running is not disturbed;
 *   3. `bun scripts/seed-registry.js … --apply` (the role schema names persons);
 *   4. `bun run deploy`, straight after. It refuses a host this has not run on;
 *   5. this, `--apply` again: what the old code wrote in between;
 *   6. once the deployed host checks out: this, `--finish --apply`.
 *
 * Until 6, going back is deploying the previous code. After it, it is a restore.
 *
 * ## Safety
 *
 *   - DRY RUN by default; `--apply` writes, and production also needs `--production`.
 *   - Prints counts, not whose anything is. `--who` adds the person ids one note
 *     counts, for the one case where somebody has to act on them.
 *   - Refuses a host that is neither this repo's production nor a marked one
 *     (the rule deploy.js uses).
 *   - `--finish` refuses while anything is left to migrate, or before the code
 *     that reads persons is deployed (deploy.js records it).
 */
import { randomBytes } from 'crypto'
import * as lib from './sandbox-lib.js'
import { firestoreRest } from './firestore-rest.js'
import { loadHost, planPersons, writesIn } from './persons-lib.js'

const { has, val } = lib.parseArgs(process.argv)
const emulator = val('emulator')
const alias = val('alias')
const projectId = emulator ? val('project') : lib.readRc().projects?.[alias]
if (!projectId) {
  console.error('usage: bun scripts/migrate-persons.js --alias <alias> [--finish] [--apply | --check] [--production]\n       … --emulator <127.0.0.1:port> --project <demo-…>')
  process.exit(2)
}
const isProduction = !emulator && projectId === lib.productionProjectId()
if (isProduction && has('apply') && !has('production')) {
  console.error(`Refusing: "${alias}" is PRODUCTION (${projectId}). Add --production to confirm.`)
  process.exit(2)
}
if (!emulator) await lib.assertHost(projectId, { alias })

const client = firestoreRest({ projectId, emulator, token: lib.token, database: emulator ? '(default)' : lib.hostDatabaseOf(projectId, { alias }) })
const plan = async () => {
  const startedAt = new Date().toJSON()
  return planPersons(await loadHost(client), { root: client.root, startedAt, newId: () => randomBytes(15).toString('base64url') })
}

const FINISH = has('finish')
const mode = has('check') ? 'CHECK' : has('apply') ? 'APPLY' : 'DRY RUN'
console.log(`\nmigrate-persons → ${projectId}${emulator ? '  (EMULATOR)' : isProduction ? '  (PRODUCTION)' : ''}  ${FINISH ? 'FINISH, ' : ''}${mode}\n`)

const first = await plan()
const { counts: n } = first
const say = (count, what) => count && console.log(`   ${String(count).padStart(5)}  ${what}`)
console.log(`   ${first.persons} person(s) here already`)
say(n.newPersons, 'new person(s), one for each account that holds something')
say(n.roles, 'role document(s) come to name persons')
say(n.invitations, 'role document(s) name nobody but an address: each becomes an invitation')
say(n.copies, "document(s) kept at a uid are copied to their person's id")
say(n.recopies, 'copied document(s) changed since, and are copied again')
say(n.inPlace, 'row(s) name the person in place')
say(n.claims, 'purchase claim(s)')
say(n.tokens, 'account token(s)')
say(n.deleted, 'account(s) deleted since the first run: not carried over')
for (const note of first.notes) console.log(`\n   note: ${note}`)
if (has('who')) for (const id of first.endedSince) console.log(`         ${id}`)
for (const problem of first.problems) console.log(`\n   PROBLEM: ${problem}`)
const [left, toFinish] = [writesIn(first.migrate), writesIn(first.finish)]

if (has('check')) {
  const ok = !left && !toFinish && !first.problems.length
  console.log(ok ? '\nCHECK OK: this host is on persons, and nothing is left of the old records' : `\nNOT DONE: ${left} write(s) to migrate, ${toFinish} to finish`)
  process.exit(ok ? 0 : 1)
}
if (first.problems.length) {
  console.error('\nSettle the problem(s) above first: nothing was written.')
  process.exit(1)
}

/** Firestore's errors name the document; its collection is enough here. */
const unnamed = (message) => message.replace(/(documents\/[^/\s"]+)\/[^\s"]+/g, '$1/…')

/** Commit in order; a failure stops there, and running again picks up from it. */
async function apply(commits) {
  let written = 0
  for (const writes of commits) {
    try {
      await client.commit(writes)
    } catch (e) {
      console.error(`\nSTOPPED after ${written} write(s); this commit wrote nothing. Running it again is safe.\n${unnamed(e.message)}`)
      process.exit(1)
    }
    written += writes.length
  }
  return written
}

if (FINISH) {
  if (left) {
    console.error(`\nRefusing to finish: ${left} write(s) are still to migrate. Run --apply first.`)
    process.exit(1)
  }
  if (!first.deployed) {
    console.error('\nRefusing to finish: no deploy of the code that reads persons is recorded here, and the code before it reads what this removes. Deploy with scripts/deploy.js first.')
    process.exit(1)
  }
  if (!has('apply')) {
    console.log(`\nDRY RUN: ${toFinish} old record(s) would be removed or trimmed, for good. Back up, then add --apply.`)
    process.exit(0)
  }
  console.log(`\nfinished: ${await apply(first.finish)} old record(s) removed or trimmed`)
  process.exit(0)
}

if (!has('apply')) {
  console.log(`\nDRY RUN: ${left} write(s). ${left ? 'Add --apply.' : toFinish ? `Nothing to migrate; ${toFinish} old record(s) wait for --finish.` : 'Nothing to do.'}`)
  process.exit(0)
}
console.log(`\nwrote ${await apply(first.migrate)} document(s)`)
const again = await plan()
if (writesIn(again.migrate)) console.log(`   ${writesIn(again.migrate)} more changed meanwhile: run it again`)
