/**
 * Writing a preview into a page's `<head>` (D32).
 *
 * The page is the host's own index.html, which carries the site's own card. A
 * preview replaces the tags it sets (title, description, url, the card type,
 * and the image tags when it has an image) and adds its own right after
 * `<head>`. Everything else is left as it was, the site's image included when
 * the preview has none.
 *
 * Every value is escaped for an attribute here and nowhere else: what a
 * procedure returns is text, never markup.
 */
import type { Preview } from './declaration'

/** Text, safe inside a double- or single-quoted attribute. */
export const escapeAttribute = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const REPLACED = new Set(['og:title', 'og:description', 'og:url', 'twitter:card', 'twitter:title', 'twitter:description'])
const IMAGE = new Set([
  'og:image', 'og:image:url', 'og:image:secure_url', 'og:image:type', 'og:image:width', 'og:image:height', 'og:image:alt',
  'twitter:image', 'twitter:image:src', 'twitter:image:alt',
])

/** The `property` or `name` a meta tag sets, lower case, or null. */
function metaKey(tag: string): string | null {
  const m = /\s(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '').trim().toLowerCase() : null
}

/**
 * `html` with `preview` in its head and `url` as og:url; null when the page
 * has no `<head>` to write into (the caller serves it unchanged).
 */
export function withPreview(html: string, preview: Preview, url: string): string | null {
  const open = /<head(?:\s[^>]*)?>/i.exec(html)
  if (!open) return null
  const headStart = open.index + open[0].length
  const close = html.slice(headStart).search(/<\/head\s*>/i)
  const headEnd = close === -1 ? html.length : headStart + close
  const head = html
    .slice(headStart, headEnd)
    .replace(/<meta\b[^>]*>\s*/gi, (tag) => {
      const key = metaKey(tag)
      return key && (REPLACED.has(key) || (preview.image && IMAGE.has(key))) ? '' : tag
    })
  const tags = [
    ['property', 'og:title', preview.title],
    ...(preview.description ? [['property', 'og:description', preview.description]] : []),
    ...(preview.image ? [['property', 'og:image', preview.image]] : []),
    ['property', 'og:url', url],
    ['name', 'twitter:card', 'summary'],
  ]
    .map(([attr, key, value]) => `<meta ${attr}="${key}" content="${escapeAttribute(value)}">`)
    .join('\n')
  return `${html.slice(0, headStart)}\n${tags}\n${head}${html.slice(headEnd)}`
}
