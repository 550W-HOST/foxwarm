// Quotes of earlier messages inside a user message.
//
// Wire form, part of the message's own text:
//   <quote msg="97372">excerpt</quote>          one message
//   <quote msg="97370-97372">excerpt</quote>    a selection across messages
//   <quote block="B#2324">excerpt</quote>       a CTX-BLOCK summary
//   <quote file="/work/a.md" node="box" lines="22-24">excerpt</quote>     part of a file
//   <quote file="/work/a.png" node="box" region="620,40,240,110"></quote>  a place in an image, in its pixels
//   <quote brief="tidepool/release" lines="9">excerpt</quote>              part of a Session's brief
// A document quote whose text has changed since says state="changed" and names no lines; one sent
// without looking at the document again says state="unchecked", with the lines it was written at.
// Inside the excerpt only the quote tags themselves are escaped, so every other character stays
// as it was read: `<quote` and `</quote` become `&lt;quote` and `&lt;/quote`, and text that already
// looks like such an escape gets one more `amp;`.
import { escapeAttribute, findReference, mayHoldReference, referenceName, unescapeAttribute, type MessageReference } from './messageReference'
import { PASTED_TEXT_CLOSE, PASTED_TEXT_OPEN, parsePastedTextSegments, type PastedTextSegment } from './pastedText'

/** `97372`, `97370-97372` or `B#2324`: what follows `msg#` for messages, a block's own name otherwise. */
export type QuoteReference = string
export type QuoteTarget = { kind: 'message'; start: number; end: number } | { kind: 'block'; id: number }

/** What a note on a document quotes: a file on a Node, or a Session's brief. */
export interface DocumentQuote {
  file?: string
  node?: string
  brief?: string
  /** `22` or `22-24`, in the document's source. */
  lines?: string
  /** `x,y` or `x,y,width,height` in the image's own pixels. */
  region?: string
  changed?: boolean
  /** The lines are those at the time of writing; the document may have changed since. */
  unchecked?: boolean
}

export function serializeDocumentQuote(source: DocumentQuote, text: string): string {
  const attributes: Array<[string, string | undefined]> = [
    ['file', source.file], ['node', source.node], ['brief', source.brief],
    ['lines', source.changed ? undefined : source.lines], ['region', source.region], ['state', source.changed ? 'changed' : source.unchecked ? 'unchecked' : undefined],
  ]
  return `<quote${attributes.map(([name, value]) => value ? ` ${name}="${escapeAttribute(value)}"` : '').join('')}>${escapeQuoteText(text)}${QUOTE_CLOSE}`
}

function parseDocumentQuote(attributes: string): DocumentQuote | null {
  const values: Record<string, string> = {}
  for (const [, name, value] of attributes.matchAll(/([a-z]+)="([^"<>]*)"/g)) {
    if (name in values) return null
    values[name] = unescapeAttribute(value)
  }
  const { file, node, brief, lines, region, state } = values
  if (!file === !brief || (brief && (node || region))) return null
  if (lines !== undefined && !/^[1-9]\d{0,8}(?:-[1-9]\d{0,8})?$/.test(lines) || region !== undefined && !/^\d{1,6},\d{1,6}(?:,\d{1,6},\d{1,6})?$/.test(region) || state !== undefined && state !== 'changed' && state !== 'unchecked') return null
  return { ...(file ? { file } : { brief }), ...(node ? { node } : {}), ...(lines ? { lines } : {}), ...(region ? { region } : {}), ...(state === 'changed' ? { changed: true } : state ? { unchecked: true } : {}) }
}

/** A document quote's name in one line of text: the file's name, or the Session whose brief it is. */
export const documentQuoteName = (source: DocumentQuote): string => source.file ? source.file.split(/[\\/]/).pop() || source.file : source.brief ?? ''

/** Characters (code points) kept of a selection and of a whole quoted message. */
export const QUOTE_SELECTION_LIMIT = 1000
export const QUOTE_MESSAGE_LIMIT = 200

const QUOTE_CLOSE = '</quote>'

export function parseQuoteReference(reference: string): QuoteTarget | null {
  const block = /^B#([1-9]\d{0,15})$/.exec(reference)
  if (block) return Number.isSafeInteger(Number(block[1])) ? { kind: 'block', id: Number(block[1]) } : null
  const range = /^([1-9]\d{0,15})(?:-([1-9]\d{0,15}))?$/.exec(reference)
  if (!range) return null
  const start = Number(range[1])
  const end = range[2] === undefined ? start : Number(range[2])
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && (range[2] === undefined || end > start) ? { kind: 'message', start, end } : null
}

export const messageQuoteReference = (start: number, end = start): QuoteReference => start === end ? String(start) : `${start}-${end}`

/** The reference as it is written elsewhere: `msg#97372` or `B#2324`. */
export const formatQuoteReference = (reference: QuoteReference): string => reference.startsWith('B#') ? reference : `msg#${reference}`

const escapeQuoteText = (text: string) => text
  .replace(/&(?=(?:amp;)*lt;\/?quote\b)/g, '&amp;')
  .replace(/<(?=\/?quote\b)/g, '&lt;')
const unescapeQuoteText = (text: string) => text
  .replace(/&lt;(?=\/?quote\b)/g, '<')
  .replace(/&amp;(?=(?:amp;)*lt;\/?quote\b)/g, '&')

export function serializeQuote(reference: QuoteReference, text: string): string {
  return `<quote ${reference.startsWith('B#') ? 'block' : 'msg'}="${reference}">${escapeQuoteText(text)}${QUOTE_CLOSE}`
}

/** Tidies an excerpt and cuts it to `limit` code points; a cut ends in an ellipsis. */
export function clipQuoteText(text: string, limit: number): string {
  const tidy = text.replace(/\r\n?/g, '\n').replace(/[^\S\n]+$/gm, '').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').trimEnd()
  const characters = Array.from(tidy)
  return characters.length <= limit ? tidy : `${characters.slice(0, limit).join('').trimEnd()}…`
}

/** `reference` names a message or block; a document quote has `document` and an empty reference. */
export type UserTextSegment = PastedTextSegment | { kind: 'reference'; reference: MessageReference; raw: string } | { kind: 'quote'; reference: QuoteReference; document?: DocumentQuote; text: string; raw: string }

/**
 * A user's text as ordinary text, pasted blocks, quotes and references. The first opening tag owns
 * what it encloses, so a quote or reference inside a pasted block, or a pasted-text tag inside a
 * quote, is plain content. Text that only resembles one stays text; pasted blocks keep their own rule
 * (`parsePastedTextSegments`: one malformed wrapper leaves them all as text).
 */
export function parseUserTextSegments(text: string): UserTextSegment[] {
  if (!text.includes('<quote ') && !mayHoldReference(text)) return parsePastedTextSegments(text)
  return scanSegments(text, true) ?? scanSegments(text, false)!
}

function scanSegments(text: string, pasted: boolean): UserTextSegment[] | null {
  const openings = /<quote (?:(msg|block)="([^"<>]{1,40})"|((?:file|brief)="[^"<>]{1,8192}"(?: (?:node|lines|region|state)="[^"<>]{1,400}")*))>/g
  const segments: UserTextSegment[] = []
  let cursor = 0
  let from = 0
  const push = (segment: UserTextSegment, start: number, end: number) => {
    if (start > cursor) segments.push({ kind: 'text', text: text.slice(cursor, start) })
    segments.push(segment)
    cursor = from = end
  }
  for (;;) {
    const pastedAt = pasted ? text.indexOf(PASTED_TEXT_OPEN, from) : -1
    openings.lastIndex = from
    const opening = openings.exec(text)
    const found = findReference(text, from)
    if (found && (pastedAt < 0 || found.start < pastedAt) && (!opening || found.start < opening.index)) {
      push({ kind: 'reference', reference: found.reference, raw: text.slice(found.start, found.end) }, found.start, found.end)
      continue
    }
    if (pastedAt >= 0 && (!opening || pastedAt < opening.index)) {
      const start = pastedAt + PASTED_TEXT_OPEN.length
      const close = text.indexOf(PASTED_TEXT_CLOSE, start)
      if (close < 0) return null
      const content = text.slice(start, close)
      if (content.includes(PASTED_TEXT_OPEN)) return null
      push({ kind: 'pasted-text', text: content }, pastedAt, close + PASTED_TEXT_CLOSE.length)
      continue
    }
    if (!opening) break
    const start = opening.index + opening[0].length
    const close = text.indexOf(QUOTE_CLOSE, start)
    const content = close < 0 ? '' : text.slice(start, close)
    const document = opening[3] ? parseDocumentQuote(opening[3]) : undefined
    const reference = opening[2] ?? ''
    if (close < 0 || /<\/?quote\b/.test(content) || (opening[3] ? !document : (opening[1] === 'block') !== reference.startsWith('B#') || !parseQuoteReference(reference))) {
      from = start
      continue
    }
    const end = close + QUOTE_CLOSE.length
    push({ kind: 'quote', reference, ...(document ? { document } : {}), text: unescapeQuoteText(content), raw: text.slice(opening.index, end) }, opening.index, end)
  }
  if (cursor < text.length || !segments.length) segments.push({ kind: 'text', text: text.slice(cursor) })
  return segments
}

/** The user's own words of a message for one-line previews, references as their names; a message of only quotes keeps their text. */
export function withoutQuotes(text: string): string {
  if (!text.includes('<quote ') && !mayHoldReference(text)) return text
  const segments = parseUserTextSegments(text)
  const own = segments.map(segment => segment.kind === 'quote' ? ' ' : segment.kind === 'reference' ? referenceName(segment.reference) : segment.kind === 'text' ? segment.text : `${PASTED_TEXT_OPEN}${segment.text}${PASTED_TEXT_CLOSE}`).join('')
  return own.trim() ? own : segments.map(segment => segment.kind === 'quote' ? segment.text || (segment.document ? documentQuoteName(segment.document) : formatQuoteReference(segment.reference)) : '').join(' ')
}
