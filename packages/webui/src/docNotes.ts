// Notes on a document, kept in this browser until they are sent. They belong to the Session they
// will go to, like its composer draft; notes written where no Session is chosen yet wait under ''.
import { useMemo, useSyncExternalStore } from 'react'
import { ownStorageKey, watchLoginChange } from './pendingStore'
import { documentQuoteName, serializeDocumentQuote, type DocumentQuote } from './messageQuote'

export interface DocNote extends DocumentQuote {
  id: string
  /** The quoted text; empty for a place in an image or a whole file. */
  quote: string
  /** The whole source lines of `lines` when written: the paragraph or table row it is looked for by. */
  source?: string
  /** Tells whether the document is still the one the note was written in. */
  version?: string
  /** Empty until the note is added. */
  comment: string
  /** What the open comment box has, until it is saved or cancelled. */
  draft?: string
}

/** What a note says if it is sent now. */
export const noteText = (note: DocNote) => note.draft?.trim() || note.comment

export const MAX_NOTES = 50
export const NOTE_COMMENT_LIMIT = 2000

const PREFIX = 'foxwarm_doc_notes_v1'
const storageKey = (session: string) => { const own = ownStorageKey(PREFIX); return own && `${own}:${session}` }
/** Notes need a verified login, whose own they are. */
export const notesAvailable = () => !!ownStorageKey(PREFIX)
const cache = new Map<string, { raw: string; notes: readonly DocNote[] }>()
const listeners = new Set<() => void>()
const NONE: readonly DocNote[] = []
const text = (value: unknown) => typeof value === 'string'

/** The stored notes, also those another tab wrote a moment ago. */
export function readNotes(session: string): readonly DocNote[] {
  const key = storageKey(session)
  if (!key) return NONE
  let raw = ''
  try { raw = localStorage.getItem(key) || '' } catch { /* Browser storage unavailable. */ }
  const cached = cache.get(key)
  if (cached?.raw === raw) return cached.notes
  let notes = NONE
  try {
    const saved: unknown = JSON.parse(raw || '[]')
    if (Array.isArray(saved)) notes = saved.filter(note => note && text(note.id) && text(note.quote) && text(note.comment) && (text(note.file) || text(note.brief)))
  } catch { /* Damaged: start empty. */ }
  cache.set(key, { raw, notes })
  return notes
}

/** False when the browser can't keep the notes; the previous ones stay. */
function write(session: string, notes: readonly DocNote[]): boolean {
  const key = storageKey(session)
  if (!key) return false
  try {
    if (notes.length) localStorage.setItem(key, JSON.stringify(notes))
    else localStorage.removeItem(key)
  } catch { return false }
  for (const listener of listeners) listener()
  return true
}

if (typeof window !== 'undefined') window.addEventListener?.('storage', event => {
  if (event.key === null || event.key.startsWith(PREFIX)) for (const listener of listeners) listener()
})
watchLoginChange(() => { for (const listener of listeners) listener() })
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

export const sameDocument = (a: DocumentQuote, b: DocumentQuote) => a.brief !== undefined || b.brief !== undefined ? a.brief === b.brief : a.file === b.file && a.node === b.node

/** A Session's notes that say something, or only those on one document. */
export function useNotes(session: string, document?: DocumentQuote): readonly DocNote[] {
  const notes = useSyncExternalStore(subscribe, () => readNotes(session))
  return useMemo(() => notes.filter(note => noteText(note) && (!document || sameDocument(note, document))), [notes, document])
}

export const newNoteId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

export interface NoteEdit {
  /** The note as the box was opened on it. */
  note: DocNote
  /** Stores a new state of it; one without words is dropped. `stale`: another tab changed, sent or deleted it, and nothing is written. */
  put: (session: string, note: DocNote) => 'kept' | 'stale' | 'full' | 'failed'
}

/** One comment box's hold on a note, stored already or `fresh`: it only ever replaces what it last saw. */
export function editNote(note: DocNote, fresh = false): NoteEdit {
  let seen = fresh ? '' : JSON.stringify(note)
  return { note, put: (session, next) => {
    const notes = readNotes(session)
    const index = notes.findIndex(other => other.id === note.id)
    if ((index < 0 ? '' : JSON.stringify(notes[index])) !== seen) return 'stale'
    const state = noteText(next) ? JSON.stringify(next) : ''
    if (state === seen) return 'kept'
    if (index < 0 && notes.length >= MAX_NOTES) return 'full'
    if (!write(session, !state ? notes.filter(other => other.id !== note.id) : index < 0 ? [...notes, next] : notes.map(other => other.id === note.id ? next : other))) return 'failed'
    seen = state
    return 'kept'
  } }
}
export const removeNotes = (session: string, ids: ReadonlySet<string>): boolean => write(session, readNotes(session).filter(note => !ids.has(note.id)))
/** Whether every note is still stored as it is here. */
export const notesUnchanged = (session: string, notes: readonly DocNote[]): boolean => {
  const stored = new Map(readNotes(session).map(note => [note.id, JSON.stringify(note)]))
  return notes.every(note => stored.get(note.id) === JSON.stringify(note))
}

/** Gives notes to another Session; false when it has no room or the browser can't keep them. */
export function moveNotes(from: string, to: string, ids: ReadonlySet<string>): boolean {
  const moving = readNotes(from).filter(note => ids.has(note.id))
  if (!moving.length || from === to) return true
  if (readNotes(to).length + moving.length > MAX_NOTES || !write(to, [...readNotes(to), ...moving])) return false
  return removeNotes(from, ids)
}

/** The notes as message text: each quote, then what was written about it. `unchecked` lines are those at the time of writing. */
export const serializeNotes = (notes: readonly DocNote[], unchecked = false): string =>
  notes.map(note => `${serializeDocumentQuote(unchecked && note.lines ? { ...note, unchecked } : note, note.quote)}\n${noteText(note).trim()}`).join('\n\n')

export const noteDocumentName = documentQuoteName

export const parseLines = (lines: string | undefined): { start: number; end: number } | null => {
  const match = /^(\d+)(?:-(\d+))?$/.exec(lines ?? '')
  return match ? { start: Number(match[1]), end: Number(match[2] ?? match[1]) } : null
}
export const formatLines = (start: number, end = start) => end > start ? `${start}-${end}` : String(start)

/** Longer passages are quoted without lines, since they could not be looked for again. */
export const SOURCE_LIMIT = 20_000

const splitLines = (value: string) => value.replace(/\r\n?/g, '\n').split('\n')
export const sourceLines = (value: string, lines: string | undefined): string | undefined => {
  const range = parseLines(lines)
  return range ? splitLines(value).slice(range.start - 1, range.end).join('\n') : undefined
}

/** A note whose text can't be pointed at: it keeps its quote and names no lines. */
export const markChanged = (note: DocNote): DocNote => ({ ...note, lines: undefined, changed: true })

let hashed = { text: '', version: '' }
/** A short fingerprint of a document's text (FNV-1a and its length), kept for the last one asked about. */
export function documentVersion(text: string): string {
  if (hashed.version && hashed.text === text) return hashed.version
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
  hashed = { text, version: `${text.length}-${(hash >>> 0).toString(36)}` }
  return hashed.version
}

/**
 * Where a note's lines are in the document as it is now: where they were in an unchanged one,
 * else at the one place that has all of them. Lines that a changed document has twice can't be
 * told apart, and the quoted words alone prove nothing; both count as changed.
 * Views and the message derive this; the stored note keeps the place it was written at.
 */
export function relocateNote(note: DocNote, document: string): DocNote {
  if (!note.lines || note.source === undefined || note.version === documentVersion(document)) return note
  const all = splitLines(document)
  const wanted = note.source.split('\n')
  const found = all.flatMap((_, index) => wanted.every((line, offset) => all[index + offset] === line) ? [index + 1] : [])
  if (found.length !== 1) return markChanged(note)
  const lines = formatLines(found[0], found[0] + wanted.length - 1)
  return lines === note.lines ? note : { ...note, lines }
}
