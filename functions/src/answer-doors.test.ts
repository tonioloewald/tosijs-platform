/**
 * Every answer the functions send is a door, and no door may tell a caller
 * more than D35 allows: no internal error passed on, no role named, no
 * setting named, no list of the roles somebody holds (#5070, the 0.8.2
 * review's m2).
 *
 * 0.8.2 fixed the disclosures one site at a time, and nothing enumerated
 * them, so an old wording could come back with the suite green. This reads
 * every `fail(`, `.json(` and `.send(` in the functions' source (comments and
 * tests left out), and the helpers in ANSWER_HELPERS that build an answer
 * another site sends, and refuses, in the call's own text:
 *
 *   - error:   a caught error passed on: `e.message`, `(e as Error).message`,
 *              `String(err)`, `JSON.stringify(e)`, `${e}`, or the caught value
 *              itself, for `e`/`err`/`error`, every name a `catch (…)` in the
 *              file binds, and every variable made from one;
 *   - passed:  any other `.message` or `.reason` carried in from elsewhere,
 *              which someone must show is a fixed sentence or the caller's own;
 *   - role:    a role's name in a string literal, or a `ROLES.` value;
 *   - setting: an environment-variable-shaped name, a secret's set-up command
 *              or a `.env` file in a string literal, or `process.env`;
 *   - held:    a caller's whole record (it carries the role document, with its
 *              holders and their contacts), or a role list rendered.
 *
 * A site that may do one of these is listed in SANCTIONED with why.
 * Each entry must still match something, so a fixed site takes its entry
 * with it. A site only a signed-in caller can reach says so, and its file is
 * one of ONE_ANSWER_DOORS, which give an unsigned caller one answer whatever
 * failed (#5064, #5065). A site only a trusted caller can reach says so, and
 * its file calls `isTrusted` (D35, #5069).
 *
 * What it can't see: a message built into a variable from something other
 * than a caught error and sent later, or a sentence that describes the rules
 * in plain words. That is what the exact-body tests are for (#5070's second
 * half, in each endpoint's own test file).
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'

import { ROLES } from './collections/roles'

const ROOT = resolve(import.meta.dir, '..')

type Rule = 'error' | 'passed' | 'role' | 'setting' | 'held'

interface Finding {
  file: string
  line: number
  rule: Rule
  call: string
}

interface Sanction {
  file: string
  rule: Rule
  /** A substring of the call's text (whitespace collapsed). */
  match: string
  why: string
}

/** Cards that remove an entry when they land. */
/** Reaches a signed-in caller only: the file calls oneAnswerIfUnsigned first (ONE_ANSWER_DOORS). */
const ONE_ANSWER = "a signed-in caller's only: an unsigned caller's every failure is the endpoint's one answer (oneAnswerIfUnsigned, #5064, #5065)"
/** Reaches a trusted caller only (D35, #5069): the file decides with isTrusted, which says no to everyone until #5030. */
const TRUSTED = "a trusted caller's only (isTrusted: a role holder signed in with 2FA or better, nobody until #5030); anyone else gets the ordinary answer"

const SANCTIONED: Sanction[] = [
  // --- Detail for a trusted caller (D35's amendment, #5069). ---
  { file: 'src/doc.ts', rule: 'passed', match: 'canonicalPath.message', why: `the path check's own refusal; anyone else gets 'not found' (opaqueError) (${TRUSTED})` },
  { file: 'src/doc.ts', rule: 'passed', match: 'filtered.message', why: `the access rule's own refusal; anyone else gets 'not found' (opaqueError) (${TRUSTED})` },
  { file: 'src/esm.ts', rule: 'passed', match: 'result.reason', why: `getDoc's refusal: 'not found' and a 404, or the rule's own words (opaqueError in doc.ts, ${TRUSTED})` },
  { file: 'src/gen.ts', rule: 'setting', match: 'functions:secrets:set', why: `the secret the host lacks and the command that sets it; anyone else gets GENERATION_FAILED (${TRUSTED})` },
  { file: 'src/gen.ts', rule: 'error', match: 'Generation failed: ${detail}', why: `the model provider's error; anyone else gets GENERATION_FAILED (${TRUSTED})` },

  { file: 'src/outbound.ts', rule: 'error', match: "e.message", why: `an EgressRefused's sentence, for a procedure's feedItem; /outbound answers a 403 or a 413 with outboundRefusal's own sentence instead (#5065)` },
  { file: 'src/outbound.ts', rule: 'passed', match: 'told.message', why: `outboundRefusal's: its own sentence for a rule's refusal, else what the feed or its server did (${ONE_ANSWER})` },
  { file: 'src/blob-endpoint.ts', rule: 'passed', match: 'result.message', why: `blob.ts's refusals: forbidden is 'not found' (a 403 only to a trusted caller, blob-handler's deps.isTrusted); the rest reach only a caller the area admits, checked first, and say what to fix in its own upload (${ONE_ANSWER})` },
  { file: 'src/doc.ts', rule: 'passed', match: 'refusal.message', why: `the write pipeline's refusal: what to fix in the caller's own document, which D35 allows a signed-in caller; an unsigned one gets the one 404 (${ONE_ANSWER}; the relaxation is #5066)` },
  { file: 'src/doc.ts', rule: 'passed', match: 'outcome.message', why: `the write pipeline's refusal, as above (${ONE_ANSWER})` },
  { file: 'src/docs.ts', rule: 'passed', match: 'refusal.message', why: `a batch's write refusal, as /doc's (${ONE_ANSWER})` },
  { file: 'src/docs.ts', rule: 'passed', match: 'checked.message', why: `modifiedAfterQuery's two fixed sentences about the caller's own query parameter (collections/list.ts) (${ONE_ANSWER})` },

  // --- Safe: a fixed sentence, or the caller's own information. ---
  { file: 'src/doc.ts', rule: 'held', match: 'opaqueError(userRoles', why: 'userRoles only decides the status and whether the reason shows; it is not in the answer' },
  { file: 'src/doc.ts', rule: 'error', match: 'refusalMessage(e', why: "refusalMessage maps a size refusal to a fixed sentence naming the limit and, when the caller sent it, the caller's own field (document-size.ts); Firestore's words go to the log" },
  { file: 'src/cached-query.ts', rule: 'error', match: 'bodyReadFailure(e', why: 'bodyReadFailure logs the error and answers one of two fixed sentences (cached-query.test.ts)' },
  { file: 'src/cached-query.ts', rule: 'passed', match: 'failed.message', why: 'fetchFailure logs the reason and answers one of two fixed sentences (cached-query.test.ts)' },
  { file: 'src/claim.ts', rule: 'role', match: 'admin credentials', why: "the Firebase Admin SDK's credentials, not the admin role" },
  { file: 'src/claim.ts', rule: 'role', match: 'granted: ROLES.configurator', why: "the claimant's own new role: a caller's own information, which D35 allows (#5069 listed it before the owner's decision)" },
  { file: 'src/install/endpoint.ts', rule: 'passed', match: "outcome.reason === 'too-large'", why: 'the reason only picks between two fixed sentences' },
  { file: 'src/install/endpoint.ts', rule: 'passed', match: "'bad-request', reason.message", why: "reasonOf's fixed sentence about the decider's own reason field" },
  { file: 'src/install/endpoint.ts', rule: 'passed', match: 'r.message', why: "runInstall's fixed sentences, with the configurator's own manifest problems in extra" },
  { file: 'src/install/endpoint.ts', rule: 'passed', match: 'result.message', why: 'runInstall, as above' },
  { file: 'src/install/endpoint.ts', rule: 'error', match: "'conflict', e.message", why: "a ManifestConflict says the configurator's own manifest version is already on file with different content (install-store.ts)" },
  { file: 'src/auth/authorize-endpoint.ts', rule: 'passed', match: 'decision.reason', why: 'approveRequest says unknown, expired or already-decided, about the request the signed-in approver is approving' },
  { file: 'src/room-endpoint.ts', rule: 'passed', match: 'result.message', why: "rooms.ts's fixed refusals about the caller's own room: it is full, only its creator closes it, a limit it can meet" },
  { file: 'src/adapters/bun/rooms-host.ts', rule: 'passed', match: 'guest.message', why: "guests.issue's one fixed sentence about the name the caller chose (guest-identity.ts)" },
  { file: 'src/adapters/local/dev-login.ts', rule: 'error', match: 'escape(e)', why: 'the dev sign-in page, mounted only on a host with dev identities, shows the developer at the keyboard their own local failure' },
]

// ---------------------------------------------------------------------------
// A small lexer: which characters are code, which are inside a string
// literal, and where the comments are. Good enough for this source (it is
// tested below on the shapes that matter), not a TypeScript parser.

const CODE = 0
const LITERAL = 1
const COMMENT = 2

function classify(src: string): Uint8Array {
  const kind = new Uint8Array(src.length)
  // A stack of contexts: 'code' frames count braces so a template's `${…}`
  // knows where it ends.
  const stack: Array<{ mode: 'code'; braces: number } | { mode: 'tpl' }> = [{ mode: 'code', braces: 0 }]
  let lastSignificant = '' // the last non-space code character, to tell a regex from a division
  let i = 0
  while (i < src.length) {
    const top = stack[stack.length - 1]
    const c = src[i]
    const next = src[i + 1]
    if (top.mode === 'tpl') {
      if (c === '\\') {
        kind[i] = kind[i + 1] = LITERAL
        i += 2
      } else if (c === '`') {
        kind[i] = LITERAL
        stack.pop()
        lastSignificant = '`'
        i++
      } else if (c === '$' && next === '{') {
        kind[i] = kind[i + 1] = CODE
        stack.push({ mode: 'code', braces: 0 })
        lastSignificant = '{'
        i += 2
      } else {
        kind[i] = LITERAL
        i++
      }
      continue
    }
    // code
    if (c === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') kind[i++] = COMMENT
      continue
    }
    if (c === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end < 0 ? src.length : end + 2
      while (i < stop) kind[i++] = COMMENT
      continue
    }
    if (c === "'" || c === '"') {
      kind[i++] = LITERAL
      while (i < src.length && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') kind[i++] = LITERAL
        kind[i++] = LITERAL
      }
      if (i < src.length) kind[i++] = LITERAL
      lastSignificant = c
      continue
    }
    if (c === '`') {
      kind[i++] = LITERAL
      stack.push({ mode: 'tpl' })
      continue
    }
    if (c === '/' && (lastSignificant === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(lastSignificant) || /\b(return|typeof|case|in|of)$/.test(src.slice(Math.max(0, i - 8), i).trimEnd()))) {
      // A regex literal: its text is pattern, not prose, so count it as code
      // that no rule reads (marking it COMMENT keeps it out of both views).
      let inClass = false
      kind[i++] = COMMENT
      while (i < src.length && src[i] !== '\n') {
        const r = src[i]
        kind[i++] = COMMENT
        if (r === '\\') kind[i++] = COMMENT
        else if (r === '[') inClass = true
        else if (r === ']') inClass = false
        else if (r === '/' && !inClass) break
      }
      while (i < src.length && /[a-z]/.test(src[i])) kind[i++] = COMMENT
      lastSignificant = ')'
      continue
    }
    if (c === '{') top.braces++
    if (c === '}') {
      if (top.braces === 0 && stack.length > 1) {
        kind[i++] = CODE
        stack.pop()
        lastSignificant = '}'
        continue
      }
      top.braces--
    }
    kind[i] = CODE
    if (!/\s/.test(c)) lastSignificant = c
    i++
  }
  return kind
}

// ---------------------------------------------------------------------------
// The answer sites and the rules.

const ROLE_NAMES = Object.values(ROLES)
const ROLE_WORD = new RegExp(`\\b(${ROLE_NAMES.join('|')})s?\\b`, 'i')
/** An environment variable's name, a secret's set-up command, or a config file. */
const SETTING_WORD = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\bsecrets:set\b|\bfunctions:config\b|\.env\b/
/** A whole caller record (it carries the role document: its holders and their contacts), or a role list rendered. */
const HELD = /\b(?:userRoles|heldRoles|callerRoles|holders)\b|\broles\s*\.\s*(?:join|map)\b/
/** A message or reason carried in from elsewhere: someone must say why it is safe to pass on. */
const PASSED = /\b[A-Za-z_$][\w$]*\s*\??\.\s*(?:message|reason)\b/

/** `fail` is the errors module's only when the file imports it from there; several files have a local `fail` that collects problems. */
const IMPORTS_FAIL = /import\s*\{[^}]*\bfail\b[^}]*\}\s*from\s*['"][^'"]*\berrors(?:\.js)?['"]/

/**
 * Helpers that build an answer another site sends as-is, so their arguments
 * are the answer's text.
 */
const ANSWER_HELPERS: Array<{ file: string; name: string; why: string }> = [
  { file: 'src/doc.ts', name: 'opaqueError', why: "getDoc's refusal, which /doc and /esm send as-is" },
  { file: 'src/outbound.ts', name: 'refusal', why: "readThroughCapability's refusal, which /outbound sends as-is" },
  { file: 'src/gen.ts', name: 'unavailable', why: 'what the host lacks, which /gen sends a trusted caller as-is' },
]

/**
 * Endpoints whose unsigned callers get one answer for every failure (D35):
 * each must call `oneAnswerIfUnsigned` before it answers anything but a
 * preflight or a 429. A sanction citing ONE_ANSWER leans on this.
 */
const ONE_ANSWER_DOORS = ['src/doc.ts', 'src/docs.ts', 'src/blob-endpoint.ts', 'src/outbound.ts', 'src/procedures/run-endpoint.ts', 'src/signin.ts']

export function findAnswers(file: string, src: string): Finding[] {
  const kind = classify(src)
  const view = (want: number, from: number, to: number) => {
    let out = ''
    for (let k = from; k < to; k++) out += kind[k] === want ? src[k] : src[k] === '\n' ? '\n' : ' '
    return out
  }
  const code = view(CODE, 0, src.length)
  // A caught error, by its usual names, by what each `catch (…)` binds, and by
  // any variable made from one (`const detail = e.message`).
  const caught = new Set(['e', 'err', 'error'])
  for (const m of code.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][\w$]*)/g)) caught.add(m[1])
  // What carries an error's text: its message or stack, String(it), ${it}.
  // An answer also may not carry the error itself (`[(,:] e [,)}]`), but a
  // variable is only tainted by the text, or by being a plain copy: a
  // callback's `(path, message) =>` is not a use of the error.
  const errorPattern = (bare: boolean) => {
    const names = [...caught].join('|')
    const text = [
      `\\b(?:${names})\\s*\\??\\.\\s*(?:message|stack|toString)\\b`, // e.message, e?.stack, e.toString()
      `\\(\\s*(?:${names})\\s+as\\s+[^)]*\\)\\s*\\??\\.\\s*(?:message|stack)\\b`, // (e as Error).message
      `\\b(?:String|JSON\\.stringify)\\(\\s*(?:${names})\\s*[,)]`, // String(e), JSON.stringify(e)
      `\\$\\{\\s*(?:${names})\\s*\\}`, // \`${e}\`
    ].join('|')
    return new RegExp(bare ? `${text}|[(,:]\\s*(?:${names})\\s*[,)}]` : `${text}|^\\s*(?:${names})\\s*$`)
  }
  for (let grew = true; grew; ) {
    grew = false
    const TAINT = errorPattern(false)
    for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=([^;\n]*)/g)) {
      if (!caught.has(m[1]) && TAINT.test(m[2])) {
        caught.add(m[1])
        grew = true
      }
    }
  }
  const ERROR = errorPattern(true)

  const helpers = ANSWER_HELPERS.filter((h) => h.file === file).map((h) => `(?<![\\w$.])${h.name}\\(`)
  const starts = ['\\.json\\(', '\\.send\\(', ...helpers]
  if (IMPORTS_FAIL.test(src)) starts.push('(?<![\\w$.])fail\\(')
  const callStart = new RegExp(starts.join('|'), 'g')
  const findings: Finding[] = []
  for (const m of src.matchAll(callStart)) {
    const at = m.index ?? 0
    const open = at + m[0].length - 1
    if (kind[at] !== CODE) continue
    let depth = 0
    let close = open
    for (; close < src.length; close++) {
      if (kind[close] !== CODE) continue
      if (src[close] === '(') depth++
      else if (src[close] === ')' && --depth === 0) break
    }
    const args = code.slice(open + 1, close)
    const literal = view(LITERAL, open + 1, close)
    const line = src.slice(0, m.index).split('\n').length
    const call = src.slice(m.index, close + 1).replace(/\s+/g, ' ')
    const hit = (rule: Rule) => findings.push({ file, line, rule, call })
    if (ERROR.test(args)) hit('error')
    else if (PASSED.test(args)) hit('passed')
    if (ROLE_WORD.test(literal) || /\bROLES\s*\./.test(args)) hit('role')
    if (SETTING_WORD.test(literal) || /\bprocess\s*\.\s*env\b/.test(args)) hit('setting')
    if (HELD.test(args)) hit('held')
  }
  return findings
}

function sourceFiles(): string[] {
  return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'shared'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.isolated.ts') && !f.endsWith('.suite.ts'))
}

const sanctionFor = (f: Finding) => SANCTIONED.find((s) => s.file === f.file && s.rule === f.rule && f.call.includes(s.match))

describe('answer doors (D35, #5070)', () => {
  const all = sourceFiles().flatMap((file) => findAnswers(file, readFileSync(join(ROOT, file), 'utf8')))

  test('no answer passes on an error, names a role or a setting, or lists held roles, unless sanctioned', () => {
    expect(all.filter((f) => !sanctionFor(f)).map((f) => `${f.file}:${f.line} [${f.rule}] ${f.call.slice(0, 160)}`)).toEqual([])
  })

  test('every sanction still matches a site', () => {
    expect(SANCTIONED.filter((s) => !all.some((f) => sanctionFor(f) === s)).map((s) => `${s.file} [${s.rule}] ${s.match}`)).toEqual([])
  })

  // A lexer that lost step (an unclosed template, a regex taken for a
  // division) would swallow the rest of a file silently.
  test('it stays in step to the end of every file, and every answer helper still exists', () => {
    expect(all.length).toBeGreaterThan(0)
    let sites = 0
    for (const file of sourceFiles()) {
      const src = readFileSync(join(ROOT, file), 'utf8')
      sites += findAnswers(file, src + '\n;res.json(e.message)\n').length // one planted per file, always found
    }
    expect(sites).toBe(sourceFiles().length + all.length)
    for (const h of ANSWER_HELPERS) expect([h.file, readFileSync(join(ROOT, h.file), 'utf8').includes(`${h.name}(`)]).toEqual([h.file, true])
  })
  test("the one-answer doors still give an unsigned caller one answer (#5064, #5065)", () => {
    for (const file of ONE_ANSWER_DOORS) {
      expect([file, /\boneAnswerIfUnsigned\((?:res|response), (?:userRoles|who)\b/.test(readFileSync(join(ROOT, file), 'utf8'))]).toEqual([file, true])
    }
    for (const s of SANCTIONED.filter((s) => s.why.includes(ONE_ANSWER))) expect([s.file, ONE_ANSWER_DOORS.includes(s.file)]).toEqual([s.file, true])
  })
  test('a site sanctioned for a trusted caller only is in a file that decides with isTrusted (#5069)', () => {
    // esm.ts sends getDoc's opaqueError, which doc.ts decides.
    const decidedIn = (file: string) => (file === 'src/esm.ts' ? 'src/doc.ts' : file)
    for (const s of SANCTIONED.filter((s) => s.why.includes(TRUSTED))) {
      expect([s.file, /\bisTrusted\(userRoles\)/.test(readFileSync(join(ROOT, decidedIn(s.file)), 'utf8'))]).toEqual([s.file, true])
    }
  })
  test('the privileged 403 is gone: nothing decides an answer by which roles a caller holds (#5069)', () => {
    // Code only: trusted.ts's header says what it replaced, and history may.
    const code = (f: string) =>
      readFileSync(join(ROOT, f), 'utf8')
        .split('\n')
        .filter((line) => !/^\s*(\*|\/\*|\/\/)/.test(line))
        .join('\n')
    const deciding = sourceFiles().filter((f) => /\b(?:hasPrivilegedRole|opaqueStatus|PRIVILEGED_ROLES|isPrivileged)\b/.test(code(f)))
    expect(deciding).toEqual([])
  })
})

describe('the apparatus sees what it must (#5070 self-test)', () => {
  const rules = (src: string) => findAnswers('planted.ts', `import { fail } from './errors'\n${src}`).map((f) => f.rule)

  test('a planted disclosure is caught, whatever its shape', () => {
    const caught: Array<[string, Rule]> = [
      ["try { go() } catch (e) { fail(res, 500, 'internal', e.message) }", 'error'],
      ["try { go() } catch (e) {\n  fail(\n    res,\n    500,\n    'internal',\n    e.message\n  )\n}", 'error'],
      ['try { go() } catch (oops) { res.status(500).send(String(oops)) }', 'error'],
      ["try { go() } catch (e) { fail(res, 500, 'internal', (e as Error).message) }", 'error'],
      ['try { go() } catch (e) { res.status(500).json({ detail: JSON.stringify(e) }) }', 'error'],
      ['try { go() } catch (e) { const detail = e instanceof Error ? e.message : String(e); res.send(`failed: ${detail}`) }', 'error'],
      ['try { go() } catch (err) { res.json({ error: err }) }', 'error'],
      ["fail(res, 403, 'forbidden', 'only an owner may do that')", 'role'],
      ["fail(res, 403, 'forbidden', `needs ${ROLES.admin}`)", 'role'],
      ["fail(res, 403, 'forbidden', \"Editors only\")", 'role'],
      ["fail(res, 503, 'internal', 'no EMAIL_SENDER on this host')", 'setting'],
      ["res.status(503).send('Run: firebase functions:secrets:set gemini-api-key')", 'setting'],
      ['res.json({ host: process.env.SITE })', 'setting'],
      ['res.json(userRoles)', 'held'],
      ["res.json({ holders: roles.join(', ') })", 'held'],
      ["fail(res, 400, 'bad-request', check.message)", 'passed'],
      ['res.status(r.status).send(r.reason)', 'passed'],
    ]
    for (const [src, rule] of caught) expect([src, rules(src)]).toEqual([src, [rule]])
  })

  test('comments, strings, regexes, callbacks and a local fail are not answers', () => {
    const clean = [
      "// fail(res, 500, 'internal', e.message)",
      '/* res.send(e.message) */',
      'const help = "res.send(e.message)"',
      "const quote = /'/; fail(res, 404, 'not-found', 'not found')",
      "res.send(`${ok ? `yes ${'{'}` : '}'}`); fail(res, 404, 'not-found', 'not found')",
      "try { go() } catch (e) { log(e) }; const valid = check(x, (path, message) => message); res.json({ valid })",
      "fail(res, 404, 'not-found', 'not found')",
      "res.json({ ok: true, deleted: true })",
    ]
    for (const src of clean) expect([src, rules(src)]).toEqual([src, []])
    // A file whose `fail` is its own problem-collector, not the errors module's.
    const local = "const fail = (m: string) => problems.push(m)\ntry { go() } catch (e) { fail(`owner: ${e.message}`) }"
    expect(findAnswers('planted.ts', local)).toEqual([])
  })
})
