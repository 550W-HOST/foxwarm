import { PASTED_TEXT_CLOSE, PASTED_TEXT_OPEN } from './pastedText'
import { parseQuoteReference, parseUserTextSegments, serializeQuote, type QuoteReference } from './messageQuote'
import { parseStoredReference, referenceName, serializeReference, withoutNotify, type MessageReference } from './messageReference'

export type ComposerTextSegment = { type: 'text'; text: string }
export type ComposerPastedTextSegment = { type: 'pasted-text'; id: string; text: string }
export type ComposerAttachmentSegment = {
  type: 'attachment'
  ref: string
  name: string
  mimeType: string
  size: number
}
export type ComposerQuoteSegment = { type: 'quote'; id: string; reference: QuoteReference; text: string }
/** Something picked from the @ menu. `shown` is a path as it was picked, such as `laptop:~/app`, when that differs from its name. */
export type ComposerReferenceSegment = { type: 'reference'; id: string; reference: MessageReference; shown?: string }
export type ComposerDraftSegment = ComposerTextSegment | ComposerPastedTextSegment | ComposerAttachmentSegment | ComposerQuoteSegment | ComposerReferenceSegment
export type ComposerDraft = { version: 1; segments: ComposerDraftSegment[] }

const DRAFT_VERSION = 1
const STRUCTURED_DRAFT_PREFIX = 'composer_draft_v1_'
const LEGACY_DRAFT_PREFIX = 'draft_'

export function normalizeComposerDraftSegments(segments: readonly ComposerDraftSegment[]): ComposerDraftSegment[] {
  const normalized: ComposerDraftSegment[] = []
  for (const segment of segments) {
    if (segment.type === 'text') {
      const previous = normalized[normalized.length - 1]
      if (previous?.type === 'text') previous.text += segment.text
      else normalized.push({ type: 'text', text: segment.text })
      continue
    }
    if (segment.type === 'pasted-text') normalized.push({ type: 'pasted-text', id: segment.id, text: segment.text })
    else if (segment.type === 'quote') normalized.push({ type: 'quote', id: segment.id, reference: segment.reference, text: segment.text })
    else if (segment.type === 'reference') normalized.push({ type: 'reference', id: segment.id, reference: segment.reference, ...(segment.shown ? { shown: segment.shown } : {}) })
    else normalized.push({ type: 'attachment', ref: segment.ref, name: segment.name, mimeType: segment.mimeType, size: segment.size })
  }
  return normalized.length > 0 ? normalized : [{ type: 'text', text: '' }]
}

export function makePlainComposerDraft(text = ''): ComposerDraft {
  return { version: DRAFT_VERSION, segments: [{ type: 'text', text }] }
}

export function makeComposerDraft(segments: readonly ComposerDraftSegment[]): ComposerDraft {
  return { version: DRAFT_VERSION, segments: normalizeComposerDraftSegments(segments) }
}

export function serializeComposerDraft(draft: ComposerDraft): string {
  return draft.segments.map(segment => {
    if (segment.type === 'text') return segment.text
    if (segment.type === 'pasted-text') return `${PASTED_TEXT_OPEN}${segment.text}${PASTED_TEXT_CLOSE}`
    if (segment.type === 'quote') return serializeQuote(segment.reference, segment.text)
    if (segment.type === 'reference') return serializeReference(segment.reference)
    return `<attachment-ref ref="${segment.ref}" />`
  }).join('')
}

/** The Sessions ticked to receive this message too. */
export const notifiedSessions = (draft: ComposerDraft): string[] => [...new Set(draft.segments.flatMap(segment =>
  segment.type === 'reference' && segment.reference.kind === 'session' && segment.reference.notify ? [segment.reference.session] : []))]

export const isEmptyDraft = (draft: ComposerDraft): boolean => !draft.segments.some(segment => segment.type !== 'text' || segment.text.trim())

/** A draft in one line for lists: references and attachments by name. */
export const composerDraftPreview = (draft: ComposerDraft): string => draft.segments.map(segment =>
  segment.type === 'attachment' ? ` ${segment.name} ` : segment.type === 'reference' ? segment.shown || referenceName(segment.reference)
    : segment.type === 'text' ? segment.text : ` ${segment.text} `).join('').trim()

/** Separates restored content from text the user wrote while it was being sent. */
const RESTORE_SEPARATOR = '\n'

/**
 * Puts the content of a failed send back in front of `current` (what the user wrote meanwhile),
 * separated by a line break. `offset` is how far the existing content moved.
 */
export function prependSubmittedDraft(submitted: ComposerDraft, current: ComposerDraft): { draft: ComposerDraft; offset: number } {
  const hasCurrent = serializeComposerDraft(current).trim().length > 0 || current.segments.some(segment => segment.type !== 'text')
  if (!hasCurrent) return { draft: makeComposerDraft(submitted.segments), offset: serializeComposerDraft(submitted).length }
  const draft = makeComposerDraft([...submitted.segments, { type: 'text', text: RESTORE_SEPARATOR }, ...current.segments])
  return { draft, offset: serializeComposerDraft(submitted).length + RESTORE_SEPARATOR.length }
}

/**
 * What remains of `current` once restored content that arrived after all is taken off its start,
 * with the whitespace after it. Null unless `current` starts with exactly that content, ending at
 * whitespace or the end of the draft: anything edited in it means the draft is the user's now.
 */
export function removeSubmittedDraft(current: ComposerDraft, submitted: ComposerDraft): ComposerDraft | null {
  const sent = normalizeComposerDraftSegments(submitted.segments)
  const live = normalizeComposerDraftSegments(current.segments)
  if (sent[sent.length - 1]?.type === 'text' && (sent[sent.length - 1] as ComposerTextSegment).text === '') sent.pop()
  let rest: ComposerDraftSegment[] = live.slice(sent.length)
  for (let index = 0; index < sent.length; index++) {
    const expected = sent[index], actual = live[index]
    if (!actual || actual.type !== expected.type) return null
    if (expected.type === 'text') {
      const text = (actual as ComposerTextSegment).text
      if (index < sent.length - 1 ? text !== expected.text : !text.startsWith(expected.text)) return null
      if (index === sent.length - 1) rest = [{ type: 'text', text: text.slice(expected.text.length) }, ...rest]
    } else if (expected.type === 'pasted-text' || expected.type === 'quote') {
      if ((actual as ComposerPastedTextSegment | ComposerQuoteSegment).id !== expected.id || (actual as ComposerPastedTextSegment | ComposerQuoteSegment).text !== expected.text) return null
    } else if (expected.type === 'reference') {
      if ((actual as ComposerReferenceSegment).id !== expected.id || serializeReference((actual as ComposerReferenceSegment).reference) !== serializeReference(expected.reference)) return null
    } else if ((actual as ComposerAttachmentSegment).ref !== expected.ref) return null
  }
  const following = serializeComposerDraft(makeComposerDraft(rest))
  if (following && !/^\s/.test(following)) return null
  if (rest[0]?.type === 'text') rest[0] = { type: 'text', text: rest[0].text.replace(/^\s+/, '') }
  const remainder = makeComposerDraft(rest)
  return serializeComposerDraft(remainder).trim() || remainder.segments.some(segment => segment.type !== 'text')
    ? remainder
    : makePlainComposerDraft()
}

export function getPlainComposerDraftText(draft: ComposerDraft): string | null {
  return draft.segments.length === 1 && draft.segments[0].type === 'text'
    ? draft.segments[0].text
    : null
}

export function canConvertPasteToBlock(text: string): boolean {
  if (text.includes(PASTED_TEXT_CLOSE)) return false
  const characterCount = Array.from(text).length
  const lineCount = text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length
  return characterCount >= 1000 || lineCount >= 10
}

/**
 * Copied text with its references as chips, never ticked to send. Text from a draft (`own`) also
 * gets its pasted blocks back, and the text around them follows the size rule on its own.
 */
export function pastedDraftSegments(text: string, newId: () => string, own = false): ComposerDraftSegment[] {
  return parseUserTextSegments(text).map(segment => {
    if (segment.kind === 'reference') return { type: 'reference', id: newId(), reference: withoutNotify(segment.reference) }
    if (segment.kind === 'quote') return { type: 'text', text: segment.raw }
    if (segment.kind === 'pasted-text') return own ? { type: 'pasted-text', id: newId(), text: segment.text } : { type: 'text', text: `${PASTED_TEXT_OPEN}${segment.text}${PASTED_TEXT_CLOSE}` }
    return own && canConvertPasteToBlock(segment.text) ? { type: 'pasted-text', id: newId(), text: segment.text } : { type: 'text', text: segment.text }
  })
}

function isStructuredDraft(value: unknown): value is ComposerDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const candidate = value as Partial<ComposerDraft>
  if (candidate.version !== DRAFT_VERSION || !Array.isArray(candidate.segments)) return false
  return candidate.segments.every(segment => {
    if (!segment || typeof segment !== 'object' || Array.isArray(segment)) return false
    const item = segment as Partial<ComposerDraftSegment>
    if (item.type === 'text') return typeof item.text === 'string'
    if (item.type === 'quote' && (typeof item.reference !== 'string' || !parseQuoteReference(item.reference))) return false
    if (item.type === 'pasted-text' || item.type === 'quote') return (
      typeof item.id === 'string'
      && item.id.length > 0
      && item.id.length <= 160
      && typeof item.text === 'string'
    )
    if (item.type === 'reference') return typeof item.id === 'string' && item.id.length > 0 && item.id.length <= 160
      && (item.shown === undefined || typeof item.shown === 'string') && !!parseStoredReference(item.reference)
    return item.type === 'attachment'
      && typeof item.ref === 'string'
      && /^attachment[1-9]\d*$/.test(item.ref)
      && typeof item.name === 'string'
      && item.name.length > 0
      && item.name.length <= 1024
      && typeof item.mimeType === 'string'
      && item.mimeType.length <= 255
      && typeof item.size === 'number'
      && Number.isFinite(item.size)
      && item.size >= 0
  })
}

/** A draft from storage in the saved shape (`{ version, segments }`), or null when malformed. */
export function parseStoredComposerDraft(value: unknown): ComposerDraft | null {
  return isStructuredDraft(value) ? makeComposerDraft(value.segments) : null
}

export function loadComposerDraft(sessionId: string): ComposerDraft {
  const structuredKey = `${STRUCTURED_DRAFT_PREFIX}${sessionId}`
  const rawStructured = localStorage.getItem(structuredKey)
  if (rawStructured) {
    try {
      const parsed: unknown = JSON.parse(rawStructured)
      if (isStructuredDraft(parsed)) return makeComposerDraft(parsed.segments)
    } catch {
      // Fall through to the legacy plain-text draft.
    }
  }
  return makePlainComposerDraft(localStorage.getItem(`${LEGACY_DRAFT_PREFIX}${sessionId}`) || '')
}

export function persistComposerDraft(sessionId: string, draft: ComposerDraft): void {
  const structuredKey = `${STRUCTURED_DRAFT_PREFIX}${sessionId}`
  const legacyKey = `${LEGACY_DRAFT_PREFIX}${sessionId}`
  const serialized = serializeComposerDraft(draft)
  if (serialized.length === 0) {
    localStorage.removeItem(structuredKey)
    localStorage.removeItem(legacyKey)
    return
  }
  localStorage.setItem(structuredKey, JSON.stringify(makeComposerDraft(draft.segments)))
  localStorage.removeItem(legacyKey)
}

/** Whether this browser keeps an unsent draft for the Session. */
export function hasComposerDraft(sessionId: string): boolean {
  try {
    return serializeComposerDraft(loadComposerDraft(sessionId)).length > 0
  } catch {
    return false
  }
}

export function clearComposerDraft(sessionId: string): void {
  localStorage.removeItem(`${STRUCTURED_DRAFT_PREFIX}${sessionId}`)
  localStorage.removeItem(`${LEGACY_DRAFT_PREFIX}${sessionId}`)
}
