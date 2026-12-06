/**
 * The firebase CLI's dotenv grammar (firebase-tools lib/functions/env.js
 * `parse`, 15.x), ported verbatim.
 *
 * Whether a host shares its project is decided from its `functions/.env` file,
 * and the CLI reads that same file to configure the functions. When this repo
 * read it with a regex of its own, an `export HOST_DATABASE=…` line was a
 * shared host to the CLI and an own-project host to deploy.js, which then
 * deployed firebase.json with --force over the app (0.6.0 review M1). A check
 * must read its input with the grammar of the tool that acts on it.
 * scripts/dotenv.test.ts pins vectors taken from the CLI's own parser.
 */

const LINE_RE = new RegExp(
  '^' +
    '\\s*' +
    '(?:export)?' +
    '\\s*' +
    '([\\w./]+)' +
    '\\s*=[\\f\\t\\v]*' +
    '(' +
    "\\s*'(?:\\\\'|[^'])*'|" +
    '\\s*"(?:\\\\"|[^"])*"|' +
    '[^#\\r\\n]*' +
    ')?' +
    '\\s*' +
    '(?:#[^\\n]*)?' +
    '$',
  'gms'
)

const ESCAPE_SEQUENCES_TO_CHARACTERS = {
  '\\n': '\n',
  '\\r': '\r',
  '\\t': '\t',
  '\\v': '\v',
  '\\\\': '\\',
  "\\'": "'",
  '\\"': '"',
}
const ALL_ESCAPE_SEQUENCES_RE = /\\[nrtv\\'"]/g

/** `{ envs, errors }`: the variables, and every non-comment line that is not one. */
export function parseDotenv(data) {
  const envs = {}
  const errors = []
  data = data.replace(/\r\n?/, '\n')
  let match
  LINE_RE.lastIndex = 0
  while ((match = LINE_RE.exec(data))) {
    let [, k, v] = match
    v = (v || '').trim()
    let quotesMatch
    if ((quotesMatch = /^(["'])(.*)\1$/ms.exec(v)) != null) {
      v = quotesMatch[2]
      if (quotesMatch[1] === '"') {
        v = v.replace(ALL_ESCAPE_SEQUENCES_RE, (m) => ESCAPE_SEQUENCES_TO_CHARACTERS[m])
      }
    }
    envs[k] = v
  }
  const nonmatches = data.replace(LINE_RE, '')
  for (let line of nonmatches.split(/[\r\n]+/)) {
    line = line.trim()
    if (line.startsWith('#')) continue
    if (line.length) errors.push(line)
  }
  return { envs, errors }
}

/**
 * The HOST_* settings in a .env text, read as the CLI reads it. A line that
 * mentions HOST_ but does not parse is refused: the CLI may read it in a way
 * this cannot see, and guessing is how the check and the deploy disagreed.
 */
export function hostVariables(text, file = '.env') {
  const { envs, errors } = parseDotenv(text)
  const bad = errors.filter((line) => line.includes('HOST_'))
  if (bad.length) throw new Error(`${file}: a HOST_ line does not parse: ${JSON.stringify(bad[0])}`)
  return Object.fromEntries(Object.entries(envs).filter(([key]) => key.startsWith('HOST_')))
}
