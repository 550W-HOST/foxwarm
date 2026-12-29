// Notes on a document: written beside the text, kept with the Session they go to, sent together.
// `useDocNotes` is one reader's state; the file viewer, the image viewer and the brief place the parts.
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { ChevronDown, ChevronUp, File, Image, MessageSquarePlus, MessageSquareText, Pencil, Send, ScrollText, Trash2 } from 'lucide-react'
import type { MessageKey } from '../i18n/core'
import { useI18n } from '../i18n/react'
import { makePlainComposerDraft } from '../composerDraft'
import { DocNotesContext } from '../docNotesContext'
import { documentVersion, editNote, formatLines, markChanged, MAX_NOTES, moveNotes, newNoteId, NOTE_COMMENT_LIMIT, noteDocumentName, notesAvailable, notesUnchanged, noteText, parseLines, readNotes, relocateNote, removeNotes, sameDocument, serializeNotes, SOURCE_LIMIT, sourceLines, useNotes, type DocNote, type NoteEdit } from '../docNotes'
import { clipQuoteText, QUOTE_SELECTION_LIMIT, type DocumentQuote } from '../messageQuote'
import { isMember } from '../memberAccess'
import { pendingQueue } from '../pendingQueue'
import { useMobileChatViewport } from '../chatPreferences'
import BottomSheet from './BottomSheet'
import { locateNote, noteBlock, rangeLines } from './docNoteRanges'
import { RangeSelectionBar } from './SelectionActionBar'
import SessionSelector from './SessionSelector'
import { readTimelineRange } from './timelineSelection'

export type NotePlace = Pick<DocNote, 'quote' | 'lines' | 'region'>
/** What the comment box is beside, in viewport pixels at the time. */
type Anchor = { left: number; top: number; bottom: number }
type Editing = NoteEdit & { anchor: Anchor }
/** The document as read just before sending: its text, that it is gone, or null when it can't be told. */
export type Fresh = { text?: string } | 'missing' | null

export type DocNotesController = ReturnType<typeof useDocNotes>

export function useDocNotes(document: DocumentQuote | null, { text, fixed, title, aside }: { text?: string; /** The document belongs to this Session. */ fixed?: string; title?: string; /** Shown along with other things, so an unfinished comment waits to be opened. */ aside?: boolean } = {}) {
  const host = useContext(DocNotesContext)
  const key = document && host && notesAvailable() ? JSON.stringify([document.file, document.node, document.brief]) : ''
  const source = useMemo<DocumentQuote | null>(() => {
    if (!key) return null
    const [file, node, brief] = JSON.parse(key)
    return file ? { file, node: node ?? undefined } : { brief }
  }, [key])
  const [chosen, setChosen] = useState<string | null>(null)
  const target = fixed ?? chosen ?? host?.target?.id ?? ''
  const latestTarget = useRef(target)
  latestTarget.current = target
  const stored = useNotes(target, source ?? undefined)
  // Each view places the notes in the text it shows; the stored ones keep where they were written.
  const notes = useMemo(() => text === undefined ? stored : stored.map(note => relocateNote(note, text)), [stored, text])
  const [editing, setEditing] = useState<Editing | null>(null)
  const [picking, setPicking] = useState(false)
  const [listOpen, setListOpen] = useState(false)
  const [error, setError] = useState<{ key: MessageKey; count?: number } | null>(null)
  const [sending, setSending] = useState(false)

  // A comment left unfinished is open again.
  useEffect(() => {
    const unfinished = source && !aside ? readNotes(target).find(note => note.draft?.trim() && sameDocument(note, source)) : undefined
    setEditing(unfinished ? { ...editNote(unfinished), anchor: { left: window.innerWidth / 2 - 170, top: window.innerHeight / 3, bottom: window.innerHeight / 3 } } : null)
    setPicking(false)
  }, [key])

  const begin = useCallback((place: NotePlace, anchor: Anchor) => {
    if (!source) return
    setPicking(false)
    setError(null)
    const lines = text === undefined ? undefined : sourceLines(text, place.lines)
    const found = lines !== undefined && lines.length <= SOURCE_LIMIT
    setEditing({ ...editNote({ id: newNoteId(), ...source, ...place, comment: '', ...(found ? { source: lines, version: documentVersion(text!) } : { lines: undefined }) }, true), anchor })
  }, [source, text])
  const choose = (session: string) => {
    if (moveNotes(target, session, new Set(notes.map(note => note.id)))) { setChosen(session); setError(null) }
    else setError({ key: 'notes.full', count: MAX_NOTES })
  }
  /** Queues the notes as one message of the target; true when they are no longer here. */
  const send = async (read?: () => Promise<Fresh>): Promise<boolean> => {
    if (!target || !stored.length || sending) return false
    setError(null)
    setSending(true)
    const fresh = read ? await read() : { text }
    setSending(false)
    if (!fresh) return false
    // Reading takes time: another tab may have sent, moved or changed them meanwhile. Then nothing is sent.
    if (!notesUnchanged(target, stored)) {
      if (source && readNotes(latestTarget.current).some(note => noteText(note) && sameDocument(note, source))) setError({ key: 'notes.changedMeanwhile' })
      return false
    }
    const placed = stored.map(note => fresh === 'missing' ? markChanged(note) : fresh.text === undefined ? note : relocateNote(note, fresh.text))
    if (!pendingQueue(target).append({ draft: makePlainComposerDraft(serializeNotes(placed)), files: [] }, 'now')) { setError({ key: 'notes.sendFailed' }); return false }
    removeNotes(target, new Set(stored.map(note => note.id)))
    setEditing(null)
    if (target !== host?.target?.id) host?.openSession?.(target)
    return true
  }
  /** Drops what was typed since the comment was last saved. */
  const cancel = () => { editing?.put(target, { ...editing.note, draft: undefined }); setEditing(null) }
  /** Leaves what is in progress, for Escape; false when nothing was. */
  const escape = () => {
    if (editing) cancel()
    else if (picking) setPicking(false)
    else return false
    return true
  }
  return {
    enabled: !!source, source, notes, target, editing, picking, listOpen, error, sending,
    targetTitle: fixed ? title ?? fixed : chosen ? null : host?.target?.title ?? null,
    canChoose: !fixed && !!host?.openSession && !isMember(),
    begin, choose, send, cancel, fail: setError, escape, setPicking, setListOpen,
    edit: ({ id }: DocNote, anchor: Anchor) => { const note = readNotes(target).find(other => other.id === id); setError(null); setEditing(note ? { ...editNote(note), anchor } : null) },
    /** Closes the box; what it has stays with the notes. */
    close: () => setEditing(null),
    remove: (id: string) => { removeNotes(target, new Set([id])) },
  }
}

const anchorOf = (rect: DOMRect): Anchor => ({ left: rect.left, top: rect.top, bottom: rect.bottom })
export const rangeAnchor = (range: Range): Anchor => anchorOf([...range.getClientRects()].findLast(rect => rect.width > 0) ?? range.getBoundingClientRect())

export function NotePlaceText({ note, document: named }: { note: DocumentQuote & { quote?: string }; /** Names the document too. */ document?: boolean }) {
  const { t } = useI18n()
  const lines = parseLines(note.lines)
  const place = note.changed ? t('notes.changed') : lines ? lines.end > lines.start ? t('notes.lines', lines) : t('notes.line', { line: lines.start })
    : note.region ? t('notes.place') : note.quote ? '' : note.file ? t('notes.whole') : ''
  const name = named ? note.brief ? t('notes.brief') : noteDocumentName(note) : ''
  return <>{[name, place].filter(Boolean).join(' · ')}</>
}

/**
 * The box for one note. What is typed is kept as the note's draft at once, so closing the reader or
 * the page loses nothing. Once another tab has changed, sent or deleted the note, the box closes.
 */
function CommentBox({ edit, session, onClose, tall }: { edit: NoteEdit; session: string; onClose: () => void; tall?: boolean }) {
  const { t } = useI18n()
  const { note } = edit
  const [comment, setComment] = useState(note.draft ?? note.comment)
  const [error, setError] = useState<'full' | 'failed' | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const element = field.current!
    element.focus({ preventScroll: true })
    element.setSelectionRange(element.value.length, element.value.length)
  }, [])
  const put = (change: Partial<DocNote>, close: boolean) => {
    const result = edit.put(session, { ...note, draft: undefined, ...change })
    setError(result === 'full' || result === 'failed' ? result : null)
    if (result === 'stale' || close && result === 'kept') onClose()
  }
  const save = () => { if (comment.trim()) put({ comment: comment.trim() }, true) }
  const cancel = () => { put({}, true); onClose() }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel() }
    else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.stopPropagation(); save() }
  }
  return <div data-note-box onKeyDown={onKeyDown}>
    <textarea ref={field} data-note-comment aria-label={t('notes.write')} placeholder={t('notes.placeholder')} value={comment} maxLength={NOTE_COMMENT_LIMIT} rows={tall ? 5 : 3}
      onChange={event => { setComment(event.target.value); put({ draft: event.target.value }, false) }} className="fw-field block !h-auto w-full resize-none !py-2" />
    <ErrorText error={error && (error === 'full' ? { key: 'notes.full', count: MAX_NOTES } : { key: 'notes.storeFailed' })} />
    <div className={`mt-2 flex gap-2 ${tall ? '[&>*]:h-11 [&>*]:flex-1' : 'justify-end'}`}>
      <button type="button" onClick={cancel} className={`fw-button ${tall ? 'fw-button-secondary' : 'fw-button-ghost'}`}>{t('common.cancel')}</button>
      <button type="button" data-note-save disabled={!comment.trim()} onClick={save} className="fw-button fw-button-primary">{t(note.comment ? 'notes.save' : 'notes.add')}</button>
    </div>
  </div>
}

const ErrorText = ({ error }: { error: DocNotesController['error'] }) => {
  const { t } = useI18n()
  return error && <p role="alert" className="m-0 mt-1.5 text-fw-small text-fw-danger">{t(error.key, { count: error.count ?? 0 } as never)}</p>
}

/** The box a comment is written in: beside its text, or a sheet on a phone. `container` mounts it over a native dialog. */
export function NoteEditor({ notes, container }: { notes: DocNotesController; container?: Element | null }) {
  const { t } = useI18n()
  const mobile = useMobileChatViewport()
  const box = useRef<HTMLDivElement>(null)
  const { editing } = notes
  useLayoutEffect(() => {
    const element = box.current
    if (!element || !editing) return
    const { anchor } = editing
    const below = anchor.bottom + 8 + element.offsetHeight <= window.innerHeight - 8
    element.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - element.offsetWidth - 8))}px`
    element.style.top = `${Math.max(8, below ? anchor.bottom + 8 : Math.min(anchor.top, window.innerHeight) - element.offsetHeight - 8)}px`
  }, [editing, mobile])
  if (!editing) return null
  const { note } = editing
  const label = note.comment ? t('notes.edit') : t('notes.write')
  const comment = (tall: boolean) => <CommentBox key={note.id} tall={tall} edit={editing} session={notes.target} onClose={notes.close} />
  if (mobile) return <BottomSheet onClose={notes.close} aria-label={label} data-note-editor="" container={container ?? undefined} onClick={event => event.stopPropagation()}
    heading={<div className="px-4 pb-1 text-fw-ui font-semibold">{label}</div>}>
    <div className="px-4 pb-6 pt-1">
      <p className="m-0 text-fw-small text-fw-text-muted"><NotePlaceText note={note} document /></p>
      {note.quote && <blockquote className="my-2 line-clamp-3 border-l-2 border-fw-accent pl-3 text-fw-control text-fw-text-muted">{note.quote}</blockquote>}
      <div className="mt-2">{comment(true)}</div>
    </div>
  </BottomSheet>
  return <div ref={box} role="dialog" aria-label={label} data-note-editor className="fw-popover fixed z-[60] w-[340px] max-w-[calc(100vw-16px)] p-3" onClick={event => event.stopPropagation()}>{comment(false)}</div>
}

/** Starts or stops choosing the part to comment on. */
export function NoteButton({ active, onClick, compact }: { active: boolean; onClick: (event: MouseEvent<HTMLButtonElement>) => void; compact?: boolean }) {
  const { t } = useI18n()
  return <button type="button" data-note-write aria-pressed={active} onClick={onClick}
    className={`fw-button ${active ? 'border-fw-accent-border bg-fw-accent-surface text-fw-accent' : 'fw-button-secondary'} ${compact ? 'fw-button-compact' : ''} shrink-0`}>
    <MessageSquarePlus size={15} aria-hidden="true" />{t('notes.write')}
  </button>
}

export function NotePickHint({ image }: { image?: boolean }) {
  const { t } = useI18n()
  return <p role="status" data-note-hint className="m-0 shrink-0 bg-fw-accent-surface px-4 py-1.5 text-fw-small text-fw-accent">{t(image ? 'notes.pick.image' : window.matchMedia('(pointer: coarse)').matches ? 'notes.pick.touch' : 'notes.pick.text')}</p>
}

const Marker = ({ number }: { number: number }) => <span aria-hidden="true" className="mt-0.5 inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-fw-accent px-1 text-fw-caption font-semibold tabular-nums text-fw-accent-text">{number}</span>

/** Unsent notes, each editable in place. */
export function NoteList({ session, notes, named, onReveal }: { session: string; notes: readonly DocNote[]; named?: boolean; onReveal?: (note: DocNote) => void }) {
  const { t } = useI18n()
  const [editing, setEditing] = useState<NoteEdit | null>(null)
  const iconButton = 'foxwarm-touch-target foxwarm-touch-target-32 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-fw-sm text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong'
  return <ol data-note-list className="m-0 list-none divide-y divide-fw-border-muted p-0">
    {notes.map((note, index) => {
      const Icon = note.brief ? ScrollText : note.region ? Image : File
      const text = <>
        <span className="block whitespace-pre-wrap break-words text-fw-control text-fw-text-strong">{noteText(note)}</span>
        <span className={`mt-0.5 flex min-w-0 items-center gap-1.5 text-fw-small ${note.changed ? 'text-fw-warning' : 'text-fw-text-muted'}`}>
          {named && <Icon size={13} aria-hidden="true" className="shrink-0" />}
          <span className="max-w-[60%] shrink-0 truncate"><NotePlaceText note={note} document={named} /></span>
          {note.quote && <span className="min-w-0 truncate text-fw-text-subtle">{note.quote}</span>}
        </span>
      </>
      return <li key={note.id} data-note={note.id} className="flex min-w-0 items-start gap-2.5 px-4 py-2">
        <Marker number={index + 1} />
        {editing?.note.id === note.id ? <div className="min-w-0 flex-1"><CommentBox edit={editing} session={session} onClose={() => setEditing(null)} /></div> : <>
          {onReveal ? <button type="button" onClick={() => onReveal(note)} className="min-w-0 flex-1 text-left">{text}</button> : <div className="min-w-0 flex-1">{text}</div>}
          <button type="button" aria-label={t('notes.edit')} data-tooltip onClick={() => { const own = readNotes(session).find(other => other.id === note.id); setEditing(own ? editNote(own) : null) }} className={iconButton}><Pencil size={15} aria-hidden="true" /></button>
          <button type="button" aria-label={t('notes.delete')} data-tooltip onClick={() => removeNotes(session, new Set([note.id]))} className={iconButton}><Trash2 size={15} aria-hidden="true" /></button>
        </>}
      </li>
    })}
  </ol>
}

/** The reader's footer once it has notes: the list, who they go to, and Send. */
export function NotesBar({ notes, onReveal, beforeSend, onSent, narrow }: {
  notes: DocNotesController
  onReveal?: (note: DocNote) => void
  /** Reads the document again. */
  beforeSend?: () => Promise<Fresh>
  onSent?: () => void
  /** Inside the Session panel. */
  narrow?: boolean
}) {
  const { t } = useI18n()
  const [choosing, setChoosing] = useState(false)
  if (!notes.enabled || !notes.notes.length) return null
  const send = async () => { if (await notes.send(beforeSend)) onSent?.() }
  const selecting = notes.canChoose && (choosing || !notes.targetTitle)
  const Chevron = notes.listOpen ? ChevronDown : ChevronUp
  return <div data-notes-bar className={`shrink-0 border-t border-fw-border bg-fw-surface ${narrow ? 'mt-2 rounded-fw-md border' : ''}`}>
    {notes.listOpen && <div className="max-h-[38vh] overflow-y-auto border-b border-fw-border"><NoteList session={notes.target} notes={notes.notes} onReveal={onReveal} /></div>}
    {notes.error && <div className="px-4"><ErrorText error={notes.error} /></div>}
    <div className={`flex items-center gap-2 ${selecting && !narrow ? 'flex-wrap' : ''} ${narrow ? 'px-2 py-1.5' : 'px-4 py-2.5'}`}>
      <button type="button" data-notes-toggle aria-expanded={notes.listOpen} onClick={() => notes.setListOpen(!notes.listOpen)} className="fw-button fw-button-ghost shrink-0 !px-1.5">
        <MessageSquareText size={16} aria-hidden="true" className="text-fw-accent" />{t('notes.count', { count: notes.notes.length })}<Chevron size={14} aria-hidden="true" />
      </button>
      <span className="ml-auto" />
      {!narrow && (selecting
        ? <div className="w-72 max-w-full"><SessionSelector upward value={notes.target || null} placeholder={t('notes.chooseSession')} onChange={id => { if (id) notes.choose(id) }} /></div>
        : notes.targetTitle && <span className="flex min-w-0 items-center gap-1.5 text-fw-control">
          <span className="shrink-0 text-fw-text-muted max-md:sr-only">{t('notes.sendTo')}</span>
          {notes.canChoose ? <button type="button" data-notes-target aria-label={t('notes.changeSession')} data-tooltip onClick={() => setChoosing(true)} className="fw-button fw-button-ghost min-w-0 !shrink !px-1.5"><span className="min-w-0 truncate">{notes.targetTitle}</span><ChevronDown size={14} aria-hidden="true" className="shrink-0" /></button>
            : <span className="truncate">{notes.targetTitle}</span>}
        </span>)}
      <button type="button" data-notes-send disabled={notes.sending || !notes.target} aria-busy={notes.sending || undefined} onClick={() => void send()} className={`fw-button fw-button-primary shrink-0 ${narrow ? 'fw-button-compact' : ''}`}><Send size={15} aria-hidden="true" />{t('notes.send')}</button>
    </div>
  </div>
}

/**
 * The rendered document under notes: the selection bar, choosing a block, highlights and their
 * numbers. Blocks carry their source lines (`sourceLines` of the Markdown renderer).
 */
export function NotedText({ notes, revision, scroller, className = '', children }: {
  notes: DocNotesController
  /** Changes when the content does. */
  revision: unknown
  scroller?: RefObject<HTMLElement | null>
  className?: string
  children: ReactNode
}) {
  const { t } = useI18n()
  const root = useRef<HTMLDivElement>(null)
  const [markers, setMarkers] = useState<Array<{ note: DocNote; number: number; left: number; top: number }>>([])
  const { enabled, notes: list, picking, editing } = notes
  useLayoutEffect(() => {
    const element = root.current
    if (!element || !enabled || (!list.length && !editing)) { setMarkers([]); return }
    const highlight = typeof Highlight === 'undefined' ? null : CSS.highlights.get('fw-doc-notes') ?? new Highlight()
    if (highlight && !CSS.highlights.has('fw-doc-notes')) CSS.highlights.set('fw-doc-notes', highlight)
    const found = list.flatMap((note, index) => {
      const range = note.changed ? null : locateNote(element, note.quote, note.lines)
      return range ? [{ note, number: index + 1, range }] : []
    })
    const writing = editing && !list.some(note => note.id === editing.note.id) ? locateNote(element, editing.note.quote, editing.note.lines) : null
    const ranges = [...found.map(entry => entry.range), ...(writing ? [writing] : [])]
    for (const range of ranges) highlight?.add(range)
    const place = () => {
      const box = element.getBoundingClientRect()
      const taken = new Set<string>()
      setMarkers(found.flatMap(({ note, number, range }) => {
        const rect = [...range.getClientRects()].findLast(own => own.width > 0 && own.height > 0)
        if (!rect) return []
        const last = box.width - 20
        let left = Math.min(rect.right - box.left + 4, last)
        const top = rect.top - box.top + (rect.height - 20) / 2
        const used = () => taken.has(`${Math.round(left)},${Math.round(top)}`)
        // Notes on the same words line up after them, then back over them at the edge.
        while (used() && left + 22 <= last) left += 22
        while (used()) left -= 22
        taken.add(`${Math.round(left)},${Math.round(top)}`)
        return [{ note, number, left, top }]
      }))
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(element)
    return () => { observer.disconnect(); for (const range of ranges) highlight?.delete(range) }
  }, [enabled, list, editing, revision])

  const read = (container: HTMLElement, range: Range) => {
    const excerpt = readTimelineRange(container, range)
    const quote = clipQuoteText(excerpt.text, QUOTE_SELECTION_LIMIT)
    if (!quote || !excerpt.first || !excerpt.last) return null
    const lines = rangeLines(container, excerpt.first.startContainer, excerpt.last.startContainer)
    return { value: { quote, ...(lines ? { lines: formatLines(lines.start, lines.end) } : {}) }, first: excerpt.first, last: excerpt.last }
  }
  if (!enabled) return <div className={className}>{children}</div>
  return <div ref={root} data-quote-source="document" className={`relative ${picking ? 'foxwarm-note-picking' : ''} ${className}`}
    onClickCapture={event => {
      if (!picking || !root.current || !(document.getSelection()?.isCollapsed ?? true)) return
      const block = noteBlock(root.current, event.target as Node)
      if (!block) return
      event.preventDefault()
      event.stopPropagation()
      const range = document.createRange()
      range.selectNodeContents(block)
      const found = read(root.current, range)
      if (found) notes.begin({ ...found.value, lines: block.dataset.sourceLines }, anchorOf(block.getBoundingClientRect()))
    }}>
    {children}
    {markers.map(({ note, number, left, top }) => <button key={note.id} type="button" data-note-marker={number} aria-label={t('notes.marker', { number })} style={{ left, top }}
      onClick={event => { event.stopPropagation(); notes.edit(note, anchorOf(event.currentTarget.getBoundingClientRect())) }}
      className="absolute z-[1] inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-fw-accent px-1 text-fw-caption font-semibold tabular-nums text-fw-accent-text">{number}</button>)}
    <RangeSelectionBar containerRef={root} resetKey={`${editing ? 'editing' : ''}`} className="z-[60]" read={read} label={t('notes.write')}
      bottomEdge={() => scroller?.current?.getBoundingClientRect().bottom ?? Infinity}
      actions={(place, range) => [{ id: 'note', label: t('notes.write'), icon: <MessageSquarePlus size={14} aria-hidden="true" />, run: () => notes.begin(place, rangeAnchor(range)) }]} />
  </div>
}

/** Scrolls a note's text into view in the reader around `root`. */
export function revealNote(root: Element | null | undefined, note: Pick<DocNote, 'quote' | 'lines'>) {
  const content = root?.querySelector('[data-quote-source="document"]')
  const range = content && locateNote(content, note.quote, note.lines)
  const element = range && (range.startContainer instanceof Element ? range.startContainer.children[range.startOffset] ?? range.startContainer : range.startContainer.parentElement)
  element?.scrollIntoView({ block: 'center' })
}
