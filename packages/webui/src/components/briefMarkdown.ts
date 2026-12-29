import { splitCommitMarkers, type CodeCommitTarget } from '../commitMarker'
import { decorateReferences } from './referenceLinks'
import { renderAssistantMarkdownSegmentsWithSanitizer, type FileLinkRenderer, type HtmlSanitizer, type MarkdownDecorator, type MarkdownRenderSegment } from './markdownRenderer'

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
      if (references || fileLink) decorateReferences(renderer, inLink, references ? () => true : null, !!fileLink)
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
    // A single empty line between markers has no part of its own.
    const lines = source.split('\n')
    let next = 0
    return splitCommitMarkers(source).map((part): Part => {
      const own = (part.kind === 'markdown' ? part.text : part.raw).split('\n')
      while (next < lines.length && lines[next].replace(/\r$/, '') !== own[0].replace(/\r$/, '')) next++
      const first = next + 1
      next += own.length
      if (part.kind === 'commit') return { ...part, changed: changed(part.raw) }
      const markdown = part.kind === 'invalid' ? `\`\`\`\n${part.raw}\n\`\`\`` : part.text
      const rendered = renderAssistantMarkdownSegmentsWithSanitizer(markdown, previous ? () => '' : sanitize, undefined, false, fileLink, decorate, previous ? undefined : part.kind === 'invalid' ? first - 1 : first)
      return { kind: 'markdown', text: markdown, rendered }
    })
  }
  if (compare) render(baseline, true)
  const parts = render(text, false)
  return { parts, changes: Math.max(additions, deletions) }
}
