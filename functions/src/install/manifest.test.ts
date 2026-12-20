/**
 * Manifest validation (tosijs-platform#5).
 *
 * The refusals are the content. A manifest is third-party input that becomes
 * collection config, schemas and access rules on someone else's host, so
 * "accepted a bad manifest" is the failure mode that matters — not "rejected a
 * good one".
 *
 * Two of these guard MEASURED defects in tosijs-schema 1.9.0 rather than
 * hypothetical ones; see the `$predicate` and `contains` tests, which assert the
 * upstream behaviour first so the reason cannot rot into folklore.
 *
 * Run: cd functions && bun test src/install/manifest.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { validate, unenforcedKeywords, type ErrorHandler } from 'tosijs-schema'

/** Named so eslint's no-empty-function rule has something to hold onto. */
const ignoreErrors: ErrorHandler = () => undefined

import {
  validateManifest,
  assertSafeSchema,
  validateVisibility,
  unenforcedCapabilities,
  supersededCapabilities,
  ENFORCED_CAPABILITY_KINDS,
  type Manifest,
} from './manifest'
import { ROLES } from '../collections/roles'

const KNOWN_ROLES = Object.values(ROLES)
const opts = {
  unenforced: (s: Record<string, unknown>) =>
    unenforcedKeywords(s as never) as string[],
  knownRoles: KNOWN_ROLES,
}

const ok = (over: Partial<Manifest> = {}): Manifest => ({
  manifest: 1,
  name: 'virta',
  version: '0.1.0',
  collections: {
    'virta:task': {
      schema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
      access: [{ role: ROLES.admin, read: 'ALL', write: 'ALL', list: 'ALL' }],
    },
  },
  ...over,
})

const messages = (errs: Error[]) => errs.map((e) => e.message).join('\n')

describe('a well-formed manifest passes', () => {
  test('no problems', () => {
    expect(validateManifest(ok(), opts)).toEqual([])
  })
})

describe('format version is checked FIRST', () => {
  test('an unknown version refuses outright, with ONE error', () => {
    // Every other check assumes the v1 shape. Reporting a pile of shape errors
    // for a v2 manifest would be noise pointing at the wrong problem.
    const errs = validateManifest({ ...ok(), manifest: 2 }, opts)
    expect(errs).toHaveLength(1)
    expect(messages(errs)).toContain('unsupported manifest version')
  })

  test('a missing version refuses', () => {
    expect(validateManifest({ name: 'virta' }, opts)).toHaveLength(1)
  })
})

describe('`functions` is REFUSED, not ignored (code is `procedures`, D30)', () => {
  test('presence is a hard failure that names procedures', () => {
    // Silently dropping the executable half of a manifest and reporting success
    // is the worst available outcome.
    const errs = validateManifest({ ...ok(), functions: {} } as never, opts)
    expect(messages(errs)).toContain('"functions" is not supported')
    expect(messages(errs)).toContain('"procedures"')
  })
})

describe('namespace gate', () => {
  test('a manifest may not declare a platform collection', () => {
    const errs = validateManifest(
      ok({ collections: { role: ok().collections['virta:task'] } as never }),
      opts
    )
    expect(messages(errs)).toContain('platform collection')
  })

  test('a manifest may not declare another namespace', () => {
    const errs = validateManifest(
      ok({ collections: { 'blog:post': ok().collections['virta:task'] } as never }),
      opts
    )
    expect(messages(errs)).toContain('belongs to "blog"')
  })

  test('an invalid manifest name is reported', () => {
    expect(messages(validateManifest(ok({ name: 'Virta' }), opts))).toContain(
      '"name" must be a valid namespace'
    )
  })
})

describe('schema safety — measured tosijs-schema defects', () => {
  test('UPSTREAM: $predicate with no evaluator accepts anything', () => {
    // Asserted first so the refusal below has a visible reason. If this ever
    // starts failing, upstream fixed it and the by-name refusal can be revisited.
    expect(validate('literally anything', { type: 'string', $predicate: 'nope' } as never, ignoreErrors)).toBe(true)
  })

  test('UPSTREAM: $predicate is INVISIBLE to unenforcedKeywords', () => {
    // Which is why it needs its own check — the generic gate cannot see it.
    expect(unenforcedKeywords({ type: 'string', $predicate: 'nope' } as never)).toEqual([])
  })

  test('$predicate is refused by name, at any depth', () => {
    const nested = {
      type: 'object',
      properties: { a: { type: 'object', properties: { b: { $predicate: 'x' } } } },
    }
    const errs = assertSafeSchema(nested, 'schema', opts.unenforced)
    expect(messages(errs)).toContain('"$predicate" is not allowed')
  })

  test('UPSTREAM: `contains` is accepted but NOT enforced', () => {
    const s = {
      type: 'object',
      properties: { tags: { type: 'array', contains: { const: 'public' } } },
    }
    // A document that plainly violates it passes.
    expect(validate({ tags: ['nope'] }, s as never, { onError: ignoreErrors, strict: true })).toBe(true)
    // …but the keyword IS reported as ignored, so the gate can catch it.
    expect(unenforcedKeywords(s as never)).toContain('root.properties.tags.contains')
  })

  test('a schema using an ignored keyword is refused', () => {
    const errs = assertSafeSchema(
      {
        type: 'object',
        properties: { tags: { type: 'array', contains: { const: 'public' } } },
      },
      'schema',
      opts.unenforced
    )
    expect(messages(errs)).toContain('IGNORES')
  })

  test('projection and accept schemas are checked too, not just the stored one', () => {
    const errs = validateManifest(
      ok({
        collections: {
          'virta:task': {
            schema: { type: 'object', properties: { t: { type: 'string' } } },
            access: [
              {
                role: ROLES.author,
                read: { project: { type: 'object', properties: { t: { $predicate: 'x' } } } },
              },
            ],
          },
        },
      }),
      opts
    )
    expect(messages(errs)).toContain('$predicate')
  })
})

describe('unique constraints', () => {
  test('one field is fine', () => {
    expect(
      validateManifest(
        ok({
          collections: {
            'virta:task': { ...ok().collections['virta:task'], unique: ['slug'] },
          },
        }),
        opts
      )
    ).toEqual([])
  })

  test('several fields are each unique ON THEIR OWN — no composite index needed', () => {
    // The pipeline checks one field at a time with a single-field equality
    // query. The old refusal read this as a composite constraint, which it is
    // not — and it kept `post` (unique title AND path) out of data (D19).
    const errs = validateManifest(
      ok({
        collections: {
          'virta:task': {
            ...ok().collections['virta:task'],
            unique: ['a', 'b'],
          },
        },
      }),
      opts
    )
    expect(errs).toEqual([])
  })
})

describe('access rules', () => {
  test('access must be an ARRAY, because order must not matter', () => {
    const errs = validateManifest(
      ok({
        collections: {
          'virta:task': {
            schema: { type: 'object' },
            access: { [ROLES.admin]: { read: 'ALL' } } as never,
          },
        },
      }),
      opts
    )
    expect(messages(errs)).toContain('must be an ARRAY')
  })

  test('a manifest may not invent a role', () => {
    const errs = validateManifest(
      ok({
        collections: {
          'virta:task': {
            schema: { type: 'object' },
            access: [{ role: 'virta-admin', read: 'ALL' }],
          },
        },
      }),
      opts
    )
    expect(messages(errs)).toContain('not a role this host defines')
  })

  test('usesRoles may not invent one either', () => {
    const errs = validateManifest(ok({ usesRoles: ['superuser'] }), opts)
    expect(messages(errs)).toContain('never create principals')
  })

  test('a restricted write must say what it accepts', () => {
    const errs = validateManifest(
      ok({
        collections: {
          'virta:task': {
            schema: { type: 'object' },
            access: [{ role: ROLES.author, write: { visible: { field: 'owner', op: 'eq', value: 'x' } } as never }],
          },
        },
      }),
      opts
    )
    expect(messages(errs)).toContain('must declare "accept"')
  })
})

describe('visibility predicates', () => {
  test('the closed vocabulary is accepted', () => {
    expect(validateVisibility({ field: 'tags', op: 'includes', value: 'public' }, 'v')).toEqual([])
    expect(validateVisibility({ field: 'date', op: 'nonEmpty' }, 'v')).toEqual([])
  })

  test('all/any nest', () => {
    expect(
      validateVisibility(
        { all: [{ field: 'tags', op: 'includes', value: 'public' }, { field: 'date', op: 'nonEmpty' }] },
        'v'
      )
    ).toEqual([])
  })

  test('an unknown op is refused rather than ignored', () => {
    // An ignored predicate is a grant, so an unknown op must never be skipped.
    expect(messages(validateVisibility({ field: 'x', op: 'matches' }, 'v'))).toContain('unknown op')
  })

  test('an empty all/any is refused', () => {
    // `all: []` is vacuously true — i.e. visible to everyone.
    expect(messages(validateVisibility({ all: [] }, 'v'))).toContain('non-empty')
  })
})

describe('a principal operand compares a row to the caller (#4449)', () => {
  const text = messages

  test('uid with eq or includes is accepted, alone or nested', () => {
    expect(validateVisibility({ field: 'owner', op: 'eq', principal: 'uid' }, 'v')).toEqual([])
    expect(validateVisibility({ field: 'readers', op: 'includes', principal: 'uid' }, 'v')).toEqual([])
    expect(
      validateVisibility(
        { any: [{ field: 'restricted', op: 'absent' }, { field: 'readers', op: 'includes', principal: 'uid' }] },
        'v'
      )
    ).toEqual([])
  })

  test('a principal attribute is attr.<name>, a name a role document can hold (#4868)', () => {
    expect(validateVisibility({ field: 'org', op: 'eq', principal: 'attr.org' }, 'v')).toEqual([])
    expect(validateVisibility({ field: 'teams', op: 'includes', principal: 'attr.team_2' }, 'v')).toEqual([])
    for (const bad of ['', 'attr.', 'attr.Org', 'attr.1org', 'attr.org.unit', `attr.${'a'.repeat(33)}`, 'attr', 'org']) {
      expect([bad, text(validateVisibility({ field: 'org', op: 'eq', principal: bad }, 'v'))]).toEqual([bad, expect.stringContaining('unknown principal')])
    }
  })

  test('value and principal together are ambiguous, so refused', () => {
    expect(text(validateVisibility({ field: 'owner', op: 'eq', value: 'x', principal: 'uid' }, 'v'))).toContain('not both')
  })

  test('only eq and includes take a principal: no ordering, emptiness or negation of "you"', () => {
    for (const op of ['neq', 'lte', 'gte']) {
      expect(text(validateVisibility({ field: 'owner', op, principal: 'uid' }, 'v'))).toContain('cannot take a principal')
    }
    for (const op of ['nonEmpty', 'absent']) {
      expect(text(validateVisibility({ field: 'owner', op, principal: 'uid' }, 'v'))).toContain('takes no value or principal')
    }
  })

  test('a whole manifest carrying one validates, on read, list and a restricted write', () => {
    const own = { visible: { field: 'owner', op: 'eq', principal: 'uid' } }
    const m = ok({
      collections: {
        'virta:library': {
          schema: { type: 'object' },
          access: [{ role: 'public', read: own, list: own, write: { ...own, accept: { type: 'object' } } }],
        },
      },
    } as never)
    expect(validateManifest(m, opts)).toEqual([])
  })
})

describe('a visibility rule that would fail OPEN is refused (0.4.0+ review of #4449)', () => {
  test('a misspelled key is refused, not ignored', () => {
    // `principle` compiled to `owner === undefined`: every row without an owner, to anyone.
    expect(messages(validateVisibility({ field: 'owner', op: 'eq', principle: 'uid' }, 'v'))).toContain('unknown key "principle"')
    expect(messages(validateVisibility({ field: 'tags', op: 'includes', value: 'public', vlaue: 'x' }, 'v'))).toContain('unknown key')
  })

  test('a comparison with nothing to compare to is refused', () => {
    for (const op of ['eq', 'neq', 'includes', 'lte', 'gte']) {
      expect(messages(validateVisibility({ field: 'owner', op }, 'v'))).toContain('needs a "value" or a "principal"')
    }
  })

  test('a value is a scalar', () => {
    expect(messages(validateVisibility({ field: 'x', op: 'eq', value: null }, 'v'))).toContain('string, number or boolean')
    expect(messages(validateVisibility({ field: 'x', op: 'eq', value: ['a'] }, 'v'))).toContain('string, number or boolean')
    expect(validateVisibility({ field: 'x', op: 'eq', value: false }, 'v')).toEqual([])
    expect(validateVisibility({ field: 'x', op: 'lte', value: 0 }, 'v')).toEqual([])
  })

  test('nonEmpty and absent test the field alone', () => {
    expect(messages(validateVisibility({ field: 'date', op: 'nonEmpty', value: 'x' }, 'v'))).toContain('takes no value')
    expect(validateVisibility({ field: 'date', op: 'absent' }, 'v')).toEqual([])
  })
})

describe('the validator reports EVERY problem, not just the first', () => {
  test('a manifest with several mistakes yields several errors', () => {
    const errs = validateManifest(
      ok({
        name: 'virta',
        version: 'not-semver',
        collections: {
          role: { schema: { type: 'object' }, access: [{ role: 'nope', read: 'ALL' }] },
        },
      }),
      opts
    )
    // version + platform-collection + unknown-role, at least.
    expect(errs.length).toBeGreaterThanOrEqual(3)
  })
})

describe('a blob CAPABILITY is superseded by storage areas', () => {
  test('still accepted (manifests declared it ahead of time), but reported with the replacement', () => {
    const m = ok({ capabilities: { 'virta:files': { kind: 'blob', maxBytes: 10 }, 'virta:mail': { kind: 'email' } } } as never)
    expect(validateManifest(m, opts)).toEqual([])
    const s = supersededCapabilities(m)
    expect(s.map((x) => x.capability)).toEqual(['virta:files'])
    expect(s[0].use).toContain('blob: {maxBytes')
  })
  test('nothing to say → empty', () => {
    expect(supersededCapabilities(ok())).toEqual([])
  })
})

describe('capabilities — the shape settled 2026-09-19 (#11)', () => {
  const cap = (capabilities: unknown) =>
    validateManifest(ok({ capabilities } as never), opts).map((e) => e.message)

  test('an ARRAY is refused with the reason, not silently accepted', () => {
    // The old shape. An array carries no identity, so an upgrade that
    // reordered it looked like a change and one that renamed a capability
    // looked like none.
    expect(cap([{ kind: 'blob' }]).join()).toContain('keyed by name')
  })

  test('an unrecognised kind is refused', () => {
    // Closed vocabulary, like DERIVE_OPS: a kind nothing can enforce must not
    // be granted. "Granted but unenforceable" is strictly worse than refused.
    expect(cap({ 'virta:x': { kind: 'mine-bitcoin' } }).join()).toContain(
      'not a capability this host recognises'
    )
  })

  test('a recognised kind passes', () => {
    expect(cap({ 'virta:files': { kind: 'blob', maxBytes: 10 } })).toEqual([])
  })

  test('it must be NAMESPACED, like a collection', () => {
    expect(cap({ notify: { kind: 'email' } }).join()).toContain('un-namespaced')
    expect(cap({ 'other:notify': { kind: 'email' } }).join()).toContain(
      'belongs to "other"'
    )
  })

  test('NO access is legal — it means nobody, which is the default', () => {
    // Declared, inert, safe. The upgrade that later adds a rule re-triggers
    // approval because the declaration changed.
    expect(cap({ 'virta:files': { kind: 'blob' } })).toEqual([])
  })

  test('a rule naming an unknown role is refused', () => {
    expect(
      cap({
        'virta:files': { kind: 'blob', access: [{ role: 'wizard', use: 'ALL' }] },
      }).join()
    ).toContain('not a role this host defines')
  })

  test('a rule that grants nothing is a mistake, not a deny', () => {
    // Silence would read as "I wrote a rule, so something is granted".
    expect(
      cap({
        'virta:files': { kind: 'blob', access: [{ role: 'admin' }] },
      }).join()
    ).toContain('use: required')
  })

  test('an argument constraint is validated like row visibility', () => {
    expect(
      cap({
        'virta:files': {
          kind: 'blob',
          access: [
            { role: 'admin', use: { visible: { field: 'bytes', op: 'nope' } } },
          ],
        },
      }).join()
    ).toContain('unknown op')
  })

  test('a CEILING is expressible — the point of lte/gte', () => {
    // Without these the vocabulary cannot express the most common capability
    // constraint, which would mean settling a shape already known to be wrong.
    expect(
      cap({
        'virta:files': {
          kind: 'blob',
          access: [
            {
              role: 'admin',
              use: { visible: { field: 'bytes', op: 'lte', value: 1000000 } },
            },
          ],
        },
      })
    ).toEqual([])
  })
})

describe('unenforcedCapabilities', () => {
  test('outbound in its read form, and the procedure kinds, are enforced; everything else says it is not', () => {
    // If this list grows, something began claiming to enforce a capability,
    // and the install response's `unenforced` list needs re-checking (#11).
    // appstore and entitlement (D30) are enforced by being the only things a
    // procedure holding them can do (procedures/atoms.ts).
    expect(ENFORCED_CAPABILITY_KINDS).toEqual(['outbound', 'appstore', 'entitlement'])
    expect(
      unenforcedCapabilities({
        manifest: 1,
        name: 'virta',
        version: '1.0.0',
        collections: {},
        capabilities: {
          'virta:files': { kind: 'blob' },
          'virta:notify': { kind: 'outbound', host: 'api.github.com' },
          'virta:feeds': { kind: 'outbound', accept: ['rss'], maxBytes: 1000, perHostPerMinute: 10 },
        },
      })
    ).toEqual(['virta:files', 'virta:notify'])
  })
})

describe('outbound in its read form (#4841)', () => {
  const cap = (declaration: Record<string, unknown>) =>
    validateManifest(ok({ capabilities: { 'virta:feeds': { kind: 'outbound', ...declaration } } } as never), opts).map((e) => e.message)
  const READ = { accept: ['rss', 'atom'], maxBytes: 15_000_000, perHostPerMinute: 120 }

  test('a complete declaration passes, and so does one without accept (inert, as before)', () => {
    expect(cap(READ)).toEqual([])
    expect(cap({ ...READ, host: 'feeds.example' })).toEqual([])
    expect(cap({ host: 'api.github.com' })).toEqual([])
  })

  test('once it says what it reads, every limit must be stated and in range', () => {
    expect(cap({ ...READ, accept: [] }).join()).toContain('.accept')
    expect(cap({ ...READ, accept: ['html'] }).join()).toContain('.accept')
    expect(cap({ ...READ, accept: ['rss', 'rss'] }).join()).toContain('.accept')
    expect(cap({ ...READ, maxBytes: undefined }).join()).toContain('.maxBytes')
    expect(cap({ ...READ, maxBytes: 50_000_000 }).join()).toContain('.maxBytes')
    expect(cap({ ...READ, maxBytes: 1.5 }).join()).toContain('.maxBytes')
    expect(cap({ ...READ, perHostPerMinute: 0 }).join()).toContain('.perHostPerMinute')
    expect(cap({ ...READ, perHostPerMinute: 10_000 }).join()).toContain('.perHostPerMinute')
    expect(cap({ ...READ, host: 'Feeds.Example' }).join()).toContain('.host')
    expect(cap({ ...READ, host: 'http://feeds.example' }).join()).toContain('.host')
  })

  test('once it says what it reads, the declaration is closed: a misspelt key is refused, not ignored', () => {
    expect(cap({ ...READ, hots: 'feeds.example' }).join()).toContain('.hots: not a field of an outbound read')
    expect(cap({ ...READ, refuses: { hosts: ['patreon.com'] } }).join()).toContain('.refuses: not a field')
    expect(cap({ host: 'api.github.com', whatever: 1 })).toEqual([])
  })

  test('refuse (#4872): lists of plain lowercase strings, nothing else', () => {
    expect(cap({ ...READ, refuse: { hosts: ['patreon.com'], queryNames: ['auth', 'access_token'], pathSegments: ['private'] } })).toEqual([])
    expect(cap({ ...READ, refuse: [] }).join()).toContain('.refuse:')
    expect(cap({ ...READ, refuse: { regex: ['.*'] } }).join()).toContain('.refuse.regex: not understood')
    expect(cap({ ...READ, refuse: { hosts: ['Patreon.com'] } }).join()).toContain('.refuse.hosts')
    expect(cap({ ...READ, refuse: { queryNames: ['a|b'] } }).join()).toContain('.refuse.queryNames')
    expect(cap({ ...READ, refuse: { pathSegments: ['a/b'] } }).join()).toContain('.refuse.pathSegments')
    expect(cap({ ...READ, refuse: { hosts: [] } }).join()).toContain('.refuse.hosts')
    expect(cap({ ...READ, refuse: { queryNames: ['x'.repeat(65)] } }).join()).toContain('.refuse.queryNames')
  })
})

describe('envelope.seq (#14)', () => {
  const env = (envelope: unknown) =>
    validateManifest(
      ok({
        collections: {
          'virta:event': {
            schema: { type: 'object' },
            envelope,
            access: [{ role: ROLES.author, read: 'ALL' }],
          },
        },
      } as never),
      opts
    ).map((e) => e.message)

  test('a boolean is accepted', () => {
    expect(env({ seq: true })).toEqual([])
    expect(env({ seq: false })).toEqual([])
  })

  test('a non-boolean is refused rather than coerced', () => {
    // `seq: "yes"` silently meaning false would leave a consumer replicating
    // a collection that assigns no sequence, which reads as "no new events".
    expect(env({ seq: 'yes' }).join()).toContain('must be true or false')
  })

  test('it composes with envelope.version', () => {
    expect(env({ seq: true, version: { bumpOn: ['x'] } })).toEqual([])
  })
})

describe('immutable (#25)', () => {
  const imm = (immutable: unknown) =>
    validateManifest(
      ok({
        collections: {
          'virta:event': {
            schema: { type: 'object' },
            immutable,
            envelope: { seq: true },
            access: [{ role: ROLES.author, read: 'ALL' }],
          },
        },
      } as never),
      opts
    ).map((e) => e.message)

  test('a boolean is accepted', () => {
    expect(imm(true)).toEqual([])
    expect(imm(false)).toEqual([])
  })

  test('a non-boolean is refused rather than coerced', () => {
    // `"yes"` read as false would leave a consumer believing its log is
    // append-only while every writer can rewrite it.
    expect(imm('yes').join()).toContain('immutable: must be true or false')
  })
})

describe('the "system" namespace is reserved (M2)', () => {
  test('a manifest named system declaring system:claim is refused', () => {
    const problems = validateManifest(
      ok({
        name: 'system',
        collections: {
          'system:claim': {
            schema: { type: 'object' },
            access: [{ role: ROLES.public, read: 'ALL', write: 'ALL' }],
          },
        },
      } as never),
      opts
    ).map((e) => e.message)
    expect(problems.join()).toContain('reserved')
  })

  test('so is a manifest merely NAMED system, with no collections', () => {
    const problems = validateManifest(
      ok({ name: 'system', collections: {} } as never),
      opts
    ).map((e) => e.message)
    expect(problems.join()).toContain('reserved namespace')
  })
})

describe('storage areas in a manifest (#1136)', () => {
  const area = (blob: unknown, schema?: unknown) =>
    validateManifest(
      ok({
        collections: {
          'virta:files': {
            ...(schema === undefined ? {} : { schema }),
            blob,
            access: [{ role: ROLES.author, read: 'ALL', write: 'ALL' }],
          },
        },
      } as never),
      opts
    ).map((e) => e.message)

  test('an area with limits and NO schema is valid — the metadata schema is the default', () => {
    expect(area({ maxBytes: 1000, contentTypes: ['image/*', 'audio/mpeg'] })).toEqual([])
  })
  test('maxBytes is required and positive: an unbounded store is a bill', () => {
    expect(area({}).join()).toContain('maxBytes')
    expect(area({ maxBytes: 0 }).join()).toContain('maxBytes')
    expect(area({ maxBytes: 1.5 }).join()).toContain('maxBytes')
  })
  test('content types must look like types or families; unknown keys are refused', () => {
    expect(area({ maxBytes: 1, contentTypes: ['png'] }).join()).toContain('contentTypes')
    expect(area({ maxBytes: 1, public: true }).join()).toContain('unknown key')
  })
  test('an ordinary collection still requires a schema', () => {
    const errs = validateManifest(
      ok({ collections: { 'virta:x': { access: [{ role: ROLES.author, read: 'ALL' }] } } } as never),
      opts
    ).map((e) => e.message)
    expect(errs.join()).toContain('schema: required')
  })
})

describe('derive ops take a closed set of keys (0.4.0 review D5)', () => {
  const withDerive = (derive: unknown[]) => {
    const m = ok()
    ;(m.collections['virta:task'] as Record<string, unknown>).derive = derive
    return messages(validateManifest(m, opts))
  }

  test('every op, well formed, installs', () => {
    expect(
      withDerive([
        { op: 'slug', to: 'path', from: 'title', when: 'absent' },
        { op: 'shortId', to: 'code', length: 6 },
        { op: 'now', to: 'at' },
        { op: 'principal', to: 'author', field: 'name', required: true },
        { op: 'constant', to: 'kind', value: 'task' },
      ])
    ).toBe('')
  })

  test('a misspelled key is refused, not ignored', () => {
    const got = withDerive([{ op: 'principal', to: 'author', field: 'name', requried: true }])
    expect(got).toContain('derive[0].requried: "principal" takes no "requried"')
  })

  test("a key's value must be one it can mean", () => {
    const got = withDerive([
      { op: 'principal', to: 'author', field: 'email' },
      { op: 'principal', to: 'author', field: 'name', required: 'yes' },
      { op: 'slug', to: 'path', from: 'title', when: 'sometimes' },
      { op: 'shortId', to: 'code', length: 0 },
      { op: 'constant', to: 'kind', value: { nested: true } },
    ])
    expect(got).toContain('derive[0].field: must be "uid", "name", "roleId" or "person"')
    expect(got).toContain('derive[1].required: must be true or false')
    expect(got).toContain('derive[2].when: must be "absent" or "always"')
    expect(got).toContain('derive[3].length: must be a whole number from 1 to 64')
    expect(got).toContain('derive[4].value: must be a string, number or boolean')
  })

  test('what an op needs is required', () => {
    const got = withDerive([{ op: 'slug', to: 'path' }, { op: 'principal', field: 'uid' }, { op: 'constant', to: 'x' }])
    expect(got).toContain('derive[0].from: "slug" needs it')
    expect(got).toContain('derive[1].to: "principal" needs it')
    expect(got).toContain('derive[2].value: "constant" needs it')
  })

  test('an op may not write a field the endpoint owns (0.5.0 re-review)', () => {
    const got = withDerive([{ op: 'constant', to: '_by', value: 'x' }, { op: 'now', to: '_modified' }])
    expect(got).toContain('derive[0].to: must be a field name not starting with _')
    expect(got).toContain('derive[1].to: must be a field name not starting with _')
  })

  test('an unknown op, or not an object, is still refused', () => {
    expect(withDerive([{ op: 'uppercase', to: 'x' }])).toContain('unknown op "uppercase"')
    expect(withDerive(['slug'])).toContain('derive[0]: must be an object')
  })
})

describe('a grant is closed at every level: rule, grant, node, leaf (0.5.0 review B2)', () => {
  const pub = { field: 'tags', op: 'includes', value: 'public' }
  const mine = { field: 'owner', op: 'eq', principal: 'uid' }
  const accept = { type: 'object' }
  const withRule = (rule: Record<string, unknown>) => {
    const m = ok()
    ;(m.collections['virta:task'] as Record<string, unknown>).access = [{ role: ROLES.public, ...rule }]
    return messages(validateManifest(m, opts))
  }

  test('a restricted write needs visible: accept alone is refused', () => {
    expect(withRule({ write: { accept } })).toContain('a restricted write must declare "visible"')
    expect(withRule({ write: { visible: mine } })).toContain('a restricted write must declare "accept"')
    expect(withRule({ write: { visible: mine, accept } })).toBe('')
  })

  test('a misspelled or misplaced grant key is refused, on read, list and write', () => {
    for (const method of ['read', 'list', 'write'] as const) {
      for (const stray of [{ visble: mine }, { principal: 'uid' }, { visibility: mine }]) {
        const grant = method === 'write' ? { visible: mine, accept, ...stray } : { ...stray }
        expect(withRule({ [method]: grant })).toMatch(new RegExp(`access\\[0\\]\\.${method}: unknown key`))
      }
    }
    expect(withRule({ write: { visible: mine, accept, project: accept } })).toContain('a write grant takes visible and accept')
    expect(withRule({ read: { visible: pub, accept } })).toContain('a read grant takes visible and project')
  })

  test('a rule with a key that is not a method is refused', () => {
    expect(withRule({ rad: 'ALL' })).toContain('access[0]: unknown key "rad"')
  })

  test('a schema visibility arm is refused: it was never evaluated', () => {
    expect(withRule({ read: { visible: { schema: { properties: { secret: { enum: [false] } } } } } })).toContain(
      'a "schema" visibility rule is not supported'
    )
  })

  test('a combinator node carries its one key alone', () => {
    for (const visible of [{ all: [pub], ...mine }, { all: [pub], any: [mine] }, { any: [pub], alll: [mine] }]) {
      expect(withRule({ read: { visible } })).toContain('an "all" or "any" node takes that one key alone')
    }
    expect(withRule({ read: { visible: { all: [pub, { any: [mine] }] } } })).toBe('')
  })

  test('every node and grant kind, with a key outside its set, is refused', () => {
    const STRAY = { zzz: 1 }
    const nodes: Record<string, unknown> = {
      leaf: { ...pub, ...STRAY },
      principalLeaf: { ...mine, ...STRAY },
      all: { all: [pub], ...STRAY },
      any: { any: [pub], ...STRAY },
      nestedLeaf: { all: [{ any: [{ ...pub, ...STRAY }] }] },
    }
    for (const [kind, visible] of Object.entries(nodes)) {
      for (const method of ['read', 'list', 'write'] as const) {
        const grant = method === 'write' ? { visible, accept } : { visible }
        expect({ kind, method, refused: withRule({ [method]: grant }) !== '' }).toEqual({ kind, method, refused: true })
      }
    }
    for (const method of ['read', 'list', 'write'] as const) {
      const grant = method === 'write' ? { visible: pub, accept, ...STRAY } : { visible: pub, ...STRAY }
      expect({ method, refused: withRule({ [method]: grant }) !== '' }).toEqual({ method, refused: true })
    }
  })
})

describe('a field the host does not know is refused, never ignored (0.8.0 review F4)', () => {
  const base = { manifest: 1, name: 'shop', version: '1.0.0', collections: { 'shop:library': { schema: { type: 'object' }, access: [] } } }
  const problems = (m: unknown) => validateManifest(m, opts).map(String).join('\n')
  test('a misspelled collection field: acount would have installed, and deletion would never remove those rows', () => {
    const p = problems({ ...base, collections: { 'shop:library': { schema: { type: 'object' }, access: [], acount: 'owner' } } })
    expect(p).toContain('shop:library')
    expect(p).toContain('acount: not a collection field')
  })
  test('a misspelled top-level field: preview for previews', () => {
    expect(problems({ ...base, preview: { '/play': { procedure: 'shop:p' } } })).toContain('"preview" is not a manifest field')
  })
  test('what installs today still installs: the blog and the asset manager', async () => {
    const { readFileSync } = await import('fs')
    for (const f of ['../manifests/blog.json', '../extensions/assets/manifest.json']) {
      const m = JSON.parse(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'))
      expect(problems(m)).not.toContain('refused rather than ignored')
    }
  })
})

test("a capability's access rule takes role and use, and use takes visible and project: anything else is refused (0.8.0 re-review m3)", () => {
  const withRule = (rule: unknown) => ({
    manifest: 1, name: 'shop', version: '1.0.0', collections: {},
    capabilities: { 'shop:feeds': { kind: 'outbound', accept: ['rss'], maxBytes: 1000, perHostPerMinute: 10, access: [rule] } },
  })
  const problems = (m: unknown) => validateManifest(m, opts).map(String).join('\n')
  expect(problems(withRule({ role: 'public', use: 'ALL' }))).not.toContain('access[0]')
  // The condition beside use, not in it: installed as "anyone may use it".
  expect(problems(withRule({ role: 'public', use: 'ALL', visible: { field: 'host', op: 'eq', value: 'x' } }))).toContain('access[0].visible: not a field')
  expect(problems(withRule({ role: 'public', use: { visble: {} } }))).toContain('access[0].use.visble: not a field of use')
})
