/**
 * Endpoint WIRING tests (review findings F2, F5).
 *
 * The review's sharpest observation: mutation testing showed that deleting the
 * `afterWrite` call and reverting the opaque LIST status left the suite
 * *byte-identically green*. `opacity.test.ts` and `after-write.test.ts` pin the
 * extracted helpers in isolation — `opacity.test.ts` imports only `./access`, so
 * it is structurally incapable of noticing whether any endpoint calls it.
 *
 * A helper test proves the helper works. It cannot prove the endpoint uses it.
 * This file covers the second question.
 *
 * `doc.ts` / `docs.ts` are `onRequest` handlers bound to Firestore and cannot be
 * driven without an emulator, so these assert the wiring at the SOURCE level.
 * That is crude, and deliberately so: it is the cheapest thing that actually
 * fails when the wiring is removed, which is the property the previous tests
 * lacked. Replace it with a real harness when the handlers are extracted
 * (tracked as the remainder of F2).
 *
 * Run: cd functions && bun test src/collections/endpoint-wiring.test.ts
 */
import { describe, test, expect } from 'bun:test'
import { readFileSync, existsSync, readdirSync, statSync } from 'fs'
import { join } from 'path'

const src = (f: string) => readFileSync(join(__dirname, '..', f), 'utf-8')
const docTs = src('doc.ts')
const docsTs = src('docs.ts')
// Role resolution moved to the portable kernel on 2026-10-22 (SOVEREIGN-PLAN.md
// Phase 1). Its BEHAVIOUR is pinned in principal.test.ts against MemoryStore;
// what is left to assert here is that the Firebase binding actually uses it.
const principalTs = src('collections/principal.ts')
// Since the 2026-09-16 cutover the write DECISION lives in the pipeline and only
// the commit and the HTTP mapping remain in doc.ts, so wiring assertions about
// rejection messages have to span both files.
const pipelineTs = src('collections/write-pipeline.ts')

describe('getUserRoles: the B1 defects stay fixed (#6)', () => {
  // Every assertion here matches a CALL FORM, never prose — two wiring tests in
  // this repo have previously passed against a doc comment describing a
  // mechanism that was not in the code.
  const utilities = src('utilities.ts')

  test('tokens are checked for revocation', () => {
    // Without the second argument a revoked or disabled session keeps full
    // access for the remaining life of an issued ID token, ~1h.
    // The check lives in the Firebase identity adapter; utilities must go
    // through the port to it.
    expect(src('adapters/firebase/identity.ts')).toMatch(/verifyIdToken\(idToken, true\)/)
    expect(utilities).toMatch(/identity\(\)\.verifyIdToken\(idToken\)/)
  })

  test('getUserRoles delegates to the kernel resolver, bound to the installed datastore', () => {
    // Joining (not [0]), verified-email lookup, token attenuation and #28
    // attribution are behaviour tests in principal.test.ts now. They only
    // protect production if production calls the resolver.
    expect(utilities).toMatch(/return resolvePrincipal\(req\.headers\.authorization, \{/)
    // The store itself, so the person cache (persons.ts, #5031) is kept per store.
    expect(utilities).toMatch(/store: dataStore,/)
    expect(utilities).toMatch(/verifyFirebaseIdToken\(idToken\)/)
    // No second, inline resolution path left behind by a partial revert.
    expect(utilities).not.toMatch(/joinRoleDocs\(/)
    expect(utilities).not.toMatch(/tokenAuthority\(/)
  })

  test('the resolver writes nothing itself: accepting an invitation is the one write, in persons.ts', () => {
    // A write on every read once made the role document's uids a cache wearing
    // a grant's costume: removing one was undone on the next request (#6, B1).
    // Accepting happens once per document (principal.test.ts).
    expect(principalTs).toMatch(/store: Pick<Store, 'query' \| 'get' \| 'transaction'>/)
    expect(principalTs).not.toMatch(/\.(set|delete|update|transaction)\(/)
    expect(principalTs.match(/acceptInvitations\(deps\.store/g)).toHaveLength(1)
  })

  test('/install attributes the act to the TOKEN, not the role document', () => {
    const installTs = src('install/endpoint.ts')
    expect(installTs).toMatch(/const uid = user\.uid/)
    expect(installTs).not.toMatch(/userRoles\.persons/)
  })
})

describe('docs.ts LIST denials stay opaque', () => {
  test('the denial branch goes through denyOpaquely, not a bare 403', () => {
    // The original regression: `res.status(403).send()` for a non-listable
    // collection, which confirmed the collection exists while /doc hid it.
    // denyOpaquely sends `notFound`'s 404 unless the caller is trusted (D35,
    // #5069; opacity.test.ts pins it).
    expect(docsTs).toMatch(/denyOpaquely\(res, userRoles\)/)
    expect(docsTs).not.toMatch(/hasPrivilegedRole/)
    expect(docsTs).not.toMatch(/res\.status\(403\)/)
  })
})

describe('doc.ts denial branches do not disclose existence', () => {
  test('the access-gate denial goes through denyOpaquely, not a bare 403', () => {
    // A caller who isn't trusted must get 404 there. Since #20 the body is the
    // shared shape, so the assertion is on the helper rather than the literal
    // — `notFound` is the ONLY thing that emits an opaque denial, and it
    // carries no detail by construction.
    expect(docTs).toMatch(/denyOpaquely\(res, userRoles\)/)
    expect(docTs).not.toMatch(/hasPrivilegedRole/)
    // A bare 404 built by hand would bypass the shared shape.
    expect(docTs).not.toMatch(/status\(404\)\.send/)
  })

  test('the DELETE denial is opaque', () => {
    const del = docTs.slice(
      docTs.indexOf("case 'DELETE':"),
      docTs.indexOf("case 'POST':")
    )
    // A caller who isn't trusted gets the opaque shape; only a trusted one is
    // told the document is simply not there.
    expect(del).toMatch(/denyOpaquely\(res, userRoles, \{ status: 403, error: 'missing'/)
  })

  test('no DENIAL response reflects the caller-supplied path back', () => {
    // Post-authorization 403s are fine (the caller already holds write access to
    // the collection), but echoing input is gratuitous. Scoped to 4xx/5xx — a
    // success body like `updated ${path}` is legitimate and must not trip this.
    const reflecting = [
      ...docTs.matchAll(/\.status\(\s*(4\d\d|5\d\d)\s*\)\s*\.send\(`[^`]*\$\{path\}[^`]*`\)/g),
    ].map((m) => m[0])
    expect(reflecting).toEqual([])
  })

  test('the two post-authorization conflicts say what happened without echoing input', () => {
    // The messages themselves moved into the pipeline at the cutover...
    expect(pipelineTs).toContain("message: 'document already exists'")
    expect(pipelineTs).toContain("message: 'cannot update non-existent document'")
    // ...and neither interpolates the caller's path.
    expect(pipelineTs).not.toMatch(/message: `[^`]*\$\{path\}/)
  })

  test('both write routes map refusals through ONE status map, never the opaque 404', () => {
    // Existence refusals stay 403 (not 404): they come after the access gate,
    // so the caller already holds write access (review F5). /doc and /docs had
    // DRIFTED (validate/unique: 400 vs 403) until both called rejectionStatus.
    const write = docTs.slice(docTs.indexOf("case 'POST':"))
    const branch = write.slice(
      write.indexOf("outcome.status === 'rejected'"),
      write.indexOf("outcome.status === 'noop'")
    )
    expect(branch).toContain('rejectionStatus(outcome.reason)')
    expect(branch).not.toMatch(/notFound\(/)
    expect(docsTs).toContain('rejectionStatus(refusal.reason')
    // The pipeline's reason is the stable error CODE (#20).
    expect(branch).toMatch(/outcome\.reason,\s*outcome\.message/)
  })

  test('an immutable document cannot be DELETED either (M3)', () => {
    // Delete-then-recreate lands the same id at a fresh _seq: refusing only
    // rewrites would leave the re-sequencing #25 exists to prevent.
    const del = docTs.slice(docTs.indexOf("case 'DELETE':"), docTs.indexOf("case 'POST':"))
    expect(del).toMatch(/config\.immutable\)\s*\{[\s\S]*?fail\(\s*res,\s*409,\s*'immutable'/)
    // ...and the refusal comes BEFORE the store delete.
    expect(del.indexOf('config.immutable')).toBeLessThan(del.indexOf('store.delete('))
  })

  test('role lookup by email requires a VERIFIED email (M1)', () => {
    // Behaviour: principal.test.ts ("a VERIFIED email accepts an invitation…").
    expect(principalTs).toContain("atLeast(signIn.level, 'basic') ? lookupEmail(credential) : undefined")
    expect(principalTs).toContain('rolesFor(deps, credential.uid, record?.person ?? null, email)')
    // And only as strong as the record of how it was made allows (#5063).
    expect(principalTs).toContain("record?.paired ? atMost(claimed, 'paired') : claimed")
  })

  test('doc.ts is wired to the pipeline and keeps no second write path', () => {
    // The cutover's real risk is a partial revert leaving both paths alive.
    expect(docTs).toContain('runWritePipeline(')
    // The inline sequence's distinctive steps must be gone from doc.ts.
    expect(docTs).not.toContain('config.validate(')
    expect(docTs).not.toContain('validateWithSchema(')
    // Shadow mode compared the pipeline against the inline path; with the inline
    // path gone it would compare the pipeline to itself and always "match",
    // which is worse than no check at all.
    expect(docTs).not.toContain('shadowCompareWrite')
  })

  test('isUnique is bound with document identity at the call site', () => {
    // A 2-arg `isUnique` that drops the document's own identity cannot exclude
    // it from its own collision check, so every update would fail its own
    // unique constraint (review F12 predicted exactly this at cutover).
    //
    // Since the substrate port (#7) the identity is the CANONICAL path rather
    // than a Firestore ref — the property is unchanged, the spelling is not.
    expect(docTs).toMatch(
      /isUnique:\s*\(field,\s*value\)\s*=>[\s\S]{0,120}store\.isUnique\([^)]*canonicalPath/
    )
  })

  test('mutations go through the Store port, not Firestore directly', () => {
    // The port's whole claim is that `/doc` talks to a Store. A stray
    // `ref.set()` / `ref.delete()` would silently bypass it — and keep working,
    // which is why this is asserted rather than assumed.
    // Match the CALL form (`await ref.set(`), not the bare words — doc comments
    // in this file still discuss `ref.set()` historically, and matching prose
    // instead of code is how a source-level test passes for the wrong reason.
    const handler = docTs.slice(docTs.indexOf("switch (req.method)"))
    expect(handler).not.toMatch(/await\s+ref\.set\(/)
    expect(handler).not.toMatch(/await\s+ref\.delete\(/)
    expect(handler).toMatch(/store\.set\(canonicalPath/)
    expect(handler).toMatch(/store\.delete\(canonicalPath/)
  })
})

describe('doc.ts fires afterWrite on every mutation path', () => {
  test('both the write and the delete branch invoke it', () => {
    const callSites = docTs.match(/config\.afterWrite\(/g) ?? []
    expect(callSites.length).toBeGreaterThanOrEqual(2)
  })

  test('each call site follows its commit, never precedes it', () => {
    // The original bug was ordering: invalidating before the write let a reader
    // repopulate the cache from pre-write data.
    const del = docTs.slice(
      docTs.indexOf("case 'DELETE':"),
      docTs.indexOf("case 'POST':")
    )
    expect(del.indexOf('ref.delete()')).toBeLessThan(del.indexOf('config.afterWrite('))

    const write = docTs.slice(docTs.indexOf("case 'POST':"))
    expect(write.indexOf('ref.set(data)')).toBeLessThan(
      write.indexOf('config.afterWrite(')
    )
  })

  test('afterWrite failures never fail the request', () => {
    // The write already succeeded; a cache-invalidation error must not turn a
    // saved document into a client-visible error.
    const warnings = docTs.match(/afterWrite failed/g) ?? []
    expect(warnings.length).toBeGreaterThanOrEqual(2)
  })
})

/**
 * `/state` must stay gone.
 *
 * It was a second, unaudited write path into the same datastore the access
 * model governs: owner-gated, but bypassing COLLECTIONS, schema, validate,
 * uniqueness and afterWrite entirely — writing arbitrary caller-named
 * collections with `merge:true`, stamping `_path` into stored documents (the one
 * field /doc deliberately strips, so it could forge the provenance §5 calls
 * unforgeable), and batch-deleting whole collections.
 *
 * Removed 2026-09-18, BEFORE the install system ships: every invariant /install
 * asserts would otherwise be bypassable with one `POST /state/push`. This is the
 * cheapest durable way to make its return a deliberate act rather than a merge.
 */
describe('/state stays retired', () => {
  test('the module is gone', () => {
    expect(existsSync(join(__dirname, '..', 'state.ts'))).toBe(false)
  })

  test('nothing exports or imports it', () => {
    const index = src('index.ts')
    expect(index).not.toMatch(/export\s*\{\s*state\s*\}/)
    expect(index).not.toMatch(/from '\.\/state'/)
  })
})

describe('capability tokens are actually wired (B2, #6)', () => {
  // Call forms only, never prose.
  const access = src('collections/access.ts')
  const endpoint = src('auth/endpoint.ts')
  const records = src('collections/token-records.ts')

  test('the token path is wired, and looks up only a HASH', () => {
    // Routing by prefix, attenuation, live principal and refusals are behaviour
    // tests in principal.test.ts ("capability tokens").
    expect(principalTs).toMatch(/if \(bearer\.startsWith\(TOKEN_PREFIX\)\) return rolesForToken\(bearer, deps\)/)
    expect(principalTs).toMatch(/hashToken\(secret\)/)
    expect(endpoint).toMatch(/hash: hashToken\(secret\)/)
    // The secret must never be written next to the hash.
    expect(endpoint).not.toMatch(/secret,\s*\n\s*hash:/)
    expect(endpoint).not.toMatch(/\bsecret: secret\b/)
  })

  test('caveats are enforced in getMethodAccess — the single gate', () => {
    // Per-endpoint checks would be a list that has to stay complete forever.
    expect(access).toMatch(/caveatsAllow\(userRoles\.token, method, collectionPath\)/)
    expect(access).toMatch(/return undefined/)
  })

  test('the caveat check runs BEFORE any grant is collected', () => {
    const gate = access.indexOf('caveatsAllow(')
    const grants = access.indexOf('const grants:')
    expect(gate).toBeGreaterThan(-1)
    expect(gate).toBeLessThan(grants)
  })

  test('the token collection is reachable by nobody through /doc', () => {
    expect(records).toMatch(/access: \{\}/)
    expect(records).not.toMatch(/ROLES\./)
  })

  test('revoking tombstones — provenance outlives the credential', () => {
    // A conditional merge of `revokedAt` (only the caller's own token), never
    // a delete.
    expect(endpoint).toMatch(/updateDocumentIf\([\s\S]{0,120}\(t\) => t\?\.principalUid === uid,\s*\{ revokedAt: nowIso/)
    expect(endpoint).not.toMatch(/\.delete\(/)
  })

  test('a token may not mint another token, at the endpoint too', () => {
    expect(endpoint).toMatch(/viaToken/)
  })
})

describe('/authorize never hands the browser a credential (B2, #6)', () => {
  const authz = src('auth/authorize-endpoint.ts')
  const page = src('auth/consent-page.ts')
  const pure = src('auth/authorize.ts')

  test('approval records WHO and does not mint', () => {
    // Minting at approval would mean storing a secret until collection, and a
    // revocation in between would not take effect.
    const approve = authz.slice(
      authz.indexOf("if (action === 'approve')"),
      authz.indexOf("if (action === 'exchange')")
    )
    expect(approve).not.toMatch(/newTokenSecret\(/)
    expect(approve).not.toMatch(/decideMint\(/)
  })

  test('exchange, approval and denial go through the transactional kernel', () => {
    // What they do — live roles at exchange, single use under a race, the token
    // and the consumption in one commit — is tested by behaviour in
    // auth/authorize-store.test.ts.
    expect(authz).toMatch(/exchangeRequest\(dataStore, id, verifier, \{ rolesOf \}\)/)
    expect(authz).toMatch(/approveRequest\(\s*dataStore,/)
    expect(authz).toMatch(/denyRequest\(dataStore, id\)/)
    expect(authz).not.toMatch(/batch\(\)|\.update\(/)
  })

  test('a token may not approve an authorization', () => {
    expect(authz).toMatch(/if \(!user \|\| userRoles\.token\)/)
  })

  test('the verifier is checked before status is revealed', () => {
    const exchange = pure.slice(pure.indexOf('export function decideExchange'))
    const verifierCheck = exchange.indexOf('bad-verifier')
    const statusRead = exchange.indexOf("record.status === 'pending'")
    expect(verifierCheck).toBeGreaterThan(-1)
    expect(verifierCheck).toBeLessThan(statusRead)
  })

  test('the consent page escapes everything it renders', () => {
    // The label and caveats are attacker-supplied: whoever starts a request
    // chooses them, and a human reads the result.
    expect(page).toMatch(/escape\(record\.label\)/)
    expect(page).toMatch(/replace\(\s*\n?\s*\/\[&<>"'\]\/g/)
  })

  test('poll mode carries the phishing warning on the page itself', () => {
    expect(page).toMatch(/record\.mode === 'poll'/)
    expect(page).toMatch(/Check you started this/)
  })
})

describe('platform API responses are never CDN-cached (#27)', () => {
  // Set FIRST in each handler, so success, error and an uncaught throw are
  // all covered, and so are optionsResponse's own 429/403 refusals.
  const PLATFORM = [
    'doc.ts',
    'docs.ts',
    'user.ts',
    'hello.ts',
    'claim.ts',
    'install/endpoint.ts',
    'auth/endpoint.ts',
    'auth/authorize-endpoint.ts',
  ]
  for (const file of PLATFORM) {
    test(`${file} sets no-store before anything else`, () => {
      const text = src(file)
      const handler = text.slice(text.indexOf(': Handler = '))
      const store = handler.indexOf('noStore(')
      expect(store).toBeGreaterThan(-1)
      expect(store).toBeLessThan(handler.indexOf('optionsResponse('))
    })
  }

  test('optionsResponse marks its own refusals no-store', () => {
    // Those run for EVERY endpoint, including the SSR ones that keep CDN
    // caching for successes — an error is never someone else's answer.
    const utilities = src('utilities.ts')
    expect(utilities).toMatch(/fail\(res, 429, 'rate-limited'/)
    expect(utilities).toMatch(/noStore\(res\)\s*\n\s*res\.status\(403\)/)
  })
})

describe('rejectionStatus — the one refusal-to-status map (0.2.0 review)', () => {
  test('content refusals are 400, conflicts with state or principal 403, immutable 409', async () => {
    const { rejectionStatus } = await import('../errors')
    expect(rejectionStatus('schema')).toBe(400)
    expect(rejectionStatus('validate')).toBe(400)
    expect(rejectionStatus('unique')).toBe(400)
    expect(rejectionStatus('exists')).toBe(403)
    expect(rejectionStatus('missing')).toBe(403)
    expect(rejectionStatus('unattributed')).toBe(403)
    expect(rejectionStatus('immutable')).toBe(409)
  })

  test('a transactional commit runs afterWrite after the transaction, like /doc', () => {
    // A post committed through a batch otherwise left the blog cache stale.
    // Behaviour: commit.test.ts ("afterWrite runs AFTER the commit"). Here:
    // the Firestore binding is the kernel commit, and /docs calls it.
    const commitTs = src('commit.ts')
    // `caller`: the request's principal, with its person made first when a
    // collection written needs one (#5031).
    expect(commitTs).toMatch(/return commitWrites\(dataStore, writes, collections, caller,/)
    const kernel = src('collections/commit.ts')
    const afterTx = kernel.slice(kernel.indexOf('await store.transaction'))
    // Since D23 the change (before/after) is passed too, for render on store.
    expect(afterTx).toMatch(/results\.committed[\s\S]*config\.afterWrite\(data, userRoles, \{ path: w\.p, before, after: data \}\)/)
    // `stored`: the caller's own paths resolved first (own-path.ts, #5033).
    expect(docsTs).toContain('commitTransactionally(stored, collections, caller)')
  })

  test('/doc commits an immutable or sequenced collection TRANSACTIONALLY (#1184)', () => {
    // Existence read outside the commit let two concurrent creates of one id
    // both commit, the second re-sequencing the first.
    const write = docTs.slice(docTs.indexOf("case 'POST':"))
    // A restricted write too (#4449): its guard judges the row it replaces.
    expect(write).toMatch(/if \(config\.immutable \|\| config\.seq \|\| guards\) \{[\s\S]*?commitTransactionally\(/)
    // …and that branch comes BEFORE the non-transactional pipeline.
    expect(write.indexOf('commitTransactionally(')).toBeLessThan(write.indexOf('runWritePipeline('))
    // No second way to assign a sequence remains.
    expect(docTs).not.toContain('commitWithSeq')
  })
})

// role resolution records WHO AUTHENTICATED (#28): behaviour tests in
// principal.test.ts ("the principal is WHO AUTHENTICATED…" and "the principal is
// the token's OWNER…"), since 2026-10-22.

// /claim never names a role document after an email (0.2.1 re-review): now
// tested by behaviour in install/claim-ceremony.test.ts.

describe('storage areas are written ONLY through /blob (#1136)', () => {
  test('/doc refuses writes and deletes to an area, before any commit path', () => {
    const write = docTs.slice(docTs.indexOf("case 'POST':"))
    expect(write).toMatch(/if \(config\.blob\) \{[\s\S]*?'refused'/)
    expect(write.indexOf('config.blob')).toBeLessThan(write.indexOf('commitTransactionally('))
    const del = docTs.slice(docTs.indexOf("case 'DELETE':"), docTs.indexOf("case 'POST':"))
    expect(del).toMatch(/config\.blob\)[\s\S]*?'refused'/)
    expect(del.indexOf('config.blob')).toBeLessThan(del.indexOf('store.delete('))
  })
  test('a /docs batch refuses a write to an area', () => {
    expect(docsTs).toMatch(/collections\[cp\]\?\.blob[\s\S]*?'refused'/)
  })
  test('the endpoint reaches storage only through ports: the store and the Files port', () => {
    const ep = src('blob-endpoint.ts')
    expect(ep).not.toContain('firebase-admin')
    expect(ep).toMatch(/const objects = files\.objects/)
    expect(ep).toMatch(/dataStore\.get\(docPath\)/)
    expect(ep).toMatch(/dataStore\.delete\(docPath\)/)
    expect(ep).toMatch(/objects\.read\(result\.key\)/)
  })
  test('the endpoint is exported, marks responses no-store first, and ships in the platform profile', () => {
    expect(src('index.ts')).toContain('export const blob = firebaseEndpoint(ENDPOINTS.blob)')
    const ep = src('blob-endpoint.ts')
    expect(ep.indexOf('noStore(response)')).toBeLessThan(ep.indexOf('optionsResponse('))
    const lib = readFileSync(join(__dirname, '..', '..', '..', 'scripts', 'sandbox-lib.js'), 'utf8')
    expect(lib).toMatch(/PLATFORM_FUNCTIONS = \[[\s\S]*?'blob'/)
  })
})

describe('the datastore is installed at the composition root (Phase 2)', () => {
  const read = (f: string) => readFileSync(join(__dirname, '..', f), 'utf-8')

  test('index.ts installs Firestore as the datastore and Cloud Storage as the files', () => {
    expect(read('index.ts')).toMatch(/setDataStoreProvider\(firebaseDataStore\)/)
    expect(read('index.ts')).toMatch(/setFilesProvider\(firebaseFiles\)/)
  })

  test('no kernel file imports a vendor adapter: only index.ts binds them', () => {
    // A Bun host must be able to load every endpoint without Firebase.
    const walk = (dir: string): string[] =>
      readdirSync(join(__dirname, '..', dir)).flatMap((name) => {
        const rel = dir ? `${dir}/${name}` : name
        if (statSync(join(__dirname, '..', rel)).isDirectory()) return rel === 'adapters' ? [] : walk(rel)
        return rel.endsWith('.ts') && !rel.endsWith('.test.ts') && rel !== 'index.ts' ? [rel] : []
      })
    const offenders = walk('').filter((f) => /from ['"][^'"]*adapters\/firebase\//.test(read(f)))
    expect(offenders).toEqual([])
  })

  test('no kernel file outside adapters/ and index.ts names the Firestore store', () => {
    // Otherwise a SQLite host would still write to Firestore through it.
    const kernel = ['doc.ts', 'docs.ts', 'commit.ts', 'claim.ts', 'sitemap.ts', 'utilities.ts', 'blob-endpoint.ts',
      'auth/endpoint.ts', 'auth/authorize-endpoint.ts', 'install/endpoint.ts', 'install/installed.ts', 'render/store.ts']
    for (const f of kernel) {
      expect(`${f}: ${/from ['"][^'"]*(firestore-store|render-backend)['"]/.test(read(f))}`).toBe(`${f}: false`)
    }
  })
})
