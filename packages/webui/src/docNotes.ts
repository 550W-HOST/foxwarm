// Notes on a document, kept in this browser until they are sent. They belong to the Session they
// will go to, like its composer draft; notes written where no Session is chosen yet wait under ''.
import { useMemo, useSyncExternalStore } from 'react'
import { personalKey } from './memberAccess'
import { documentQuoteName, serializeDocumentQuote, type DocumentQuote } from './messageQuote'

export interface DocNote extends DocumentQuote {
  id: string
  /** The quoted text; empty for a place in an image or a whole file. */
  quote: string
  /** The source text of `lines`, by which a new version is searched. */
  source?: string
  comment: string
}

export const MAX_NOTES = 50
export const NOTE_COMMENT_LIMIT = 2000
const SOURCE_LIMIT = 4000

const PREFIX = personalKey('foxwarm_doc_notes_v1') + ':'
const cache = new Map<string, readonly DocNote[]>()
const listeners = new Set<() => void>()
const NONE: readonly DocNote[] = []
const text = (value: unknown) => typeof value === 'string'

export function readNotes(session: string): readonly DocNote[] {
  const cached = cache.get(session)
  if (cached) return cached
  let notes = NONE
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PREFIX + session) || '[]')
    if (Array.isArray(saved)) notes = saved.filter(note => note && text(note.id) && text(note.quote) && text(note.comment) && (text(note.file) || text(note.brief)))
  } catch { /* Browser storage unavailable or damaged: start empty. */ }
  cache.set(session, notes)
  return notes
}

/** False when the browser can't keep the notes; the previous ones stay. */
function write(session: string, notes: readonly DocNote[]): boolean {
  try {
    if (notes.length) localStorage.setItem(PREFIX + session, JSON.stringify(notes))
    else localStorage.removeItem(PREFIX + session)
  } catch { return false }
  cache.set(session, notes)
  for (const listener of listeners) listener()
  return true
}

if (typeof window !== 'undefined') window.addEventListener?.('storage', event => {
  if (event.key !== null && !event.key.startsWith(PREFIX)) return
  if (event.key === null) cache.clear()
  else cache.delete(event.key.slice(PREFIX.length))
  for (const listener of listeners) listener()
})
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export const sameDocument = (a: DocumentQuote, b: DocumentQuote) => a.brief !== undefined || b.brief !== undefined ? a.brief === b.brief : a.file === b.file && a.node === b.node

/** A Session's notes, or only those on one document. */
export function useNotes(session: string, document?: DocumentQuote): readonly DocNote[] {
  const notes = useSyncExternalStore(subscribe, () => readNotes(session))
  return useMemo(() => document ? notes.filter(note => sameDocument(note, document)) : notes, [notes, document])
}

export function addNote(session: string, note: Omit<DocNote, 'id'>): boolean {
  const notes = readNotes(session)
  if (notes.length >= MAX_NOTES) return false
  const { source, ...rest } = note
  return write(session, [...notes, { ...rest, ...(source && source.length <= SOURCE_LIMIT ? { source } : {}), id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` }])
}
export const updateNotes = (session: string, change: (note: DocNote) => DocNote): boolean => {
  const before = readNotes(session)
  const after = before.map(change)
  return after.every((note, index) => note === before[index]) || write(session, after)
}
export const removeNotes = (session: string, ids: ReadonlySet<string>): boolean => write(session, readNotes(session).filter(note => !ids.has(note.id)))

/** Gives notes to another Session; false when it has no room or the browser can't keep them. */
export function moveNotes(from: string, to: string, ids: ReadonlySet<string>): boolean {
  const moving = readNotes(from).filter(note => ids.has(note.id))
  if (!moving.length || from === to) return true
  if (readNotes(to).length + moving.length > MAX_NOTES || !write(to, [...readNotes(to), ...moving])) return false
  return removeNotes(from, ids)
}

/** The notes as message text: each quote, then what was written about it. */
export const serializeNotes = (notes: readonly DocNote[]): string =>
  notes.map(note => `${serializeDocumentQuote(note, note.quote)}\n${note.comment.trim()}`).join('\n\n')

export const noteDocumentName = documentQuoteName

export const parseLines = (lines: string | undefined): { start: number; end: number } | null => {
  const match = /^(\d+)(?:-(\d+))?$/.exec(lines ?? '')
  return match ? { start: Number(match[1]), end: Number(match[2] ?? match[1]) } : null
}
export const formatLines = (start: number, end = start) => end > start ? `${start}-${end}` : String(start)

const splitLines = (value: string) => value.replace(/\r\n?/g, '\n').split('\n')
export const sourceLines = (value: string, lines: string | undefined): string | undefined => {
  const range = parseLines(lines)
  return range ? splitLines(value).slice(range.start - 1, range.end).join('\n') : undefined
}

const compact = (value: string) => value.replace(/\s+/g, '')

/**
 * Finds a note's text in the document as it is now: the same source lines where they were, then
 * the one place that has them, then the one place that has the quoted words. Without a single
 * match the note is `changed`: it keeps its quote and names no place.
 */
export function relocateNote(note: DocNote, document: string): DocNote {
  if (!note.quote || note.lines === undefined && !note.changed) return note
  const settle = (lines: string): DocNote => {
    if (note.lines === lines && !note.changed) return note
    const { changed: _, ...rest } = note
    return { ...rest, lines, source: sourceLines(document, lines) }
  }
  const all = splitLines(document)
  if (note.source !== undefined) {
    const wanted = note.source.split('\n')
    const at = (index: number) => wanted.every((line, offset) => all[index + offset] === line)
    const start = parseLines(note.lines)?.start
    if (start && at(start - 1)) return settle(formatLines(start, start + wanted.length - 1))
    const found = all.flatMap((_, index) => at(index) ? [index + 1] : []).slice(0, 2)
    if (found.length === 1) return settle(formatLines(found[0], found[0] + wanted.length - 1))
  }
  const words = compact(note.quote.replace(/…$/, ''))
  let joined = ''
  const starts = all.map(line => { const start = joined.length; joined += compact(line); return start })
  const first = words ? joined.indexOf(words) : -1
  if (first >= 0 && joined.indexOf(words, first + 1) < 0) {
    const lineOf = (offset: number) => starts.findLastIndex((start, index) => start <= offset && compact(all[index]) !== '') + 1
    return settle(formatLines(lineOf(first), lineOf(first + words.length - 1)))
  }
  return note.changed ? note : { ...note, changed: true }
}
