#!/usr/bin/env bun
/**
 * An app built before 0.9.0 against a DEPLOYED sandbox (D34, #5033, #5036): it
 * asks for `<collection>/<the uid in its ID token>` and names no owner, as the
 * podcast app's 1.0 does, on phones that can't be changed. The host keeps the
 * document at the person's id, and must go on answering that path.
 *
 *   bun scripts/verify-own-document.js [--alias sandbox] [--collection longtime:library]
 *
 * For each kind of account the app has: one from before the migration (its
 * records written as 0.8 left them, then moved by migrate-persons.js), a new
 * one signed in by an emailed code, a session that began before 0.9.0, and a
 * paired device. The collection's manifest must be installed there; its rows
 * hold `owner`, `library` and `saved`.
 *
 * And someone who holds a role on the host: deleting their account in the app
 * takes the library and nothing else (#5034).
 *
 * It runs migrate-persons.js on the sandbox, which moves anything else waiting
 * there as well.
 */
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import * as lib from './sandbox-lib.js'
import { string } from './firestore-rest.js'

const { val } = lib.parseArgs(process.argv)
const alias = val('alias') ?? 'sandbox'
const collection = val('collection') ?? 'longtime:library'
const { projectId } = lib.resolveSandbox(alias)
await lib.assertProbeAllowed(projectId, { alias })
const base = lib.functionsBaseOf(projectId, { alias })
const region = lib.hostRegion(projectId, { alias })
const documents = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${lib.hostDatabaseOf(projectId, { alias })}/documents`
const apiKey = fs.readFileSync(path.join(lib.projectRoot, 'src', `firebase-config.${alias}.ts`), 'utf-8').match(/apiKey: '([^']+)'/)?.[1]
const bun = (script, args) => execSync(`bun ${path.join(lib.projectRoot, 'scripts', script)} --alias ${alias} ${args}`, { encoding: 'utf-8', cwd: lib.projectRoot, stdio: ['ignore', 'pipe', 'pipe'] })

let step = 0
let failures = 0
const ok = (label, condition, detail) => {
  step++
  if (!condition) failures++
  console.log(`${condition ? '  ok' : 'FAIL'}  ${String(step).padStart(2)}. ${label}${condition || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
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
const exchange = async (customToken) =>
  (await post(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`, { token: customToken, returnSecureToken: true })).json?.idToken
/** The app's own reading of its uid, from its ID token. */
const uidOf = (idToken) => {
  const { user_id: uid, sub } = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString())
  return uid ?? sub
}

/** The app's requests, exactly: its uid as the id, and no owner. */
const phone = (idToken) => {
  const p = `${collection}/${uidOf(idToken)}`
  const send = async (method, library) =>
    (
      await fetch(`${base}/doc`, {
        method,
        headers: { Authorization: `Bearer ${idToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ p, data: { library, saved: new Date().toISOString() } }),
      })
    ).status
  return {
    idToken,
    uid: uidOf(idToken),
    read: async (at = p) => {
      const res = await fetch(`${base}/doc?p=${encodeURIComponent(at)}`, { headers: { Authorization: `Bearer ${idToken}` } })
      return res.ok ? (await res.json()).library : res.status
    },
    create: (library) => send('POST', library),
    update: (library) => send('PUT', library),
  }
}
const stored = async (p) => (await lib.api('GET', `${documents}/${p.split('/').map(encodeURIComponent).join('/')}`)).json?.fields
const personOf = async (uid) => (await stored(`system:sign-in/${uid}`))?.person?.stringValue
const account = () => {
  const out = bun('sandbox-token.js', '--role listener --level basic --export')
  return out.match(/SANDBOX_ID_TOKEN=(\S+)/)[1]
}

console.log(`\nverify-own-document → ${projectId}  (${collection})\n`)
try {
  // --- a new account, signed in as the app does --------------------------------
  const email = `sandbox-listener-${Date.now().toString(36)}@example.test`
  const sent = await signin({ action: 'send', email })
  if (sent.status !== 200) throw new Error(`the sandbox sends no codes (${sent.status}): it needs EMAIL_SENDER=test`)
  const code = bun('read-outbox.js', `--to ${email}`).match(/\b(\d{6})\b/)?.[1]
  const fresh = phone(await exchange((await signin({ action: 'verify', email, code })).json?.customToken))
  ok('a new account, by an emailed code, has nothing kept yet', (await fresh.read()) === 404)
  ok('it creates its library at its own uid', (await fresh.create('new 1')) === 200)
  ok('and reads it back', (await fresh.read()) === 'new 1')
  ok('and updates it', (await fresh.update('new 2')) === 200 && (await fresh.read()) === 'new 2')
  ok('the host keeps it at the person, not the uid', Boolean(await stored(`${collection}/${await personOf(fresh.uid)}`)) && !(await stored(`${collection}/${fresh.uid}`)))

  // --- a device it pairs ---------------------------------------------------------
  const { key, redeem } = (await signin({ action: 'pair' })).json
  const approved = (await signin({ action: 'approve', key }, fresh.idToken)).json?.approved
  const paired = phone(await exchange((await signin({ action: 'redeem', key, redeem })).json?.customToken))
  ok('a device it pairs has a uid of its own', approved === true && paired.uid !== fresh.uid)
  ok('finds the same library there', (await paired.read()) === 'new 2')
  ok('and what it writes reaches the first device', (await paired.update('from the paired device')) === 200 && (await fresh.read()) === 'from the paired device')

  // --- an account from before the migration ----------------------------------------
  const old = phone(account())
  const at = '2026-12-01T00:00:00.000Z'
  await lib.api('PATCH', `${documents}/${encodeURIComponent(collection)}/${old.uid}`, {
    fields: { owner: string(old.uid), library: string('from 0.8'), saved: string(at), _created: string(at), _modified: string(at) },
  })
  ok('an account 0.8 left: before it is moved, this host does not find it', (await old.read()) === 404)
  bun('migrate-persons.js', '--apply')
  ok('moved, the app finds it at its own uid', (await old.read()) === 'from 0.8')
  ok('and updates it', (await old.update('after the move')) === 200 && (await old.read()) === 'after the move')
  bun('migrate-persons.js', '--finish --apply')
  ok('with the old record gone, too', (await old.read()) === 'after the move' && !(await stored(`${collection}/${old.uid}`)))
  // Paired, or signed in by a code, before 0.9.0: its token says when it was minted, and not how.
  const before = phone(await lib.operatorSignIn(projectId, { region, uid: old.uid, apiKey, provenAt: Date.parse(at), by: null }))
  ok('a session from before 0.9.0 keeps it without signing in again', before.uid === old.uid && (await before.read()) === 'after the move' && (await before.update('still here')) === 200)

  // --- whose it is ----------------------------------------------------------------
  ok("nobody reaches another's: not by uid, not by person", (await fresh.read(`${collection}/${old.uid}`)) === 404 && (await fresh.read(`${collection}/${await personOf(old.uid)}`)) === 404)

  // --- deleting it ------------------------------------------------------------------
  const person = await personOf(fresh.uid)
  ok('deleting the account from the app', (await signin({ action: 'delete-account', confirm: true }, fresh.idToken)).json?.deleted === true)
  ok('takes the library, both sign-ins and the person', !(await stored(`${collection}/${person}`)) && !(await personOf(fresh.uid)) && !(await personOf(paired.uid)) && !(await stored(`system:person/${person}`)))
  ok('and the other account is untouched', (await old.read()) === 'still here')
  await signin({ action: 'delete-account', confirm: true }, old.idToken)

  // --- someone who also runs the site (#5034) -----------------------------------------
  const out = bun('sandbox-token.js', '--role siteowner --grant owner,author --export')
  const [siteToken, siteRole] = ['ID_TOKEN', 'ROLE_DOC'].map((k) => out.match(new RegExp(`SANDBOX_${k}=(\\S+)`))[1])
  try {
    const site = phone(siteToken)
    const roles = async () => (await (await fetch(`${base}/user`, { headers: { Authorization: `Bearer ${siteToken}` } })).json()).roles
    ok("the site's owner keeps a library here too", (await site.create("the owner's")) === 200 && (await site.read()) === "the owner's")
    ok('deleting it in the app, naming no app', (await signin({ action: 'delete-account', confirm: true }, siteToken)).json?.deleted === true)
    ok('takes the library', (await site.read()) === 404)
    ok('and leaves them signed in, as the owner', String((await roles())?.sort()) === 'author,owner', await roles())
  } finally {
    await lib.api('DELETE', `${documents}/${siteRole}`)
  }
} catch (e) {
  ok('the run finished', false, e.message)
}
console.log(failures ? `\n${failures} of ${step} checks FAILED\n` : `\nall ${step} checks passed\n`)
process.exit(failures ? 1 : 0)
