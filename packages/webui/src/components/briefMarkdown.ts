import { parseSearchReference } from '../globalSearch'
import { inlineCodeFileHref } from '../inlineCodePaths'
import type { MarkdownDecorator } from './markdownRenderer'

// A Session in the main Agent can have a single-component ID.
// The shared search parser validates the full match, including range order and safe integers.
const reference = /(?<![\w./-])(?:task_[0-9a-f]{12}|(?:(?:sessionId=)?[\w.-]+(?:\/[\w.-]+)?[ \t]+)?msg#\d+(?:-\d+)?)(?![\w-])/gi
const file = /(?<![\p{L}\p{N}_\-./\\@+])(?:[A-Za-z]:)?[\p{L}\p{N}_\-./\\@+]+:\d+(?:[-:]\d+)?(?![\w-])/gu
const candidate = new RegExp(`${reference.source}|${file.source}`, 'giu')
const exact = new RegExp(`^${reference.source}$`, 'i')

/** Runs on Marked's leaf text, before sanitization. Links and fenced code stay opaque. */
export const briefReferences: MarkdownDecorator = (renderer, inLink) => {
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
    for (const match of token.text.matchAll(candidate)) {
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
  renderer.codespan = token => {
    const html = code(token)
    if (rawLink || inLink() || !exact.test(token.text) || !parseSearchReference(token.text)) return html
    return link(token.text, html)
  }
}
