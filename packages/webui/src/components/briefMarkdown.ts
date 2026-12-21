import { parseSearchReference } from '../globalSearch'
import { inlineCodeFileHref } from '../inlineCodePaths'
import { splitCommitMarkers, type CodeCommitTarget } from '../commitMarker'
import { renderAssistantMarkdownSegmentsWithSanitizer, type FileLinkRenderer, type HtmlSanitizer, type MarkdownDecorator, type MarkdownRenderSegment } from './markdownRenderer'

// An unqualified word before msg# is prose. Only a copied prefix or an Agent/Session ID
// identifies another Session. The shared search parser validates the sequence range.
const reference = /(?<![\w./-])(?:task_[0-9a-f]{12}|(?:(?:sessionId=(?:[\w-]+\/)?|[\w-]+\/)[\p{L}\p{N}_.@+-]+[ \t]+)?msg#\d+(?:-\d+)?)(?![\w-])/giu
const file = /(?<![\p{L}\p{N}_\-./\\@+])(?:[A-Za-z]:)?[\p{L}\p{N}_\-./\\@+]+:\d+(?:[-:]\d+)?(?![\w-])/gu
const candidate = new RegExp(`${reference.source}|${file.source}`, 'giu')
const exact = new RegExp(`^${reference.source}$`, 'iu')

/** Runs on Marked's leaf text, before sanitization. Links and fenced code stay opaque. */
function briefReferences(renderer: Parameters<MarkdownDecorator>[0], inLink: () => boolean, work: boolean, files: boolean) {
  const text = renderer.text.bind(renderer)
  const code = renderer.codespan.bind(renderer)
  const rawHtml = renderer.html.bind(renderer)
  let rawLink = false
  renderer.html = token => {
    if (/^<a\b/i.test(token.raw)) rawLink = true
    if (/^<\/a>/i.test(token.raw)) rawLink = false
    return rawHtml(token)
  }
  const link = (value: string, label: string) => `<a href="#" data-brief-ref="${value}" class="foxwarm-brief-ref">${label}</a>`
  renderer.text = token => {
    if (rawLink || inLink() || token.type !== 'text' || token.tokens || token.escaped) return text(token)
    const plain = (value: string) => text({ ...token, text: value, raw: value })
    let result = '', offset = 0
    for (const match of token.text.matchAll(work && files ? candidate : work ? reference : file)) {
      const value = match[0]
      const ref = parseSearchReference(value)
      const href = inlineCodeFileHref(value)
      if (!ref && !href) continue
      result += plain(token.text.slice(offset, match.index))
      result += ref ? link(value, plain(value)) : renderer.link({ type: 'link', raw: value, href: value, text: value, tokens: [{ type: 'text', text: value, raw: value }], title: null })
      offset = match.index + value.length
    }
    return offset ? result + plain(token.text.slice(offset)) : text(token)
  }
  if (!work) return
  renderer.codespan = token => {
    const html = code(token)
    if (rawLink || inLink() || !exact.test(token.text) || !parseSearchReference(token.text)) return html
    return link(token.text, html)
  }
}

type Part = { kind: 'markdown'; text: string; rendered: MarkdownRenderSegment[] } | { kind: 'commit'; target: CodeCommitTarget; changed: boolean }

/** Compare a multiset of blocks. Moving a row is free; replacing one counts once. */
export function renderBrief(text: string, baseline: string | undefined, references: boolean, fileLink?: FileLinkRenderer, sanitize?: HtmlSanitizer) {
  const remaining = new Map<string, number>()
  let additions = 0, deletions = 0
  const compare = baseline !== undefined && baseline !== text
  function render(source: string, previous: boolean) {
    const changed = (value: string) => {
      if (!compare) return false
      const key = value.replace(/\s+/g, ' ').trim()
      if (!key) return false
      const count = remaining.get(key) ?? 0
      if (previous) {
        remaining.set(key, count + 1)
        deletions++
      } else if (count) {
        remaining.set(key, count - 1)
        deletions--
      } else {
        additions++
        return true
      }
      return false
    }
    const decorate: MarkdownDecorator = (renderer, inLink) => {
      if (references || fileLink) briefReferences(renderer, inLink, references, !!fileLink)
      if (!compare) return
      const mark = (html: string, key: string) => changed(key) ? html.replace(/^<(\w+)/, '<$1 data-brief-changed=""') : html
      const { paragraph, heading, tablerow, listitem } = renderer
      let listDepth = 0
      renderer.paragraph = token => {
        const html = paragraph.call(renderer, token)
        return listDepth ? html : mark(html, token.text)
      }
      renderer.heading = token => mark(heading.call(renderer, token), token.text)
      renderer.tablerow = token => mark(tablerow.call(renderer, token), token.text.replace(/<[^>]*>/g, ' '))
      renderer.listitem = item => {
        listDepth++
        const html = listitem.call(renderer, item)
        listDepth--
        const own = item.tokens.filter(token => token.type !== 'list')
        const key = own.map(token => token.raw).join(' ')
        if (own.length === item.tokens.length) return mark(html, key)
        // A parent li also contains the child list. Mark only its leading content.
        return changed(key) ? html.replace(/^(<li\b[^>]*>)([\s\S]*?)(?=<(?:ul|ol)\b)/, '$1<div data-brief-changed="">$2</div>') : html
      }
    }
    return splitCommitMarkers(source).map((part): Part => {
      if (part.kind === 'commit') return { ...part, changed: changed(part.raw) }
      const markdown = part.kind === 'invalid' ? `\`\`\`\n${part.raw}\n\`\`\`` : part.text
      const rendered = renderAssistantMarkdownSegmentsWithSanitizer(markdown, previous ? () => '' : sanitize, undefined, false, fileLink, decorate)
      return { kind: 'markdown', text: markdown, rendered }
    })
  }
  if (compare) render(baseline, true)
  const parts = render(text, false)
  return { parts, changes: Math.max(additions, deletions) }
}
