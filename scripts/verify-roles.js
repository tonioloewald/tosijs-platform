#!/usr/bin/env bun
/**
 * Roles follow how strongly someone signed in (D34, #5037), on a DEPLOYED
 * sandbox with Firebase's real tokens: an owner by password is anyone else, an
 * owner by a stronger sign-in is the owner, and handing out a role takes one
 * from the last few minutes.
 *
 *   bun scripts/verify-roles.js [--alias sandbox]
 */
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import * as lib from './sandbox-lib.js'

const { val } = lib.parseArgs(process.argv)
const alias = val('alias') ?? 'sandbox'
const { projectId } = lib.resolveSandbox(alias)
await lib.assertProbeAllowed(projectId, { alias })
const base = lib.functionsBaseOf(projectId, { alias })
const region = lib.hostRegion(projectId, { alias })
const documents = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${lib.hostDatabaseOf(projectId, { alias })}/documents`
const apiKey = fs.readFileSync(path.join(lib.projectRoot, 'src', `firebase-config.${alias}.ts`), 'utf-8').match(/apiKey: '([^']+)'/)?.[1]

let step = 0
let failures = 0
const ok = (label, condition, detail) => {
  step++
  if (!condition) failures++
  console.log(`${condition ? '  ok' : 'FAIL'}  ${String(step).padStart(2)}. ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
}
const call = async (method, target, bearer, body) => {
  const res = await fetch(`${base}/${target}`, {
    method,
    headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    // a text answer stays text
  }
  return { status: res.status, json, text }
}
/** A test identity: its password's ID token (basic), its uid, its role document. */
const person = (role, grant) => {
  const out = execSync(
    `bun ${path.join(lib.projectRoot, 'scripts', 'sandbox-token.js')} --alias ${alias} --role ${role} ${grant ? `--grant ${grant}` : ''} --level basic --export`,
    { encoding: 'utf-8', cwd: lib.projectRoot }
  )
  const get = (k) => out.match(new RegExp(`SANDBOX_${k}=(\\S+)`))?.[1]
  return { basic: get('ID_TOKEN'), uid: get('UID'), roleDoc: grant && get('ROLE_DOC') }
}

console.log(`\nverify-roles → ${projectId}\n`)
const owner = person('rolesowner', 'owner,configurator')
const plain = person('rolesplain')
const target = `role/sandbox-verify-roles-${Date.now().toString(36)}`
const grantee = { p: target, data: { name: target.slice(5), roles: ['author'], persons: [], contacts: [] } }
const authorised = async () => Boolean((await lib.api('GET', `${documents}/system%3Asign-in/${owner.uid}`)).json?.fields?.authorised)
try {
  // A password: too weak for either role. Every answer is anyone's.
  const same = async (method, where, body) => {
    const [a, b] = [await call(method, where, owner.basic, body), await call(method, where, plain.basic, body)]
    return { equal: a.status === b.status && a.text.replaceAll(owner.uid, 'U') === b.text.replaceAll(plain.uid, 'U'), status: a.status, json: a.json }
  }
  const me = await same('GET', 'user')
  ok('an owner by password has no role, and the answer is a stranger’s', me.equal && me.json?.roles?.length === 0, me.json?.roles)
  ok('nor can they read who holds which', (await same('GET', 'docs?p=role')).equal)
  const write = await same('POST', 'doc', grantee)
  ok('nor hand one out, and nothing hints at why', write.equal && !write.json?.requires, write.status)
  ok('and it did not authorise that sign-in', !(await authorised()))

  // The same Firebase user, signed in as strongly as by Google.
  const strong = (provenAt) => lib.operatorSignIn(projectId, { region, uid: owner.uid, apiKey, ...(provenAt ? { provenAt } : {}) })
  const now = await strong()
  ok('signed in strongly, the same person is the owner', String((await call('GET', 'user', now)).json?.roles?.sort()) === 'configurator,owner')
  ok('their only way in is now authorised, and recorded', await authorised())
  ok('by password they are still nobody', (await call('GET', 'user', owner.basic)).json?.roles?.length === 0)

  const earlier = await strong(Date.now() - 3_600_000)
  ok('signed in an hour ago, they can read who holds which role', (await call('GET', 'docs?p=role', earlier)).status === 200)
  const stale = await call('POST', 'doc', earlier, grantee)
  ok('but not hand one out: they are told to sign in again', stale.status === 403 && stale.json?.requires?.fresh === true, stale.json)
  ok('and nothing was written', (await lib.api('GET', `${documents}/${target}`)).status === 404)
  ok('freshly signed in, they can', (await call('POST', 'doc', now, grantee)).status === 200)
} catch (e) {
  ok('the run finished', false, e.message)
} finally {
  // Made by this run, seconds ago.
  for (const doc of [target, owner.roleDoc]) await lib.api('DELETE', `${documents}/${doc}`)
}
console.log(failures ? `\n${failures} of ${step} checks FAILED\n` : `\nall ${step} checks passed\n`)
process.exit(failures ? 1 : 0)
