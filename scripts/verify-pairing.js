#!/usr/bin/env bun
/**
 * Pairing on a DEPLOYED sandbox (D33; D34, #5063), with Firebase's real Auth:
 * a device an owner lets in reaches their person and carries no role, and
 * nothing it can do to its own Firebase user changes that.
 *
 *   bun scripts/verify-pairing.js [--alias sandbox]
 *
 * ## Why this needs the real thing
 *
 * The danger is a step the platform never sees. Any session can add an address
 * to its own Firebase user, with the public web key, and its next token is an
 * ordinary email sign-in's. The podcast app's 1.0 does exactly that to change
 * an address, by email link; here it is an address and a password, which the
 * sandbox has on, and Firebase's token says `password` for both. Until 8ad4918 the platform judged a sign-in by its token alone,
 * so a paired device that had done it held its person's roles: on the sandbox,
 * an owner's. A test with made-up tokens can only assume what Firebase answers.
 */
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import { randomBytes } from 'crypto'
import * as lib from './sandbox-lib.js'

const { val } = lib.parseArgs(process.argv)
const alias = val('alias') ?? 'sandbox'
const { projectId } = lib.resolveSandbox(alias)
await lib.assertProbeAllowed(projectId, { alias })
const base = lib.functionsBaseOf(projectId, { alias })
const documents = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${lib.hostDatabaseOf(projectId, { alias })}/documents`
const admin = `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts`
const webKey = fs.readFileSync(path.join(lib.projectRoot, 'src', `firebase-config.${alias}.ts`), 'utf-8').match(/apiKey: '([^']+)'/)?.[1]

let step = 0
let failures = 0
const ok = (label, condition, detail = '') => {
  step++
  if (!condition) failures++
  console.log(`${condition ? '  ok' : 'FAIL'}  ${String(step).padStart(2)}. ${label}${detail === '' ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  return condition
}
const post = async (url, body, bearer) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}
const signin = (body, bearer) => post(`${base}/signin`, body, bearer)
/** Firebase's own API, as any page can call it. */
const firebase = (action, body) => post(`https://identitytoolkit.googleapis.com/v1/accounts:${action}?key=${webKey}`, body)
const claimsOf = (idToken) => JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString())
const rolesOf = async (bearer) => (await (await fetch(`${base}/user`, { headers: { Authorization: `Bearer ${bearer}` } })).json()).roles

/** An answer that says the caller has no roles; one that doesn't say is not that. */
const noRoles = (roles) => Array.isArray(roles) && roles.length === 0

console.log(`\nverify-pairing → ${projectId}\n`)

const out = execSync(`bun ${path.join(lib.projectRoot, 'scripts', 'sandbox-token.js')} --alias ${alias} --role pairing --grant owner,author --export`, { encoding: 'utf-8', cwd: lib.projectRoot })
const [owner, ownerUid, roleDoc] = ['ID_TOKEN', 'UID', 'ROLE_DOC'].map((k) => out.match(new RegExp(`SANDBOX_${k}=(\\S+)`))?.[1])
const made = [ownerUid]
// An address nobody else has, and a password nobody is told.
const credential = { email: `sandbox-paired-${randomBytes(4).toString('hex')}@example.test`, password: randomBytes(24).toString('base64url') }

try {
  ok('the owner, signed in themselves, has their roles', String((await rolesOf(owner))?.sort()) === 'author,owner')

  const pair = await signin({ action: 'pair' })
  if (!ok('a signed-out device starts a pairing', pair.status === 200, pair.status)) throw new Error('pairing is off here: set SIGNIN_PAIR_PAGE')
  const { key, redeem } = pair.json
  ok('the owner is shown what is asking, and approves it', (await signin({ action: 'inspect', key }, owner)).status === 200 && (await signin({ action: 'approve', key }, owner)).json?.approved === true)
  const redeemed = await signin({ action: 'redeem', key, redeem })
  const device = (await firebase('signInWithCustomToken', { token: redeemed.json?.customToken, returnSecureToken: true })).json?.idToken
  const { sub: deviceUid, email } = claimsOf(device)
  made.push(deviceUid)
  ok('the device has a Firebase user of its own, with no address', deviceUid !== ownerUid && email === undefined)
  const personOf = async (uid) => (await lib.api('GET', `${documents}/system%3Asign-in/${uid}`)).json?.fields?.person?.stringValue
  ok("on the owner's person", Boolean(await personOf(deviceUid)) && (await personOf(deviceUid)) === (await personOf(ownerUid)))
  ok('and no role', noRoles(await rolesOf(device)), await rolesOf(device))

  // What the podcast app's 1.0 does to change an address, and what a phished pairing would try.
  // Firebase now and then refuses this ("verify the new email before changing
  // email") with nothing changed, and allows it seconds later (2026-12-23).
  let linked = null
  for (let tries = 0; !linked?.idToken && tries < 4; tries++) {
    if (tries) await new Promise((done) => setTimeout(done, 3000))
    linked = (await firebase('signUp', { ...credential, idToken: device, returnSecureToken: true })).json
  }
  // Without a token there is nothing to check below, and "no roles" would be true of nobody.
  if (!linked?.idToken) throw new Error(`Firebase did not add the address: ${linked?.error?.message}`)
  const after = claimsOf(linked.idToken)
  ok('Firebase lets it add an address to itself, and its token now says so', after.sub === deviceUid && after.email === credential.email && after.firebase.sign_in_provider === 'password', after.firebase.sign_in_provider)
  ok('IT STILL HAS NO ROLE', noRoles(await rolesOf(linked.idToken)), await rolesOf(linked.idToken))
  const theirs = await signin({ action: 'pair' })
  ok('and cannot let another device in: refused when it looks, before anyone is asked to approve', (await signin({ action: 'inspect', key: theirs.json?.key }, linked.idToken)).status === 403)

  ok('signing out everywhere, by the owner', (await signin({ action: 'end-all' }, owner)).json?.ended === true)
  const old = await fetch(`${base}/hello`, { headers: { Authorization: `Bearer ${linked.idToken}` } })
  ok("ends the device's session too", (await old.json()).signedIn === false)
  const back = (await firebase('signInWithPassword', { ...credential, returnSecureToken: true })).json
  if (!back?.idToken) throw new Error(`could not sign in by the address: ${back?.error?.message}`)
  ok('signing in afresh by that address is the same device, and has no role', claimsOf(back.idToken).sub === deviceUid && noRoles(await rolesOf(back.idToken)), await rolesOf(back.idToken))
} catch (e) {
  ok('the run finished', false, e.message)
} finally {
  // Made seconds ago, by this run: its identities, its grant and its person.
  const person = (await lib.api('GET', `${documents}/system%3Asign-in/${ownerUid}`)).json?.fields?.person?.stringValue
  await lib.api('DELETE', `${documents}/${roleDoc}`)
  for (const uid of made.filter(Boolean)) {
    await lib.api('DELETE', `${documents}/system%3Asign-in/${uid}`)
    // This API wants the project named for quota.
    const gone = await fetch(`${admin}:delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lib.token()}`, 'x-goog-user-project': projectId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: uid }),
    })
    if (!gone.ok) console.log(`   left behind: auth user ${uid} (${gone.status})`)
  }
  if (person) await lib.api('DELETE', `${documents}/system%3Aperson/${person}`)
}
console.log(failures ? `\n${failures} of ${step} checks FAILED\n` : `\nall ${step} checks passed\n`)
process.exit(failures ? 1 : 0)
