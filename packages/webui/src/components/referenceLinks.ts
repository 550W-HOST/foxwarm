// References written in prose (`msg#N`, `B#N`, a Task ID, with or without their Session) become
// links. The Session brief and the replies in Chat share this recognition.
import { createContext } from 'react'
import { parseSearchReference, type SearchReference } from '../globalSearch'
import { inlineCodeFileHref } from '../inlineCodePaths'
import type { MarkdownDecorator } from './markdownRenderer'

export const REFERENCE_ATTRIBUTE = 'data-reference'

// An unqualified word before msg# is prose. Only a copied prefix or an Agent/Session ID
// identifies another Session. The shared search parser validates the sequence range.
const reference = /(?<![\w./-])(?:task_[0-9a-f]{12}|(?:(?:sessionId=(?:[\w-]+\/)?|[\w-]+\/)[\p{L}\p{N}_.@+-]+[ \t]+)?(?:msg#\d+(?:-\d+)?|B#\d+))(?![\w-])/giu
const file = /(?<![\p{L}\p{N}_\-./\\@+])(?:[A-Za-z]:)?[\p{L}\p{N}_\-./\\@+]+:\d+(?:[-:]\d+)?(?![\w-])/gu
const candidate = new RegExp(`${reference.source}|${file.source}`, 'giu')
const exact = new RegExp(`^${reference.source}$`, 'iu')

/**
 * Runs on Marked's leaf text and inline code, before sanitization. Links and fenced code stay
 * opaque, and math never reaches these renderers. `accepts` picks the references that can be
 * opened here (null links none); `files` also links file lines in prose.
 */
export function decorateReferences(renderer: Parameters<MarkdownDecorator>[0], inLink: () => boolean, accepts: ((ref: SearchReference) => boolean) | null, files: boolean) {
  const text = renderer.text.bind(renderer)
  const code = renderer.codespan.bind(renderer)
  const rawHtml = renderer.html.bind(renderer)
  let rawLink = false
  renderer.html = token => {
    if (/^<a\b/i.test(token.raw)) rawLink = true
    if (/^<\/a>/i.test(token.raw)) rawLink = false
    return rawHtml(token)
  }
  const link = (value: string, label: string) => `<a href="#" ${REFERENCE_ATTRIBUTE}="${value}" class="foxwarm-ref">${label}</a>`
  const accepted = (value: string) => {
    const ref = accepts && parseSearchReference(value)
    return !!ref && accepts(ref)
  }
  const pattern = accepts ? files ? candidate : reference : file
  renderer.text = token => {
    if (rawLink || inLink() || token.type !== 'text' || token.tokens || token.escaped) return text(token)
    const plain = (value: string) => text({ ...token, text: value, raw: value })
    let result = '', offset = 0
    for (const match of token.text.matchAll(pattern)) {
      const value = match[0]
      const ref = accepted(value)
      const href = files ? inlineCodeFileHref(value) : null
      if (!ref && !href) continue
      result += plain(token.text.slice(offset, match.index))
      result += ref ? link(value, plain(value)) : renderer.link({ type: 'link', raw: value, href: value!, text: value, tokens: [{ type: 'text', text: value, raw: value }], title: null })
      offset = match.index + value.length
    }
    return offset ? result + plain(token.text.slice(offset)) : text(token)
  }
  if (!accepts) return
  renderer.codespan = token => {
    const html = code(token)
    if (rawLink || inLink() || !exact.test(token.text) || !accepted(token.text)) return html
    return link(token.text, html)
  }
}

/** The references a Chat can open from its replies. */
export interface ReferenceLinks {
  /** Names everything `accepts` depends on, for the rendered-output cache. */
  key: string
  accepts: (ref: SearchReference) => boolean
  open: (ref: SearchReference) => void
}

/** Null or absent where references stay plain text. */
export const ReferenceLinksContext = createContext<ReferenceLinks | null>(null)
