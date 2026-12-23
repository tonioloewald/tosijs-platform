#!/usr/bin/env bun
/**
 * Managing one's own sign-ins on a DEPLOYED sandbox (D34, #5035), with
 * Firebase's real Auth: add an address, list, authorise, remove.
 *
 *   bun scripts/verify-sign-ins.js [--alias sandbox]
 *
 * ## Why this needs the real thing
 *
 * What an account signs in with is Firebase's to say (`describe`), and removing
 * one deletes a Firebase user. The tests stand in for both. The codes come from
 * the sandbox's outbox: it has the test email sender, which sends nothing.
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
const run = (script, args) => execSync(`bun ${path.join(lib.projectRoot, 'scripts', script)} --alias ${alias} ${args}`, { encoding: 'utf-8', cwd: lib.projectRoot })
const uidOf = (idToken) => JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString()).sub
const rolesOf = async (bearer) => (await (await fetch(`${base}/user`, { headers: { Authorization: `Bearer ${bearer}` } })).json()).roles
const personOf = async (uid) => (await lib.api('GET', `${documents}/system%3Asign-in/${uid}`)).json?.fields?.person?.stringValue

/** Ask for a code and give it back: signing in, or (`session`) adding the address to that session. */
const prove = async (email, session) => {
  const link = session ? { link: true } : {}
  const sent = await signin({ action: 'send', email, ...link }, session)
  if (sent.status !== 200) return sent
  const mail = run('read-outbox.js', `--to ${email}`)
  const answer = await signin({ action: 'verify', email, code: mail.match(/is (\d{6})/)?.[1], ...link }, session)
  return { ...answer, mail }
}
const made = new Set()
const signInBy = async (email) => {
  const { status, json } = await prove(email)
  if (!json?.customToken) throw new Error(`no sign-in by an emailed code: ${status} ${JSON.stringify(json)}`)
  const idToken = (await post(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${webKey}`, { token: json.customToken, returnSecureToken: true })).json?.idToken
  made.add(uidOf(idToken))
  return idToken
}

console.log(`\nverify-sign-ins → ${projectId}\n`)
const tag = randomBytes(4).toString('hex')
const address = (name) => `sandbox-${name}-${tag}@example.test`
const out = run('sandbox-token.js', '--role signins --grant owner,author --export')
const [owner, ownerUid, roleDoc] = ['ID_TOKEN', 'UID', 'ROLE_DOC'].map((k) => out.match(new RegExp(`SANDBOX_${k}=(\\S+)`))?.[1])
made.add(ownerUid)

try {
  ok('the owner has their roles', String((await rolesOf(owner))?.sort()) === 'author,owner')
  const linked = await prove(address('spare'), owner)
  ok('an address proven while signed in is added', linked.json?.linked === true, linked.status)
  ok('its email had a code and no link', linked.mail?.includes('add this address') && !linked.mail.includes('https://'))

  const spare = await signInBy(address('spare'))
  const spareUid = uidOf(spare)
  ok('signing in by it is the same person', Boolean(await personOf(spareUid)) && (await personOf(spareUid)) === (await personOf(ownerUid)))
  ok('with the writing role and not the strong one', String(await rolesOf(spare)) === 'author', await rolesOf(spare))

  const list = (await signin({ action: 'sign-ins' }, owner)).json?.signIns ?? []
  const entry = list.find((s) => s.id === spareUid)
  ok('the owner sees both, the address masked', list.length === 2 && entry?.how === 'email' && entry?.address === 's…@example.test', entry)
  ok('and which is authorised', list.find((s) => s.current)?.authorised === true && entry?.authorised === false)
  const seen = (await signin({ action: 'sign-ins' }, spare)).json?.signIns ?? []
  ok('the added one is not shown that', seen.length === 2 && seen.every((s) => !('authorised' in s)))

  ok('the added one cannot remove the other', (await signin({ action: 'unlink', signIn: ownerUid }, spare)).status === 403)
  ok('nor authorise itself', (await signin({ action: 'authorise', signIn: spareUid }, spare)).status === 403)
  ok('nor remove itself while in use', (await signin({ action: 'unlink', email: address('spare') }, spare)).status === 409)
  ok('the last authorised one cannot be withdrawn', (await signin({ action: 'withdraw', signIn: ownerUid }, owner)).status === 409)
  ok('the owner authorises it, and withdraws that', (await signin({ action: 'authorise', signIn: spareUid }, owner)).json?.authorised === true && (await signin({ action: 'withdraw', signIn: spareUid }, owner)).json?.withdrawn === true)

  // Somebody else, whose person holds something once they have added an address of their own.
  const other = await signInBy(address('other'))
  ok('someone else adds an address of their own', (await prove(address('theirs'), other)).json?.linked === true)
  const taken = await prove(address('theirs'), owner)
  ok('which the owner cannot then have', taken.status === 409 && taken.json?.error === 'address-taken', taken.json?.error)
  ok('and it is still theirs', String((await signin({ action: 'sign-ins' }, other)).json?.signIns?.length) === '2')
  made.add((await signin({ action: 'sign-ins' }, other)).json?.signIns?.find((s) => !s.current)?.id)

  ok('the owner removes the added address', (await signin({ action: 'unlink', email: address('spare') }, owner)).json?.unlinked === true)
  ok('its session is over', (await (await fetch(`${base}/hello`, { headers: { Authorization: `Bearer ${spare}` } })).json()).signedIn === false)
  const again = await signInBy(address('spare'))
  ok('and the address now signs in as somebody new, with nothing', uidOf(again) !== spareUid && !(await personOf(uidOf(again))) && String(await rolesOf(again)) === '')
  ok('the owner is as they were', String((await rolesOf(owner))?.sort()) === 'author,owner')
} catch (e) {
  ok('the run finished', false, e.message)
} finally {
  // Made by this run, moments ago: its identities, their people and its grant.
  await lib.api('DELETE', `${documents}/${roleDoc}`)
  const people = new Set()
  for (const uid of made) if (uid) people.add(await personOf(uid))
  for (const uid of made) {
    if (!uid) continue
    await lib.api('DELETE', `${documents}/system%3Asign-in/${uid}`)
    // This API wants the project named for quota.
    const gone = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${lib.token()}`, 'x-goog-user-project': projectId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId: uid }),
    })
    if (!gone.ok && gone.status !== 400) console.log(`   left behind: auth user ${uid} (${gone.status})`)
  }
  for (const person of people) if (person) await lib.api('DELETE', `${documents}/system%3Aperson/${person}`)
}
console.log(failures ? `\n${failures} of ${step} checks FAILED\n` : `\nall ${step} checks passed\n`)
process.exit(failures ? 1 : 0)
