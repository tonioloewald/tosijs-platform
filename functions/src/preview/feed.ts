/**
 * Reading a podcast feed for a link preview (D32): the show's title and image,
 * and each item's id, title and image. A host capability, like markdown (D23):
 * ajs refuses the loops and classes a parser needs, and a procedure should not
 * have to parse XML to say what an episode is called.
 *
 * It is a scanner, not an XML parser, and reads only what a preview uses:
 *
 * - **RSS** (2.0, and 1.0's `rdf:RDF`): the channel's `<title>`, its
 *   `<itunes:image href>` else `<image><url>`; each `<item>`'s `<guid>`,
 *   `<title>` and `<itunes:image href>`.
 * - **Atom:** the feed's `<title>`, `<logo>` else `<icon>` (or
 *   `<itunes:image>`); each `<entry>`'s `<id>`, `<title>` and `<itunes:image>`.
 *
 * What it guarantees:
 * - **No entity expansion.** Only the five XML entities and numeric references
 *   are decoded (and, inside CDATA, a few common HTML ones). A DOCTYPE's own
 *   entities are never read, so a feed cannot expand itself into memory.
 * - **Comments and CDATA are skipped** when looking for tags, so markup inside
 *   an episode's notes cannot end an item early or forge a title.
 * - **Text is text:** tags are stripped, whitespace collapsed, and lengths
 *   capped. Escaping for HTML is the writer's job (head.ts), never this one's.
 * - **Linear time** in the feed's size: every search moves forward.
 */

export interface FeedEntry {
  title: string
  /** An absolute http(s) URL as the feed gave it, or null. */
  image: string | null
}

export interface ParsedFeed {
  show: FeedEntry
  /** By id (an RSS guid, an Atom id), first occurrence winning. */
  items: Map<string, FeedEntry>
}

/** Items read from one feed, at most; a longer one is read this far. */
export const FEED_MAX_ITEMS = 10_000
const TITLE_MAX = 300
const ID_MAX = 1000
const URL_MAX = 2048

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
/** HTML entities seen in titles that publishers wrap in CDATA as HTML. */
const HTML_ENTITIES: Record<string, string> = {
  ...XML_ENTITIES,
  nbsp: ' ', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', copy: '©', reg: '®', trade: '™',
}

const decodeEntities = (s: string, named: Record<string, string>): string =>
  s.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,10});/g, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10)
      // Not a character a title can hold: a control, a surrogate, past Unicode.
      if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff) || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return ''
      return String.fromCodePoint(code)
    }
    return named[ref] ?? whole
  })

const stripTags = (s: string): string => s.replace(/<[^>]*>/g, ' ')

/** Collapse whitespace, drop control characters, cap the length. */
export function clean(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const text = s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/**
 * The text of an element's inner markup: CDATA taken as HTML (publishers put
 * HTML there), everything else as XML text, tags stripped.
 */
export function textOf(inner: string, max = TITLE_MAX): string {
  let out = ''
  let pos = 0
  while (pos < inner.length) {
    const open = inner.indexOf('<![CDATA[', pos)
    if (open === -1) {
      out += decodeEntities(stripTags(inner.slice(pos)), XML_ENTITIES)
      break
    }
    out += decodeEntities(stripTags(inner.slice(pos, open)), XML_ENTITIES)
    const close = inner.indexOf(']]>', open + 9)
    const cdata = inner.slice(open + 9, close === -1 ? inner.length : close)
    out += decodeEntities(stripTags(cdata), HTML_ENTITIES)
    pos = close === -1 ? inner.length : close + 3
  }
  return clean(out, max)
}

/**
 * Where the next `<name` (or `</name` when `closing`) starts at or after
 * `from`, skipping comments and CDATA; -1 when there is none before `end`.
 */
function findTag(text: string, name: string, from: number, end: number, closing = false): number {
  const needle = closing ? `</${name}` : `<${name}`
  let pos = from
  while (pos < end) {
    const lt = text.indexOf('<', pos)
    if (lt === -1 || lt >= end) return -1
    if (text.startsWith('<!--', lt)) {
      const close = text.indexOf('-->', lt + 4)
      if (close === -1) return -1
      pos = close + 3
      continue
    }
    if (text.startsWith('<![CDATA[', lt)) {
      const close = text.indexOf(']]>', lt + 9)
      if (close === -1) return -1
      pos = close + 3
      continue
    }
    if (text.startsWith(needle, lt)) {
      const next = text.charAt(lt + needle.length)
      if (next === '>' || next === '/' || next === ' ' || next === '\t' || next === '\n' || next === '\r') return lt
    }
    pos = lt + 1
  }
  return -1
}

interface Element {
  /** The start tag, `<name …>`. */
  tag: string
  inner: string
  /** Where the element ends (after its end tag). */
  end: number
}

/** The first `<name>` element in [from, end), with its start tag and inner markup. */
function element(text: string, name: string, from = 0, end = text.length): Element | null {
  const start = findTag(text, name, from, end)
  if (start === -1) return null
  const tagEnd = text.indexOf('>', start)
  if (tagEnd === -1 || tagEnd >= end) return null
  const tag = text.slice(start, tagEnd + 1)
  if (tag.endsWith('/>')) return { tag, inner: '', end: tagEnd + 1 }
  const close = findTag(text, name, tagEnd + 1, end, true)
  if (close === -1) return { tag, inner: text.slice(tagEnd + 1, end), end }
  const closeEnd = text.indexOf('>', close)
  return { tag, inner: text.slice(tagEnd + 1, close), end: closeEnd === -1 ? end : closeEnd + 1 }
}

/** An attribute's value from a start tag, entities decoded. */
function attribute(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag)
  return m ? decodeEntities(m[1] ?? m[2] ?? '', XML_ENTITIES) : null
}

/** An absolute http(s) URL, or null. */
export function imageUrl(raw: string | null | undefined): string | null {
  const s = (raw ?? '').trim()
  if (!s || s.length > URL_MAX) return null
  try {
    const u = new URL(s)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
  } catch {
    return null
  }
}

const itunesImage = (text: string, from: number, end: number): string | null => {
  const e = element(text, 'itunes:image', from, end)
  return e ? imageUrl(attribute(e.tag, 'href')) : null
}

/** The first `<title>` in [from, end) that is not inside an RSS `<image>`. */
function ownTitle(text: string, from: number, end: number): string {
  let pos = from
  for (;;) {
    const title = element(text, 'title', pos, end)
    if (!title) return ''
    const image = element(text, 'image', pos, end)
    // An <image> that opens before this title and closes after it holds it.
    if (image && findTag(text, 'image', pos, end) < title.end - title.inner.length && image.end >= title.end) {
      pos = image.end
      continue
    }
    return textOf(title.inner)
  }
}

/**
 * The show and its items, or null when this is not a feed this reads. `format`
 * is the root the outbound check sniffed (`rss` or `atom`).
 */
export function parseFeed(text: string, format: 'rss' | 'atom', maxItems = FEED_MAX_ITEMS): ParsedFeed | null {
  const itemTag = format === 'atom' ? 'entry' : 'item'
  const idTag = format === 'atom' ? 'id' : 'guid'
  const root = findTag(text, format === 'atom' ? 'feed' : 'channel', 0, text.length)
  if (root === -1) return null
  const firstItem = findTag(text, itemTag, root, text.length)
  const headerEnd = firstItem === -1 ? text.length : firstItem

  let showImage: string | null
  if (format === 'atom') {
    const logo = element(text, 'logo', root, headerEnd) ?? element(text, 'icon', root, headerEnd)
    showImage = (logo ? imageUrl(textOf(logo.inner, URL_MAX)) : null) ?? itunesImage(text, root, headerEnd)
  } else {
    const rssImage = element(text, 'image', root, headerEnd)
    const url = rssImage ? element(rssImage.inner, 'url') : null
    showImage = itunesImage(text, root, headerEnd) ?? (url ? imageUrl(textOf(url.inner, URL_MAX)) : null)
  }
  const show: FeedEntry = { title: ownTitle(text, root, headerEnd), image: showImage }

  const items = new Map<string, FeedEntry>()
  let pos = headerEnd
  for (let n = 0; n < maxItems && pos < text.length; n++) {
    const start = findTag(text, itemTag, pos, text.length)
    if (start === -1) break
    const close = findTag(text, itemTag, start + 1, text.length, true)
    const end = close === -1 ? text.length : close
    const id = element(text, idTag, start, end)
    const key = id ? textOf(id.inner, ID_MAX) : ''
    if (key && !items.has(key)) {
      const title = element(text, 'title', start, end)
      items.set(key, { title: title ? textOf(title.inner) : '', image: itunesImage(text, start, end) })
    }
    pos = close === -1 ? text.length : close + itemTag.length + 2
  }
  return { show, items }
}

/** The body as text, in the charset it declares (outbound.ts `charsetOf`), else UTF-8. */
export function decodeFeed(body: Buffer, charset: string | null): string {
  try {
    return new TextDecoder(charset ?? 'utf-8', { fatal: false }).decode(body)
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(body)
  }
}
