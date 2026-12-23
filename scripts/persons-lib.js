/**
 * Moving a host from sign-ins to persons (D34, board #5036): what each stored
 * document becomes. Pure but for `loadHost`, whose reads are injected; the
 * command is migrate-persons.js, and deploy.js asks `deployRefusal`.
 *
 * Until 0.9.0 a role document, an app's rows, entitlements, purchase claims and
 * the account token all named a Firebase uid. Now they name a person. So each
 * uid that holds something becomes a person with that one sign-in, under a
 * fresh id, and what named the uid names the person.
 *
 * ## Two steps, so a live host keeps working between them
 *
 * **Migrate** leaves everything the old code reads as it was: it ADDS
 * (`persons` beside `userIds`, `person` beside `uid`) and COPIES (a document
 * whose id is a uid is copied to the person's id). So it runs before the
 * deploy. The one exception is `inPlace`: a row that names a person in a field
 * the old code compares with a uid can only say one of them, so it stops
 * matching for the old code until the deploy.
 *
 * **Finish** removes what only the old code read: `userIds`, `uid`, and the
 * documents that were copied. It runs once the new code serves. It is not
 * tidying: a copy left behind is somebody's library that `delete-account`
 * no longer finds.
 *
 * ## Safe to run again
 *
 * A second run finds the first's persons and plans only what is new. Between
 * the two steps it carries over what the old code wrote after the copy, unless
 * the copy has been written since. Every write has a precondition, so a
 * document changed after it was read makes its commit fail, not disappear.
 *
 * **An account deleted in between stays deleted.** The first run to complete
 * leaves a marker saying when it began (`system:host/persons`), last, so one
 * that stopped partway leaves none. A later run that finds a document older
 * than that, named by a uid with no person, knows the uid was given one and
 * `delete-account` has since removed them: it isn't carried over, and finish
 * deletes what is left. The other way round (deleted by the old
 * code after the copy) can't be told from an app's own changes, so it is
 * reported.
 */
import { personRules, pinsIdToPerson } from '../functions/src/install/compile.ts'
import { planMove } from './blog-collections-lib.js'
import { decode, string, strings } from './firestore-rest.js'

const PERSON = 'system:person'
const SIGN_IN = 'system:sign-in'
const ACCOUNT = 'system:account'
const ACCOUNT_TOKEN = 'system:account-token'
const CLAIM = 'system:purchase-claim'
const ENDED = 'system:sessions-ended'
const HOST = 'system:host'
/** When this host was first migrated, and finished. */
const MARKER = 'persons'
/** Written by deploy.js: what stored data the deployed code reads. */
export const DEPLOYED = { collection: HOST, doc: 'deployed', data: 'persons' }

/** What Firebase gives a user it makes. Anything else must be a sign-in we know. */
const FIREBASE_UID = /^[A-Za-z0-9]{28}$/

const text = (fields, field) => fields?.[field]?.stringValue
const list = (fields, field) => (fields?.[field]?.arrayValue?.values ?? []).map((v) => v.stringValue).filter((v) => typeof v === 'string')

/** Read everything the plan needs. `client`: firestore-rest.js, or a test's. */
export async function loadHost(client) {
  const docs = new Map()
  const load = async (collection) => {
    if (!docs.has(collection)) docs.set(collection, await client.listAll(collection))
    return docs.get(collection)
  }
  const [grants, manifests] = [await load('grant'), await load('manifest')]
  const installs = []
  for (const { fields } of grants.values()) {
    const grant = decode(fields)
    if (!grant.name || !grant.activeVersion) continue
    const manifest = manifests.get(`${grant.name}@${grant.activeVersion}`)
    installs.push({ name: grant.name, collections: decode(manifest?.fields).collections ?? {}, capabilities: grant.capabilities ?? {} })
  }
  for (const c of ['role', PERSON, SIGN_IN, ACCOUNT, ACCOUNT_TOKEN, CLAIM, ENDED, HOST]) await load(c)
  for (const { collections, capabilities } of installs) {
    for (const [name, c] of Object.entries(collections)) if (personFields(c).length || pinsIdToPerson(c)) await load(name)
    for (const cap of Object.values(capabilities)) if (cap?.kind === 'entitlement') await load(cap.collection)
  }
  return { docs, installs }
}

/** The fields of a collection that hold a person: its `account`, what a rule compares with them, what a derive fills with them. */
export function personFields(collection) {
  if (collection.blob) return []
  const fields = new Map()
  const add = (field, many) => field !== '_id' && fields.set(field, many || fields.get(field) === true)
  if (typeof collection.account === 'string') add(collection.account, false)
  for (const op of collection.derive ?? []) if (op?.op === 'principal' && (op.field === 'uid' || op.field === 'person')) add(op.to, false)
  for (const { field, op } of personRules(collection.access)) add(field, op === 'includes')
  return [...fields].map(([field, many]) => ({ field, many }))
}

/**
 * The plan for a host as `loadHost` read it.
 *
 * `startedAt`: when reading began (ISO).
 *
 * - `migrate`: commits (arrays of writes) to make before the deploy, the
 *   persons first; empty when there is nothing left to do;
 * - `finish`: commits to make after it;
 * - `deployed`: whether the code that reads persons is what the host runs;
 * - `counts`, by kind, for the summary;
 * - `problems`: what a person must settle first; `notes`: what they should know.
 *   Neither says whose anything is: counts and collections only;
 * - `endedSince`: the persons one of the notes counts, by id, for when it matters.
 */
export function planPersons({ docs, installs }, { root, startedAt, newId }) {
  const now = startedAt
  const all = (c) => docs.get(c) ?? new Map()
  const name = (c, id) => `${root}/${c}/${id}`
  const problems = []
  const notes = []
  const counts = { newPersons: 0, roles: 0, invitations: 0, copies: 0, recopies: 0, inPlace: 0, claims: 0, tokens: 0, deleted: 0 }

  // --- who is who ------------------------------------------------------------
  const persons = new Set(all(PERSON).keys())
  const personOf = new Map([...all(SIGN_IN)].map(([uid, { fields }]) => [uid, text(fields, 'person')]).filter(([, p]) => p))
  const listed = new Set([...all('role').values()].flatMap(({ fields }) => list(fields, 'userIds')))
  const isUid = (v) => typeof v === 'string' && v !== '' && !persons.has(v) && (personOf.has(v) || listed.has(v) || FIREBASE_UID.test(v))
  const marker = all(HOST).get(MARKER)
  const since = marker ? Date.parse(text(marker.fields, 'at')) : NaN
  const finished = Boolean(marker && text(marker.fields, 'finishedAt'))
  const gone = new Set()
  /** Does `doc` say that `uid`'s account was deleted since the first run? */
  const deleted = (uid, doc) => {
    if (personOf.has(uid) || made.has(uid) || !(Date.parse(doc.updateTime) < since)) return false
    gone.add(uid)
    return true
  }
  const made = new Map()
  /** The person of a uid that holds something: the one it has, or a new one. */
  const person = (uid) => {
    if (!personOf.has(uid)) {
      const id = newId()
      made.set(uid, id)
      personOf.set(uid, id)
    }
    return personOf.get(uid)
  }
  const unknown = new Map()
  const odd = (where) => unknown.set(where, (unknown.get(where) ?? 0) + 1)

  const writes = []
  const finish = []
  const patch = (c, id, doc, fields) =>
    writes.push({ update: { name: name(c, id), fields }, updateMask: { fieldPaths: Object.keys(fields) }, currentDocument: { updateTime: doc.updateTime } })
  const drop = (c, id, doc, field) =>
    finish.push({ update: { name: name(c, id), fields: {} }, updateMask: { fieldPaths: [field] }, currentDocument: { updateTime: doc.updateTime } })
  const remove = (c, id, doc) => finish.push({ delete: name(c, id), currentDocument: { updateTime: doc.updateTime } })

  // --- roles -------------------------------------------------------------------
  let rolesByUidAlone = 0
  for (const [id, doc] of all('role')) {
    const uids = list(doc.fields, 'userIds')
    // Named already, or accepted and since emptied: the owner's word stands,
    // or a second run would give back a role they took away.
    const settled = list(doc.fields, 'persons').length > 0 || text(doc.fields, 'accepted')
    if (!settled && uids.length) {
      patch('role', id, doc, { persons: strings([...new Set(uids.map(person))]), accepted: string(now) })
      counts.roles++
      rolesByUidAlone++
    } else if (!doc.fields.persons) {
      patch('role', id, doc, { persons: strings([]) })
      if ((doc.fields.contacts?.arrayValue?.values ?? []).length && list(doc.fields, 'roles').length) counts.invitations++
    }
    if (doc.fields.userIds) drop('role', id, doc, 'userIds')
  }

  // --- the app the unnamed holdings belong to ------------------------------------
  // A claim and an account token say which app they are for now. Before, a host
  // sold for one app.
  const sellers = installs.filter((i) => Object.values(i.capabilities).some((c) => c?.kind === 'appstore')).map((i) => i.name)
  const app = sellers.length === 1 ? sellers[0] : null
  const oldClaims = [...all(CLAIM)].filter(([, d]) => text(d.fields, 'uid') && text(d.fields, 'at') && !text(d.fields, 'person'))
  if (oldClaims.length && !app) {
    problems.push(`${oldClaims.length} purchase claim(s) don't say which app they are for, and ${sellers.length ? `${sellers.join(' and ')} both sell here` : 'no installed app sells here'}`)
  }

  // --- apps' rows ----------------------------------------------------------------
  /** Copy documents to new ids, carrying over what changed since an earlier copy. */
  const copy = (collection, moved) => {
    const target = all(collection)
    const plan = planMove(moved, new Map([...moved.keys()].filter((id) => target.has(id)).map((id) => [id, target.get(id)])))
    for (const { id, fields } of plan.create) writes.push({ update: { name: name(collection, id), fields }, currentDocument: { exists: false } })
    for (const { id, fields, updateTime } of plan.update) writes.push({ update: { name: name(collection, id), fields }, currentDocument: { updateTime } })
    counts.copies += plan.create.length
    counts.recopies += plan.update.length
    if (plan.conflict.length) problems.push(`${collection}: ${plan.conflict.length} document(s) differ from their copy, and neither says it is later`)
  }
  const done = new Set()
  for (const { collections, capabilities } of installs) {
    for (const cap of Object.values(capabilities)) {
      if (cap?.kind !== 'entitlement' || done.has(cap.collection)) continue
      done.add(cap.collection)
      const moved = new Map()
      for (const [id, doc] of all(cap.collection)) {
        const uid = text(doc.fields, 'uid')
        const entitlement = text(doc.fields, 'entitlement')
        if (!uid) continue
        if (!entitlement) {
          odd(cap.collection)
          continue
        }
        if (deleted(uid, doc)) {
          remove(cap.collection, id, doc)
          continue
        }
        const { uid: _uid, ...kept } = doc.fields
        void _uid
        moved.set(`${person(uid)}_${entitlement}`, { fields: { ...kept, person: string(person(uid)) }, updateTime: doc.updateTime })
        remove(cap.collection, id, doc)
      }
      copy(cap.collection, moved)
      const rules = personRules(collections[cap.collection]?.access)
      if (rules.some((r) => r.field === 'uid')) {
        notes.push(`${cap.collection}'s rules read \`uid\`, and its rows now say \`person\`: nobody can read theirs until a manifest version compares \`person\``)
      }
    }
  }
  for (const { collections } of installs) {
    for (const [collection, declared] of Object.entries(collections)) {
      if (done.has(collection)) continue
      done.add(collection)
      const fields = personFields(declared)
      const pinned = pinsIdToPerson(declared)
      if (!fields.length && !pinned) continue
      let rewrote = 0
      const moved = new Map()
      for (const [id, doc] of all(collection)) {
        if (pinned && isUid(id) && deleted(id, doc)) {
          remove(collection, id, doc)
          continue
        }
        const next = {}
        for (const { field, many } of fields) {
          const value = doc.fields[field]
          const one = (v) => {
            if (typeof v?.stringValue !== 'string' || v.stringValue === '' || persons.has(v.stringValue)) return v
            if (isUid(v.stringValue)) return string(person(v.stringValue))
            odd(`${collection}.${field}`)
            return v
          }
          if (many && value?.arrayValue) {
            const values = (value.arrayValue.values ?? []).map(one)
            if (values.some((v, i) => v !== value.arrayValue.values[i])) next[field] = { arrayValue: { values } }
          } else if (value?.stringValue !== undefined && one(value) !== value) next[field] = one(value)
        }
        if (pinned && isUid(id)) {
          moved.set(person(id), { fields: { ...doc.fields, ...next }, updateTime: doc.updateTime })
          remove(collection, id, doc)
        } else if (Object.keys(next).length) {
          patch(collection, id, doc, next)
          rewrote++
        }
      }
      copy(collection, moved)
      counts.inPlace += rewrote
      if (rewrote) {
        notes.push(`${collection}: ${rewrote} row(s) change in place, so the code now running stops matching them until the deploy: deploy straight after`)
        if (declared.envelope?.seq) notes.push(`${collection} is sequenced: a replica keeps the old values of those rows until it reads them afresh`)
      }
    }
  }
  for (const [where, n] of unknown) notes.push(`${where}: ${n} value(s) are neither a person nor a sign-in; left as they are`)

  // --- purchase claims --------------------------------------------------------------
  for (const [id, doc] of all(CLAIM)) {
    const uid = text(doc.fields, 'uid')
    if (!uid) continue
    // A released claim (its account deleted) has lost its `at`.
    if (!text(doc.fields, 'person') && text(doc.fields, 'at') && app && !deleted(uid, doc)) {
      patch(CLAIM, id, doc, { person: string(person(uid)), app: string(app) })
      counts.claims++
    }
    drop(CLAIM, id, doc, 'uid')
  }

  // --- account tokens -----------------------------------------------------------------
  // Minted for every visitor who signed in, even where nothing is sold. On such
  // a host one is nobody's holding: it makes no person, and finish removes it.
  for (const [uid, doc] of all(ACCOUNT)) {
    const token = text(doc.fields, 'token')
    if (!token) continue
    const index = all(ACCOUNT_TOKEN).get(token)
    if (app && index && !deleted(uid, doc)) {
      const owner = person(uid)
      if (!all(ACCOUNT).has(owner)) {
        writes.push({ update: { name: name(ACCOUNT, owner), fields: { tokens: { mapValue: { fields: { [app]: string(token) } } } } }, currentDocument: { exists: false } })
      }
      if (!text(index.fields, 'person')) {
        patch(ACCOUNT_TOKEN, token, index, { person: string(owner), app: string(app) })
        counts.tokens++
      }
      if (index.fields.uid) drop(ACCOUNT_TOKEN, token, index, 'uid')
    } else if (index) remove(ACCOUNT_TOKEN, token, index)
    remove(ACCOUNT, uid, doc)
  }

  // --- deleted by the old code after the copy -------------------------------------------
  let endedSince = []
  if (marker && !finished) {
    const ended = [...all(ENDED)].filter(([uid, doc]) => personOf.has(uid) && !made.has(uid) && Date.parse(doc.updateTime) > since).map(([uid]) => uid)
    const missing = ended.filter((uid) => done.size && ![...done].some((c) => all(c).has(uid)) && [...done].some((c) => all(c).has(personOf.get(uid))))
    endedSince = missing.map((uid) => personOf.get(uid))
    if (missing.length) {
      notes.push(
        `${missing.length} person(s) ended every session since the first run, and only the copy of their document is left. ` +
          'If they deleted their account while the old code served, their copies must go too: --who lists their person ids'
      )
    }
  }
  counts.deleted = gone.size

  // --- the persons, first ---------------------------------------------------------------
  counts.newPersons = made.size
  const people = [...made].flatMap(([uid, id]) => [
    { update: { name: name(PERSON, id), fields: { signIns: strings([uid]), _created: string(now) } }, currentDocument: { exists: false } },
    { update: { name: name(SIGN_IN, uid), fields: { person: string(id), _created: string(now) } }, currentDocument: { exists: false } },
  ])
  const work = people.length + writes.length
  const last = []
  if (!marker && work) {
    // A minute early, for a clock that is ahead of Firestore's.
    const at = new Date(Date.parse(now) - 60_000).toJSON()
    last.push({ update: { name: name(HOST, MARKER), fields: { at: string(at) } }, currentDocument: { exists: false } })
  }
  if (marker && !finished && !work) {
    finish.push({ update: { name: name(HOST, MARKER), fields: { finishedAt: string(now) } }, updateMask: { fieldPaths: ['finishedAt'] }, currentDocument: { updateTime: marker.updateTime } })
  }
  return {
    counts,
    problems,
    notes,
    endedSince,
    persons: persons.size,
    deployed: text(all(HOST).get(DEPLOYED.doc)?.fields, 'data') === DEPLOYED.data,
    unmigratedRoles: rolesByUidAlone,
    // A person and their sign-in are one commit: they come in pairs, and 400 is even.
    migrate: [...batches(people), ...batches(writes), ...batches(last)],
    finish: batches(finish),
  }
}

/** Under Firestore's 500 a commit. */
const BATCH = 400
const batches = (writes) => Array.from({ length: Math.ceil(writes.length / BATCH) }, (_, i) => writes.slice(i * BATCH, (i + 1) * BATCH))

export const writesIn = (commits) => commits.reduce((n, c) => n + c.length, 0)

/**
 * Why this code must not be deployed to a host in this state, or null. A role
 * document that still lists only sign-ins gives nobody its roles, the owner
 * included; and a host whose apps have holdings and no persons at all has
 * never been migrated. What the old code writes after a migration is not a
 * reason: the run after the deploy carries it over.
 */
export function deployRefusal(plan) {
  if (plan.unmigratedRoles) return `${plan.unmigratedRoles} role document(s) name sign-ins and no persons, so nobody would hold those roles`
  if (!plan.persons && plan.counts.newPersons) return `${plan.counts.newPersons} account(s) hold something by sign-in, and none is a person yet, so nobody would find theirs`
  return null
}
