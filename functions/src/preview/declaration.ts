/**
 * Link previews in a manifest (D32): a page route whose `<head>` a stored
 * procedure fills, so a link to it shows its own title and image when pasted
 * into Messages, Slack and the like (crawlers don't run JavaScript).
 *
 *   "previews": {
 *     "/play": { "procedure": "longtime:preview", "description": "…" }
 *   }
 *
 * - **The route** is a path on the host's site, which its Hosting rewrites to
 *   the `preview` function. Exact, lower case, no patterns.
 * - **The procedure** is one this manifest declares. It is called as the
 *   public caller (SSR is public by construction, D10/D23) with
 *   `{ path, query }`, query values as strings, and returns
 *   `{ title, description?, image? }`, or anything without a title for no
 *   preview. So it must admit `public`, and may hold only `outbound`
 *   capabilities: a page view reads, and never writes.
 * - **The platform writes the tags** (head.ts): escaped, the image https only,
 *   og:url from the host's own address. What a procedure returns is never
 *   markup.
 * - **description** (optional): the proposer's words, as for procedures (#4921).
 *
 * Two installed manifests declaring one route serve neither preview (the plain
 * page), and the endpoint logs it.
 */
import { descriptionProblem, type ProcedureCaller } from '../procedures/declaration'
import { clean, imageUrl } from './feed'

export interface PreviewDeclaration {
  procedure: string
  description?: string
}

/** A route: `/` and up to eight lower-case segments. */
export const PREVIEW_ROUTE = /^\/[a-z0-9][a-z0-9._-]{0,63}(?:\/[a-z0-9][a-z0-9._-]{0,63}){0,7}$/
export const PREVIEW_MAX_ROUTES = 20

/** Who a preview's procedure runs as: nobody in particular. */
export const PREVIEW_CALLER: ProcedureCaller = { uid: null, person: null, roles: [] }

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Every problem with `m.previews`. `procedures` and `capabilities` are the
 * manifest's own.
 */
export function previewProblems(
  previews: unknown,
  { procedures, capabilities }: { procedures: unknown; capabilities: unknown }
): string[] {
  if (previews === undefined) return []
  if (!isObject(previews)) return ['"previews" must be an object keyed by route, e.g. { "/play": { "procedure": "ns:preview" } }']
  const problems: string[] = []
  const routes = Object.keys(previews)
  if (routes.length > PREVIEW_MAX_ROUTES) problems.push(`previews: at most ${PREVIEW_MAX_ROUTES} routes`)
  const declared = isObject(procedures) ? procedures : {}
  const caps = isObject(capabilities) ? capabilities : {}
  for (const route of routes) {
    const where = `previews["${route}"]`
    if (!PREVIEW_ROUTE.test(route)) problems.push(`${where}: a route is a path such as "/play": lower case letters, digits, ".", "_" and "-", up to eight segments`)
    const raw = previews[route]
    if (!isObject(raw)) {
      problems.push(`${where}: { "procedure": … }`)
      continue
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'procedure' && key !== 'description') problems.push(`${where}.${key}: not a preview field (procedure, description)`)
    }
    const described = descriptionProblem(raw.description, where)
    if (described) problems.push(described)
    const name = raw.procedure
    const procedure = typeof name === 'string' ? declared[name] : undefined
    if (!isObject(procedure)) {
      problems.push(`${where}.procedure: "${String(name)}" is not a procedure this manifest declares`)
      continue
    }
    const invoke = Array.isArray(procedure.invoke) ? procedure.invoke : []
    if (!invoke.some((r) => isObject(r) && r.role === 'public')) {
      problems.push(`${where}.procedure: "${name}" must admit "public" in its invoke: a preview runs for whoever asks for the page, as nobody in particular`)
    }
    const held = Array.isArray(procedure.capabilities) ? procedure.capabilities : []
    for (const cap of held) {
      const kind = isObject(caps[cap as string]) ? (caps[cap as string] as { kind?: unknown }).kind : undefined
      if (kind !== 'outbound') {
        problems.push(`${where}.procedure: "${name}" holds "${String(cap)}" (${String(kind)}); a preview's procedure holds only outbound capabilities, since a page view reads and never writes`)
      }
    }
  }
  return problems
}

const QUERY_KEY = /^[A-Za-z0-9_.-]{1,64}$/
const QUERY_VALUE_MAX = 2048
const QUERY_MAX_KEYS = 20

/**
 * What a preview's procedure is called with: the route, and the query's plain
 * values as strings (the first of a repeated one). Anything else is dropped.
 */
export function previewInput(path: string, query: unknown): { path: string; query: Record<string, string> } {
  const out: Record<string, string> = {}
  if (isObject(query)) {
    for (const [key, raw] of Object.entries(query)) {
      if (Object.keys(out).length >= QUERY_MAX_KEYS) break
      const value = Array.isArray(raw) ? raw[0] : raw
      if (QUERY_KEY.test(key) && typeof value === 'string' && value.length <= QUERY_VALUE_MAX) out[key] = value
    }
  }
  return { path, query: out }
}

export interface Preview {
  title: string
  description?: string
  image?: string
}

const TITLE_MAX = 300
const DESCRIPTION_MAX = 500

/**
 * The preview a procedure's result describes, cleaned, or null for none: a
 * title, an optional description, and an image only when it is https.
 */
export function previewOf(result: unknown): Preview | null {
  if (!isObject(result) || typeof result.title !== 'string') return null
  const title = clean(result.title, TITLE_MAX)
  if (!title) return null
  const preview: Preview = { title }
  if (typeof result.description === 'string') {
    const description = clean(result.description, DESCRIPTION_MAX)
    if (description) preview.description = description
  }
  if (typeof result.image === 'string') {
    const image = imageUrl(result.image)
    if (image && image.startsWith('https:')) preview.image = image
  }
  return preview
}
