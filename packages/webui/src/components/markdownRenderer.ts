import { parseArtifactMarker, type ArtifactReference } from '../../../shared/src/artifacts/marker'
import DOMPurify from 'dompurify'
import katex from 'katex'
import { Marked, Tokenizer } from 'marked'
import type { Token, Tokens, TokenizerAndRendererExtension } from 'marked'
import markedCjkFriendly from 'marked-cjk-friendly'
import { prepareWebSearchCitations, type CitationLexeme, type CitationRenderOptions } from './webSearchCitations'
import { inlineCodeFileHref } from '../inlineCodePaths'
import { parseLocalPage } from '../localPages'
import { getLocale, t } from '../i18n/core'

type MathToken = Tokens.Generic & {
  text: string
  displayMode: boolean
}

type MathPlaceholder = {
  marker: string
  html: string
}

export type MarkdownRenderSegment =
  | { kind: 'html'; tokenIndex: number; html: string }
  | { kind: 'latex'; tokenIndex: number; raw: string; source: string; html: string }
  | { kind: 'mermaid'; tokenIndex: number; raw: string; source: string }
  | { kind: 'artifact'; tokenIndex: number; reference: ArtifactReference }

type MathRenderContext = {
  markerPrefix: string
  placeholders: MathPlaceholder[]
}

type DisplayMathBlockMatch = {
  index: number
  raw: string
  text: string
}

export type HtmlSanitizer = (html: string) => string

/**
 * Decides how a link destination renders. Undefined keeps the ordinary link; null renders
 * the link text alone; a value renders a Code link with that href and data attributes.
 */
export type FileLinkRenderer = (href: string) => { href: string; attributes: Record<string, string> } | null | undefined

let activeMathRenderContext: MathRenderContext | null = null
let mathRenderContextCounter = 0

const createMathMarkerPrefix = (): string => {
  mathRenderContextCounter += 1
  return `\uE000FOXWARM_MATH_${Date.now().toString(36)}_${mathRenderContextCounter}_`
}

const escapeHtml = (value: string): string => (
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
)

const findClosingDelimiter = (src: string, delimiter: string, startIndex: number): number => {
  return src.indexOf(delimiter, startIndex)
}

const renderKatexHtml = (text: string, displayMode: boolean): string => {
  try {
    return katex.renderToString(text, {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: 'ignore',
    })
  } catch {
    const fallback = displayMode ? `\\[${text}\\]` : `\\(${text}\\)`
    return `<code class="foxwarm-math-error">${escapeHtml(fallback)}</code>`
  }
}

const renderMathToken = (token: Tokens.Generic): string => {
  const mathToken = token as MathToken
  const html = renderKatexHtml(mathToken.text, mathToken.displayMode)
  const context = activeMathRenderContext

  if (!context) {
    return html
  }

  const marker = `${context.markerPrefix}${context.placeholders.length}\uE001`
  context.placeholders.push({ marker, html })
  return marker
}

const inlineMathExtension: TokenizerAndRendererExtension = {
  name: 'inlineMath',
  level: 'inline',
  start(src: string) {
    const index = src.indexOf('\\(')
    return index >= 0 ? index : undefined
  },
  tokenizer(src: string) {
    if (!src.startsWith('\\(')) return undefined
    const end = findClosingDelimiter(src, '\\)', 2)
    if (end < 0) return undefined

    const text = src.slice(2, end).trim()
    if (!text) return undefined

    return {
      type: 'inlineMath',
      raw: src.slice(0, end + 2),
      text,
      displayMode: false,
    }
  },
  renderer: renderMathToken,
}

const displayMathExtension: TokenizerAndRendererExtension = {
  name: 'displayMath',
  level: 'inline',
  tokenizer(src: string) {
    if (!src.startsWith('\\[')) return undefined

    const end = findClosingDelimiter(src, '\\]', 2)
    if (end < 0) return undefined

    const text = src.slice(2, end).trim()
    if (!text) return undefined

    return {
      type: 'displayMath',
      raw: src.slice(0, end + 2),
      text,
      displayMode: true,
    }
  },
  renderer: renderMathToken,
}

const isInsideMarkdownCode = (src: string, index: number): boolean => {
  const prefix = src.slice(0, index)
  // Let Marked reach any fenced region through its native block tokenizer.
  if (/^ {0,3}(?:`{3,}|~{3,})/m.test(prefix)) return true

  const backtickRuns = Array.from(src.matchAll(/`+/g))

  for (let openingIndex = 0; openingIndex < backtickRuns.length; openingIndex += 1) {
    const opening = backtickRuns[openingIndex]
    if (opening.index >= index) break

    const closingOffset = backtickRuns
      .slice(openingIndex + 1)
      .findIndex((candidate) => candidate[0].length === opening[0].length)
    if (closingOffset < 0) continue

    const closingIndex = openingIndex + closingOffset + 1
    const closing = backtickRuns[closingIndex]
    if (index < closing.index + closing[0].length) return true
    openingIndex = closingIndex
  }

  return false
}

const matchDisplayMathBlock = (src: string, index: number): DisplayMathBlockMatch | undefined => {
  const candidate = src.slice(index)
  const opening = /^ {0,3}\\\[[\t ]*\r?\n/.exec(candidate)
  if (!opening) return undefined

  const closingPattern = /^ {0,3}\\\][\t ]*(?:\r?\n|$)/gm
  closingPattern.lastIndex = opening[0].length
  const closing = closingPattern.exec(candidate)
  if (!closing) return undefined

  const text = candidate.slice(opening[0].length, closing.index).trim()
  if (!text) return undefined

  return {
    index,
    raw: candidate.slice(0, closing.index + closing[0].length),
    text,
  }
}

const findDisplayMathBlock = (src: string): DisplayMathBlockMatch | undefined => {
  const openingPattern = /^ {0,3}\\\[[\t ]*\r?\n/gm
  let opening: RegExpExecArray | null

  while ((opening = openingPattern.exec(src))) {
    const match = matchDisplayMathBlock(src, opening.index)
    if (match && !isInsideMarkdownCode(src, opening.index)) return match
  }

  return undefined
}

const displayMathPrefixExtension: TokenizerAndRendererExtension = {
  name: 'displayMathPrefix',
  level: 'block',
  childTokens: ['tokens'],
  tokenizer(src: string) {
    const match = findDisplayMathBlock(src)
    if (!match || match.index === 0) return undefined

    // Marked checks Setext headings before paragraph start hints, so clip a
    // preceding Markdown prefix as its own nested block token first.
    const raw = src.slice(0, match.index)
    return {
      type: 'displayMathPrefix',
      raw,
      tokens: this.lexer.blockTokens(raw, []),
    }
  },
  renderer(token: Tokens.Generic) {
    return this.parser.parse(token.tokens ?? [])
  },
}

const displayMathBlockExtension: TokenizerAndRendererExtension = {
  name: 'displayMathBlock',
  level: 'block',
  tokenizer(src: string) {
    const match = matchDisplayMathBlock(src, 0)
    if (!match) return undefined

    return {
      type: 'displayMathBlock',
      raw: match.raw,
      text: match.text,
      displayMode: true,
    }
  },
  renderer: renderMathToken,
}

const artifactReferenceExtension: TokenizerAndRendererExtension = {
  name: 'artifactReference', level: 'block',
  start(src: string) {
    const pattern = /(?:^|\n\n)(<foxwarm-artifact\b|<foxwarm-a[a-z]*$)/g
    let found: RegExpExecArray | null
    while ((found = pattern.exec(src))) {
      const index = found.index + found[0].indexOf('<')
      if (!isInsideMarkdownCode(src, index)) return index
    }
    return undefined
  },
  tokenizer(src: string) {
    const line = src.split('\n', 1)[0].replace(/\r$/, '')
    if (!/^<foxwarm-artifact(?:\s|$)/.test(line) && !(line.length >= 10 && '<foxwarm-artifact'.startsWith(line))) return
    // A figure is its own Markdown block. Nested list/quote tokens stay literal.
    if (src.includes('\n') && src.slice(src.indexOf('\n') + 1).trim() && !/^\r?\n/.test(src.slice(src.indexOf('\n') + 1))) return
    const raw = src.slice(0, src.indexOf('\n') < 0 ? src.length : src.indexOf('\n') + 1)
    return { type: 'artifactReference', raw, reference: parseArtifactMarker(line), pending: !src.includes('\n') && !line.includes('>') }
  },
  renderer(token) { return `<pre><code>${escapeHtml(token.raw.trimEnd())}</code></pre>` },
}

let activeCitationContext: { prefix: string; lexemes: CitationLexeme[] } | null = null
const citationExtension: TokenizerAndRendererExtension = {
  name: 'webSearchCitation',
  level: 'inline',
  start(src) {
    if (!activeCitationContext) return undefined
    const position = src.indexOf(activeCitationContext.prefix)
    return position >= 0 ? position : undefined
  },
  tokenizer(src) {
    if (this.lexer.state.inRawBlock || !activeCitationContext || !src.startsWith(activeCitationContext.prefix)) return undefined
    const match = /^(\d+)\uE001/.exec(src.slice(activeCitationContext.prefix.length))
    const item = match ? activeCitationContext.lexemes[Number(match[1])] : undefined
    return item && src.startsWith(item.placeholder) ? { type: 'webSearchCitation', raw: item.placeholder, html: item.html } : undefined
  },
  renderer(token) { return token.html as string },
}

// GFM bare URLs have no closing delimiter, so end them at full-width punctuation
// instead of letting Marked's URL pattern swallow following prose like （…）, 「…」 or 。
const FULL_WIDTH_PUNCTUATION = /[（）「」『』《》【】，。；：！？、…—～·“”‘’]/
const autolinkTokenizer = {
  url(this: Tokenizer, src: string) {
    const token = Tokenizer.prototype.url.call(this, src)
    if (!token) return undefined
    const end = token.raw.search(FULL_WIDTH_PUNCTUATION)
    return end < 0 ? token : Tokenizer.prototype.url.call(this, token.raw.slice(0, end))
  },
}

// Marked masks escapes, code and links before it pairs emphasis, but knows neither our math nor bare
// URLs, and a mask hook doesn't get the source to find them in. So the emphasis tokenizers mask them.
// In a URL, ** is more likely to close bold than to be part of the address, except as a glob (/**/).
const PROTECTED_START = /\\[\s\S]|(?:https?|ftp):\/\/|www\./gi
const URL_ASTERISK = /(?<!\*)\*(?=[/.&=%?-]*[a-z0-9])|\*\*(?=\/)/gi
let protectedMask = { source: '', mask: '', all: '', certain: '' }
/** `certain` leaves out a formula still being written and one that may be prose about \( and \). */
function maskMathAndUrls(tokenizer: Tokenizer, source: string, mask: string): { all: string; certain: string } {
  if (!/\\[([]|:\/\/|www\./i.test(source)) return { all: mask, certain: mask }
  const cached = protectedMask
  if (cached.mask === mask && cached.source.endsWith(source)) return cached
  const base = mask.length - source.length
  let all = mask, certain = mask
  const cover = (value: string, start: number, end: number, pattern: RegExp) =>
    value.slice(0, base + start) + value.slice(base + start, base + end).replace(pattern, run => 'a'.repeat(run.length)) + value.slice(base + end)
  PROTECTED_START.lastIndex = 0
  for (let found; (found = PROTECTED_START.exec(source));) {
    const { index, 0: opening } = found
    if (opening[0] === '\\') {
      // Marked's mask shows an escape outside code and links as ++.
      const close = opening === '\\(' ? '\\)' : opening === '\\[' ? '\\]' : ''
      if (!close || !mask.startsWith('++', base + index)) continue
      // While a reply streams, a formula reaches as far as the text does.
      const closed = source.indexOf(close, index + 2)
      const end = closed < 0 ? source.length : closed + 2
      all = cover(all, index, end, /[*_~]/g)
      // As in: **start with \( here**, end with \).
      if (closed >= 0 && !source.slice(index, end).includes('**')) certain = cover(certain, index, end, /[*_~]/g)
      PROTECTED_START.lastIndex = end
    } else if (mask.startsWith(opening, base + index)) {
      const url = autolinkTokenizer.url.call(tokenizer, source.slice(index))
      if (!url) continue
      all = cover(all, index, index + url.raw.length, URL_ASTERISK)
      certain = cover(certain, index, index + url.raw.length, URL_ASTERISK)
      PROTECTED_START.lastIndex = index + url.raw.length
    }
  }
  protectedMask = { source, mask, all, certain }
  return protectedMask
}

type PairTokenizer<T> = (this: Tokenizer, source: string, mask: string, previous?: string) => T | undefined

// CommonMark doesn't let ** close between CJK punctuation and a letter, as in **设置（可选）**页.
const cjkFriendly = markedCjkFriendly()
function protecting<T>(pair: PairTokenizer<T | false>, marked: PairTokenizer<T>): PairTokenizer<T | false> {
  return function (source, mask, previous) {
    if (!/^[*_~]/.test(source)) return false
    const { all, certain } = maskMathAndUrls(this, source, mask)
    const native = (mask: string) => marked.call(this, source, mask, previous)
    // `false` asks for Marked's own pairing.
    let token = pair.call(this, source, all, previous)
    if (token === false) token = native(all)
    return token || (all === certain ? undefined : native(certain))
  }
}
cjkFriendly.tokenizer = {
  emStrong: protecting(cjkFriendly.tokenizer!.emStrong!, Tokenizer.prototype.emStrong),
  del: protecting(cjkFriendly.tokenizer!.del!, Tokenizer.prototype.del),
}
const markdown = new Marked(cjkFriendly, {
  breaks: true,
  gfm: true,
  tokenizer: autolinkTokenizer,
  extensions: [citationExtension, artifactReferenceExtension, displayMathBlockExtension, displayMathPrefixExtension, displayMathExtension, inlineMathExtension],
})

/**
 * Where Markdown images may load from: this server's image blobs (`/api/blobs/<id>`) under the
 * WebUI's own base path. Set by the WebUI at startup; until then every image renders as a link.
 */
let markdownImages: { origin: string; blobBase: string } | null = null
export function configureMarkdownImages(value: { origin: string; blobBase: string } | null) { markdownImages = value }

/** The WebUI URL of a same-origin image blob reference, or null for any other image. */
export function markdownBlobImageSource(href: string): string | null {
  if (!markdownImages) return null
  let url: URL
  try { url = new URL(href, markdownImages.origin + '/') } catch { return null }
  if (url.origin !== markdownImages.origin) return null
  const blob = /(?:^|\/)api\/blobs\/([^/]+)$/.exec(url.pathname)?.[1]
  return blob ? markdownImages.blobBase + blob : null
}

// Images load only from this server's blobs: any other `img` the HTML carries loses its source and
// leaves its alternative text. A private instance, so these hooks apply to Markdown alone.
const purifier = typeof window === 'undefined' ? DOMPurify : DOMPurify(window)
if (purifier.isSupported) {
  purifier.addHook('uponSanitizeAttribute', (node, data) => {
    if (node.nodeName === 'IMG' && data.attrName === 'src' && !(markdownImages && data.attrValue.startsWith(markdownImages.blobBase))) data.keepAttr = false
  })
  purifier.addHook('afterSanitizeAttributes', node => {
    if (node.nodeName === 'IMG' && !node.hasAttribute('src')) node.replaceWith(node.ownerDocument.createTextNode(node.getAttribute('alt') || ''))
  })
}

// `localLinks`: any fragment (`true`), or only the bare `#` of a reference link (`'references'`).
const sanitizeHtml = (html: string, allowTableScrollWrapper = false, localLinks: boolean | 'references' = false): string => {
  return purifier.sanitize(html, {
    FORBID_TAGS: ['video', 'audio', 'iframe', 'embed', 'object', 'script', 'style'],
    FORBID_ATTR: ['xlink:href', 'action', 'formaction'],
    ALLOWED_TAGS: [
      'p', 'br', 'strong', 'em', 'u', 's', 'code', 'pre', 'blockquote',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'a', 'span', 'img',
      ...(allowTableScrollWrapper ? ['div'] : []),
      'table', 'thead', 'tbody', 'tr', 'th', 'td',
    ],
    ALLOWED_ATTR: ['class', 'href', 'target', 'rel', 'src', 'alt', 'loading', 'title', 'role'],
    ALLOW_UNKNOWN_PROTOCOLS: false,
    ALLOWED_URI_REGEXP: localLinks === 'references' ? /^(?:#$|(?:https?|mailto|tel):)/i
      : localLinks ? /^(?:#|(?:https?|mailto|tel):)/i : /^(?:https?|mailto|tel):/i,
  })
}

// Task list items show a box instead of a bullet; a form control has no place in a reply.
const renderListItem = function (this: InstanceType<typeof markdown.Renderer>, item: Tokens.ListItem): string {
  const body = this.parser.parse(item.tokens)
  return item.task ? `<li class="foxwarm-task-item">${body}</li>\n` : `<li>${body}</li>\n`
}
const renderCheckbox = ({ checked }: Tokens.Checkbox): string => (
  `<span class="foxwarm-task-checkbox${checked ? ' foxwarm-task-checkbox-checked' : ''}" role="img" aria-label="${escapeHtml(t(checked ? 'timeline.markdown.taskDone' : 'timeline.markdown.taskOpen'))}"></span> `
)
// This server's image blobs show; any other image is a link to it, so nothing loads unasked.
const renderImage = ({ href, title, text }: Tokens.Image): string => {
  const source = markdownBlobImageSource(href)
  if (source) return `<img src="${escapeHtml(source)}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ''} class="foxwarm-markdown-image" loading="lazy">`
  return `<a href="${escapeHtml(href)}" class="foxwarm-markdown-image-link">${escapeHtml(t('timeline.markdown.image', { alt: text.trim() || href }))}</a>`
}

const addLinkTargetAttrs = (html: string): string => {
  // Add target="_blank" and rel="noopener noreferrer" to all sanitized <a> tags.
  return html.replace(/<a\s/g, '<a target="_blank" rel="noopener noreferrer" ')
}

const replaceMathPlaceholders = (html: string, placeholders: MathPlaceholder[]): string => {
  return placeholders.reduce((current, placeholder) => current.split(placeholder.marker).join(placeholder.html), html)
}

/** The source lines (`22` or `22-24`) of a rendered block, for notes on the document. */
export const SOURCE_LINES_ATTRIBUTE = 'data-source-lines'

const newlines = (value: string) => value.split('\n').length - 1

/** Which source lines each block of a top-level token came from. `line` is the token's own first line. */
function mapSourceLines(token: Token, line: number, map: Map<unknown, string>) {
  const set = (key: unknown, raw: string, from: number) => {
    const start = from + (/^\s*\n/.exec(raw)?.[0].split('\n').length ?? 1) - 1
    const end = Math.max(start, from + newlines(raw.trimEnd()))
    map.set(key, start === end ? String(start) : `${start}-${end}`)
  }
  set(token, token.raw, line)
  if (token.type === 'list') {
    let at = line
    for (const item of token.items as Tokens.ListItem[]) {
      // An item's own text, not the list nested in it.
      const nested = item.tokens.find(child => child.type === 'list')
      const own = nested ? item.raw.slice(0, Math.max(1, item.raw.indexOf(nested.raw.split('\n')[0]))) : item.raw
      set(item, own, at)
      let inside = at
      for (const child of item.tokens) {
        // Item content is stored without its indentation; its line count is the same.
        if (child.type === 'list') mapSourceLines(child, inside, map)
        inside += newlines(child.raw)
      }
      at += newlines(item.raw)
    }
  } else if (token.type === 'table') {
    map.set(token.header, String(line))
    ;(token.rows as Tokens.TableCell[][]).forEach((row, index) => map.set(row, String(line + 2 + index)))
  }
}

function markSourceLines(renderer: InstanceType<typeof markdown.Renderer>, map: ReadonlyMap<unknown, string>) {
  const mark = (html: string, key: unknown) => {
    const lines = map.get(key)
    return lines ? html.replace(/^(\s*<\w+)/, `$1 ${SOURCE_LINES_ATTRIBUTE}="${lines}"`) : html
  }
  const { paragraph, heading, code, blockquote, listitem, table } = renderer
  renderer.paragraph = function (token) { return mark(paragraph.call(this, token), token) }
  renderer.heading = function (token) { return mark(heading.call(this, token), token) }
  renderer.code = function (token) { return mark(code.call(this, token), token) }
  renderer.blockquote = function (token) { return mark(blockquote.call(this, token), token) }
  renderer.listitem = function (item) { return mark(listitem.call(this, item), item) }
  // Rows are rendered from their cells' HTML, in order: the header, then the body.
  renderer.table = function (token) {
    const rows = [token.header, ...token.rows]
    let index = 0
    return table.call(this, token).replace(/<tr\b/g, tag => {
      const lines = map.get(rows[index++])
      return lines ? `${tag} ${SOURCE_LINES_ATTRIBUTE}="${lines}"` : tag
    })
  }
}

export type MarkdownDecorator = (renderer: InstanceType<typeof markdown.Renderer>, inLink: () => boolean) => void

const renderMarkdownTokens = (tokens: Token[], sanitizer: HtmlSanitizer, wrapTables = false, fileLink?: FileLinkRenderer, decorate?: MarkdownDecorator, lines?: ReadonlyMap<unknown, string>): string => {
  const previousContext = activeMathRenderContext
  const context: MathRenderContext = {
    markerPrefix: createMathMarkerPrefix(),
    placeholders: [],
  }
  const renderer = new markdown.Renderer(markdown.defaults)
  renderer.listitem = renderListItem
  renderer.checkbox = renderCheckbox
  renderer.image = renderImage

  if (lines) markSourceLines(renderer, lines)
  if (wrapTables) {
    const renderTable = renderer.table
    renderer.table = function (token) {
      return `<div class="foxwarm-markdown-table-scroll">${renderTable.call(this, token)}</div>`
    }
  }
  let linkDepth = 0
  if (fileLink || decorate) {
    const anchor = (resolved: { href: string; attributes: Record<string, string> }, inner: string) => {
      const attributes = Object.entries(resolved.attributes)
        .map(([name, value]) => ` ${name}="${escapeHtml(value)}"`).join('')
      return `<a href="${escapeHtml(resolved.href)}" class="foxwarm-code-link"${attributes}>${inner}</a>`
    }
    // Inline code inside a link keeps that link's target rather than nesting another.
    const renderLink = renderer.link
    renderer.link = function (token) {
      linkDepth++
      try {
        const resolved = fileLink?.(token.href)
        if (resolved === undefined) return renderLink.call(this, token)
        const inner = this.parser.parseInline(token.tokens)
        if (resolved === null) return inner
        return anchor(resolved, inner)
      } finally {
        linkDepth--
      }
    }
    // Inline code that names a file (`src/cart.js:18`) links to it when it resolves exactly;
    // so does a page address on the Session's Node. Anything else, and fenced code, stays code.
    const renderCodespan = renderer.codespan
    renderer.codespan = function (token) {
      const code = renderCodespan.call(this, token)
      const href = linkDepth === 0 ? parseLocalPage(token.text) ? token.text : inlineCodeFileHref(token.text) : null
      const resolved = href ? fileLink?.(href) : null
      return resolved ? anchor(resolved, code) : code
    }
  }

  decorate?.(renderer, () => linkDepth > 0)
  activeMathRenderContext = context
  let html = ''
  try {
    html = markdown.parser(tokens, { ...markdown.defaults, renderer }) as string
  } finally {
    activeMathRenderContext = previousContext
  }

  const sanitized = addLinkTargetAttrs(sanitizer(html))
  return replaceMathPlaceholders(sanitized, context.placeholders)
}

export const renderMarkdownWithSanitizer = (text: string, sanitizer: HtmlSanitizer = sanitizeHtml): string => {
  return renderMarkdownTokens(markdown.lexer(text), sanitizer)
}

const sanitizeAssistantHtml = (html: string): string => sanitizeHtml(html, true)

const tokenContainsTable = (token: Token): boolean => {
  if (token.type === 'table') return true
  if (token.type === 'list') return token.items.some((item: Tokens.ListItem) => item.tokens.some(tokenContainsTable))
  return 'tokens' in token && Array.isArray(token.tokens) && token.tokens.some(tokenContainsTable)
}

export const renderMarkdown = (text: string): string => renderMarkdownWithSanitizer(text)

export const renderMarkdownSegmentsWithSanitizer = (
  text: string,
  sanitizer: HtmlSanitizer = sanitizeHtml,
): Array<Extract<MarkdownRenderSegment, { kind: 'html' }>> => (
  markdown.lexer(text).flatMap((token, tokenIndex) => {
    const html = renderMarkdownTokens([token], sanitizer)
    return html ? [{ kind: 'html' as const, tokenIndex, html }] : []
  })
)

export const renderMarkdownSegments = (text: string): Array<Extract<MarkdownRenderSegment, { kind: 'html' }>> => (
  renderMarkdownSegmentsWithSanitizer(text)
)

// This parser-only wrapper groups preceding siblings, not authored nesting.
// Expose those siblings before projecting interactive blocks so later math
// cannot turn an already rendered artifact/Mermaid block into literal HTML.
const assistantTopLevelTokens = (tokens: Token[]): Token[] => tokens.flatMap(token =>
  token.type === 'displayMathPrefix' && Array.isArray(token.tokens)
    ? assistantTopLevelTokens(token.tokens)
    : [token],
)

const lexAssistantMarkdown = (text: string, citations: CitationRenderOptions): Token[] => {
  const prepared = prepareWebSearchCitations(text, citations)
  const previousContext = activeCitationContext
  let tokens: Token[]
  try {
    activeCitationContext = prepared
    tokens = markdown.lexer(prepared.text)
  } finally { activeCitationContext = previousContext }
  if (prepared.lexemes.length) {
    // Code and HTML tokens are opaque to inline extensions. Restore their
    // literal source, along with special-block raw text and link definitions.
    const placeholders = new Map(prepared.lexemes.map(item => [item.placeholder, item.raw]))
    const placeholderPattern = new RegExp(`${prepared.prefix}\\d+\uE001`, 'g')
    const restore = (value: unknown): void => {
      if (!value || typeof value !== 'object') return
      for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string') {
          (value as Record<string, unknown>)[key] = child.replace(placeholderPattern, marker => placeholders.get(marker) ?? marker)
        } else restore(child)
      }
    }
    restore(tokens)
  }
  return tokens
}

export const renderAssistantMarkdownSegmentsWithSanitizer = (
  text: string,
  sanitizer?: HtmlSanitizer,
  artifacts?: { enabled: boolean; streaming?: boolean },
  citations: CitationRenderOptions | false = {},
  fileLink?: FileLinkRenderer,
  decorate?: MarkdownDecorator,
  /** Marks blocks with their source lines, counting from this one. */
  sourceLine?: number,
): MarkdownRenderSegment[] => {
  const segments: MarkdownRenderSegment[] = []
  let line = sourceLine

  for (const [tokenIndex, token] of assistantTopLevelTokens(citations === false ? markdown.lexer(text) : lexAssistantMarkdown(text, { streaming: artifacts?.streaming, ...citations })).entries()) {
    const lines = line === undefined ? undefined : new Map<unknown, string>()
    if (lines) {
      mapSourceLines(token, line!, lines)
      line! += newlines(token.raw)
    }
    if (artifacts?.enabled && token.type === 'artifactReference') {
      if (token.reference) { segments.push({ kind: 'artifact', tokenIndex, reference: token.reference }); continue }
      if (artifacts.streaming && token.pending) continue
    }
    if (token.type === 'code' && token.lang?.trim().toLowerCase() === 'mermaid') {
      segments.push({ kind: 'mermaid', tokenIndex, raw: token.raw, source: token.text })
      continue
    }
    if (token.type === 'displayMathBlock') {
      const mathToken = token as MathToken
      segments.push({
        kind: 'latex',
        tokenIndex,
        raw: token.raw,
        source: mathToken.text,
        html: renderKatexHtml(mathToken.text, true),
      })
      continue
    }
    const wrapTables = tokenContainsTable(token)
    const clean = sanitizer ?? (decorate ? (value: string) => sanitizeHtml(value, true, true) : sanitizeAssistantHtml)
    const html = renderMarkdownTokens([token], clean, wrapTables, fileLink, decorate, lines)
    if (html) segments.push({ kind: 'html', tokenIndex, html })
  }
  return segments
}

export const renderAssistantMarkdownSegments = (text: string, artifacts?: { enabled: boolean; streaming?: boolean }, citations?: CitationRenderOptions | false, fileLink?: FileLinkRenderer): MarkdownRenderSegment[] => (
  renderAssistantMarkdownSegmentsWithSanitizer(text, undefined, artifacts, citations, fileLink)
)

/**
 * Sanitized assistant output is reused by later mounts of the same committed text in this
 * browser context, such as returning to a Session. The key holds every input of the output:
 * the renderer/sanitizer policy, artifact projection, citation annotations and offsets, the
 * file-link base, which references link and the complete text. Streaming output is never stored. Entries are
 * immutable segment lists, never DOM; the least recently used are evicted beyond the bounds.
 */
export const ASSISTANT_MARKDOWN_CACHE_LIMITS = Object.freeze({ entries: 400, bytes: 8 * 1024 * 1024, entryBytes: 512 * 1024 })
// Change with the renderer, its extensions or the assistant sanitizer allowlists.
const ASSISTANT_MARKDOWN_CACHE_POLICY = 'assistant-markdown-4'
const assistantMarkdownCache = new Map<string, { segments: readonly MarkdownRenderSegment[]; bytes: number }>()
const assistantMarkdownCacheStats = { bytes: 0, hits: 0, misses: 0 }

const segmentChars = (segment: MarkdownRenderSegment): number => segment.kind === 'html' ? segment.html.length
  : segment.kind === 'latex' ? segment.raw.length + segment.source.length + segment.html.length
    : segment.kind === 'mermaid' ? segment.raw.length + segment.source.length
      : JSON.stringify(segment.reference).length

export type AssistantMarkdownFileLinks = { key: string; render: FileLinkRenderer }

/** Turns references in the text into links; `key` names which ones. */
export type AssistantMarkdownReferences = { key: string; decorate: MarkdownDecorator }

export const renderCachedAssistantMarkdownSegments = (
  text: string,
  artifacts: { enabled: boolean; streaming?: boolean },
  citations: CitationRenderOptions | false | undefined,
  fileLinks?: AssistantMarkdownFileLinks,
  references?: AssistantMarkdownReferences,
  sourceLine?: number,
): readonly MarkdownRenderSegment[] => {
  const sanitize = references ? (html: string) => sanitizeHtml(html, true, 'references') : undefined
  const render = () => renderAssistantMarkdownSegmentsWithSanitizer(text, sanitize, artifacts, citations, fileLinks?.render, references?.decorate, sourceLine)
  if (artifacts.streaming || (citations && citations.streaming)) return render()
  const citationKey = citations === false ? false : citations ? [citations.annotations ?? null, citations.sourceText ?? null, citations.sourceOffset ?? null] : null
  // The locale names external images ("Image: …").
  const key = JSON.stringify([ASSISTANT_MARKDOWN_CACHE_POLICY, getLocale(), artifacts.enabled, citationKey, fileLinks ? fileLinks.key : null, references ? references.key : null, sourceLine ?? null, text])
  const cached = assistantMarkdownCache.get(key)
  if (cached) {
    assistantMarkdownCacheStats.hits++
    assistantMarkdownCache.delete(key)
    assistantMarkdownCache.set(key, cached)
    return cached.segments
  }
  assistantMarkdownCacheStats.misses++
  const segments = Object.freeze(render().map(segment => Object.freeze(segment)))
  const bytes = 2 * (key.length + segments.reduce((total, segment) => total + segmentChars(segment), 0))
  if (bytes > ASSISTANT_MARKDOWN_CACHE_LIMITS.entryBytes) return segments
  assistantMarkdownCache.set(key, { segments, bytes })
  assistantMarkdownCacheStats.bytes += bytes
  for (const [oldest, entry] of assistantMarkdownCache) {
    if (assistantMarkdownCache.size <= ASSISTANT_MARKDOWN_CACHE_LIMITS.entries && assistantMarkdownCacheStats.bytes <= ASSISTANT_MARKDOWN_CACHE_LIMITS.bytes) break
    assistantMarkdownCache.delete(oldest)
    assistantMarkdownCacheStats.bytes -= entry.bytes
  }
  return segments
}

/** Current cache occupancy and lookups, for tests and diagnostics. */
export const getAssistantMarkdownCacheStats = () => ({ entries: assistantMarkdownCache.size, ...assistantMarkdownCacheStats })

/** Reuse the same top-level lexer contract for reply-tail deduplication. */
export function assistantArtifactReferences(text: string): ArtifactReference[] {
  if (!text.includes('<foxwarm-artifact')) return []
  return assistantTopLevelTokens(markdown.lexer(text)).flatMap(token => token.type === 'artifactReference' && token.reference ? [token.reference as ArtifactReference] : [])
}
