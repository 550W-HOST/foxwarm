import { createPortal } from 'react-dom'
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { Annotation, Compartment, EditorSelection, EditorState, Facet, Prec, StateField, Transaction, type Extension } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view'
import { history, insertNewline, isolateHistory, redo, standardKeymap, undo } from '@codemirror/commands'
import {
  canConvertPasteToBlock,
  pastedDraftSegments,
  makePlainComposerDraft,
  type ComposerAttachmentSegment,
  type ComposerDraft,
  type ComposerPastedTextSegment,
  type ComposerQuoteSegment,
  type ComposerReferenceSegment,
} from '../composerDraft'
import {
  addComposerChips,
  composerChipExtensions,
  composerChipField,
  createComposerState,
  documentToDraft,
  getComposerChips,
  insertChipsSpec,
  serializeComposerSegment,
  snapOutsideChips,
  textBeforeCaret,
  updateComposerChip,
  type ComposerChip,
  type ComposerChipSegment,
} from '../composerEditorModel'
import { countPastedTextCharacters, getPastedTextPreview } from '../pastedText'
import { formatQuoteReference, type QuoteReference } from '../messageQuote'
import { mayHoldReference, referenceIcon, referenceIconShapes, referenceName, splitReferenceName, withoutNotify, type MessageReference } from '../messageReference'
import { caretKeepsMention, findMentionTrigger, type MentionTrigger } from '../composerMentions'
import { isPrimaryPointerCoarse } from '../pointerQueries'
import { PastedTextModal } from './PastedTextBlock'
import ImagePreviewDialog, { isSafeImagePreviewMime } from './ImagePreviewDialog'
import { ImageGalleryContext, useImageGalleryStore, type ImageGalleryEntry } from './imageGallery'
import { useI18n } from '../i18n/react'
import { t } from '../i18n/core'
import { formatCount } from '../i18n/format'

const COMPOSES_WORDS = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)
/** Longer than iOS takes to end a composition once focus has left its editor, about 100ms. */
const COMPOSITION_END_TIMEOUT_MS = 500
/** What an IME added to `before` while it went on composing, without the thin spaces it puts between syllables. */
function addedWhileComposing(before: string, after: string): string {
  const [old, now] = [before, after].map(text => text.replaceAll('\u2006', ''))
  let start = 0
  while (start < old.length && old[start] === now[start]) start += 1
  const rest = old.length - start
  return now.length > old.length && now.endsWith(old.slice(start)) ? now.slice(start, now.length - rest) : ''
}
const NO_DRAFT_IMAGES: readonly ImageGalleryEntry[] = []

export type DraftEdit = (current: ComposerDraft) => { draft: ComposerDraft; caretShift: number } | null

export interface InlineComposerEditorHandle {
  focus: () => void
  /** Whether an action may leave focus in the editor: always with a mouse, on touch only while the user is typing. */
  keepsFocus: () => boolean
  flushForSubmit: () => ComposerDraft
  insertAttachments: (files: File[], point?: { x: number; y: number }) => void
  /** Puts a quote at the retained caret and the focus after it; while input is locked (recording) it waits. */
  insertQuote: (reference: QuoteReference, text: string) => void
  /** Replaces the text after the @ being written; the menu stays open. */
  replaceMentionQuery: (query: string) => void
  /** Puts a reference in the place of the @ being written and ends it. */
  insertReference: (reference: MessageReference, shown?: string) => void
  openAttachment: (ref: string) => void
  removeAttachment: (ref: string) => void
  replaceDraft: (draft: ComposerDraft, focusEnd?: boolean) => void
  /**
   * Replaces the draft with `edit(current)` once no composition, transcription or pasted-text
   * editor is open, as a fresh editor state with the caret moved by `caretShift`. `done` gets the
   * new draft, null when `edit` declined, or 'detached' when the editor went away first.
   */
  editWhenIdle: (edit: DraftEdit, done: (draft: ComposerDraft | null | 'detached') => void) => void
  beginTranscription: () => boolean
  updateTranscription: (text: string) => void
  endTranscription: (focus?: boolean) => void
}

interface InlineComposerEditorProps {
  draftId: string
  /** The Session written to; its own references can't be ticked to receive the message too. */
  sessionId: string
  value: ComposerDraft
  disabled: boolean
  placeholder: string
  onChange: (draft: ComposerDraft) => void
  onBlur: () => void
  onAttachFiles: (files: File[]) => ComposerAttachmentSegment[]
  resolveAttachmentFile: (ref: string) => File | undefined
  onReattachFile: (ref: string, file: File) => void
  onOpenQuote?: (reference: QuoteReference) => void
  onCommandKeyDown: (event: KeyboardEvent) => boolean
  onCompositionPresenceChange?: (hasText: boolean) => void
  /** The @ the user is writing, or null. Without this the editor offers no mentions. */
  onMentionChange?: (mention: MentionTrigger | null) => void
}

type Transcription = { draftId: string; from: number; to: number; text: string }
type ChipEnvironment = { sessionId: string; resolveAttachmentFile: (ref: string) => File | undefined }

/** Marks edits made by the composer itself; they are allowed while the editor is disabled. */
const composerEdit = Annotation.define<boolean>()
const composerDisabled = Facet.define<boolean, boolean>({ combine: values => values.some(Boolean) })
const chipEnvironment = Facet.define<{ current: ChipEnvironment }, { current: ChipEnvironment } | null>({ combine: values => values[0] || null })

const CHIP_SELECTOR = '[data-composer-pasted-text-id], [data-composer-attachment-ref], [data-composer-quote-id], [data-composer-reference-id]'
const chipElementKey = (element: HTMLElement) => element.dataset.composerAttachmentRef || element.dataset.composerPastedTextId || element.dataset.composerQuoteId || element.dataset.composerReferenceId || ''

const SVG = 'http://www.w3.org/2000/svg'
/** The TextQuote icon of the Quote actions, for the chip's plain DOM. */
const quoteIcon = () => outlineIcon([['path', { d: 'M17 5H3M21 12H8M21 19H8M3 12v7' }]])

function outlineIcon(shapes: ReturnType<typeof referenceIconShapes>): SVGElement {
  const icon = document.createElementNS(SVG, 'svg')
  for (const [name, value] of Object.entries({ width: '13', height: '13', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', class: 'shrink-0' })) icon.setAttribute(name, value)
  for (const [tag, attributes] of shapes) {
    const shape = document.createElementNS(SVG, tag)
    for (const [name, value] of Object.entries(attributes)) shape.setAttribute(name, value)
    icon.append(shape)
  }
  return icon
}

function chipKey(chip: ComposerChip): string {
  return chip.segment.type === 'attachment'
    ? `attachment:${chip.segment.ref}:${chip.revision}`
    : `${chip.segment.type}:${chip.segment.id}:${chip.revision}:${chip.segment.type === 'reference' ? serializeComposerSegment(chip.segment).length : chip.segment.text.length}`
}

const CHIP_CLASS = '$kind foxwarm-pasted-text-block mx-0.5 inline-flex max-w-[min(24rem,100%)] items-center gap-1.5 rounded-md border border-fw-accent-border/60 bg-fw-accent-surface px-2 py-0.5 align-middle text-left text-xs leading-5 text-fw-accent shadow-sm hover:bg-fw-accent-surface-strong focus:outline-none focus:ring-2 focus:ring-fw-focus-ring dark:bg-fw-accent-surface-strong/25 dark:hover:bg-fw-accent-surface-strong/40'

function removeButton(label: string): HTMLButtonElement {
  const remove = document.createElement('button')
  remove.type = 'button'
  remove.className = 'ml-1 shrink-0 rounded px-1 text-fw-text-muted hover:text-fw-danger focus:outline-none focus:ring-2 focus:ring-fw-focus-ring'
  remove.dataset.composerBlockRemove = 'true'
  remove.setAttribute('aria-label', label)
  remove.textContent = '×'
  return remove
}

class ComposerChipWidget extends WidgetType {
  constructor(readonly chip: ComposerChip, readonly number: number, readonly selected: boolean, readonly disabled: boolean) { super() }

  eq(other: ComposerChipWidget) {
    return chipKey(other.chip) === chipKey(this.chip) && other.chip.segment === this.chip.segment
      && other.number === this.number && other.selected === this.selected && other.disabled === this.disabled
  }

  toDOM(view: EditorView) {
    const segment = this.chip.segment
    const chip = document.createElement('span')
    chip.dataset.composerChipKey = chipKey(this.chip)
    chip.setAttribute('role', 'group')
    if (segment.type === 'pasted-text') this.renderPastedText(chip, segment)
    else if (segment.type === 'quote') this.renderQuote(chip, segment)
    else if (segment.type === 'reference') this.renderReference(chip, segment, view.state.facet(chipEnvironment)?.current.sessionId)
    else this.renderAttachment(chip, segment, view.state.facet(chipEnvironment)?.current.resolveAttachmentFile(segment.ref))
    this.applyState(chip)
    return chip
  }

  updateDOM(dom: HTMLElement) {
    if (dom.dataset.composerChipKey !== chipKey(this.chip)) return false
    this.applyState(dom)
    return true
  }

  /** Clicks and keys on chip controls belong to the controls, not to the editor. */
  ignoreEvent(event: Event) {
    return event.target instanceof Element && !!event.target.closest('button')
  }

  private renderPastedText(chip: HTMLElement, segment: ComposerPastedTextSegment) {
    const count = countPastedTextCharacters(segment.text)
    chip.dataset.composerPastedTextId = segment.id
    const icon = document.createElement('span')
    icon.className = 'shrink-0'
    icon.setAttribute('aria-hidden', 'true')
    icon.textContent = '▤'
    const counter = document.createElement('span')
    counter.className = 'foxwarm-composer-pasted-text-count shrink-0 text-fw-text-muted'
    counter.textContent = formatCount(count)
    this.renderTextChip(chip, 'foxwarm-composer-pasted-text-chip', icon, getPastedTextPreview(segment.text), t('composer.pasted.edit', { count }), t('composer.pasted.remove'), counter)
  }

  private renderQuote(chip: HTMLElement, segment: ComposerQuoteSegment) {
    chip.dataset.composerQuoteId = segment.id
    const preview = segment.text ? getPastedTextPreview(segment.text) : formatQuoteReference(segment.reference)
    this.renderTextChip(chip, 'foxwarm-composer-quote-chip', quoteIcon(), preview, t('composer.quote.open', { text: preview }), t('composer.quote.remove'))
    chip.title = segment.text || preview
  }

  private renderReference(chip: HTMLElement, { id, reference, shown }: ComposerReferenceSegment, sessionId?: string) {
    chip.dataset.composerReferenceId = id
    chip.dataset.reference = reference.kind
    const name = shown || referenceName(reference)
    chip.className = CHIP_CLASS.replace('$kind', 'foxwarm-composer-reference-chip')
    chip.setAttribute('aria-label', name)
    chip.title = reference.kind === 'session' ? `${name} · ${reference.session}` : referenceName(reference)
    const [head, tail] = splitReferenceName(reference, name)
    const label = document.createElement('span')
    label.className = 'foxwarm-reference-name'
    for (const part of [head, tail]) if (part) label.append(Object.assign(document.createElement('span'), { textContent: part }))
    chip.append(outlineIcon(referenceIconShapes(referenceIcon(reference))), label)
    if (reference.kind === 'session' && reference.session !== sessionId) {
      chip.toggleAttribute('data-notify', !!reference.notify)
      const box = document.createElement('span')
      box.className = 'foxwarm-composer-notify-box'
      if (reference.notify) box.append(outlineIcon([['path', { d: 'M20 6 9 17l-5-5' }]]))
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'foxwarm-composer-notify'
      toggle.dataset.composerNotify = 'true'
      toggle.setAttribute('role', 'checkbox')
      toggle.setAttribute('aria-checked', String(!!reference.notify))
      toggle.setAttribute('aria-label', t('composer.mention.notifyLabel', { name }))
      toggle.append(box, t('composer.mention.notify'))
      chip.append(toggle)
    }
    chip.append(removeButton(t('composer.mention.remove', { name })))
  }

  /** One line of the chip's text that opens it, and a remove button. */
  private renderTextChip(chip: HTMLElement, kind: string, icon: Element, text: string, openLabel: string, removeLabel: string, trailing?: Element) {
    chip.className = CHIP_CLASS.replace('$kind', kind)
    const preview = document.createElement('span')
    preview.className = 'foxwarm-composer-pasted-text-preview min-w-0 truncate'
    preview.textContent = text
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'inline-flex min-w-0 items-center gap-1.5 rounded text-left focus:outline-none focus:ring-2 focus:ring-fw-focus-ring'
    open.dataset.composerBlockOpen = 'true'
    open.setAttribute('aria-label', openLabel)
    open.append(icon, preview, ...(trailing ? [trailing] : []))
    chip.append(open, removeButton(removeLabel))
  }

  private renderAttachment(chip: HTMLElement, segment: ComposerAttachmentSegment, file: File | undefined) {
    chip.className = 'foxwarm-composer-attachment-chip'
    chip.dataset.composerAttachmentRef = segment.ref
    chip.dataset.attachmentMissing = String(!file)
    chip.title = file ? segment.name : t('composer.attachment.reattachRequiredTitle', { name: segment.name })
    const open = document.createElement('button')
    open.type = 'button'
    open.dataset.composerBlockOpen = 'true'
    open.setAttribute('aria-label', file ? t('composer.attachment.label', { name: segment.name }) : t('composer.attachment.labelReattach', { name: segment.name }))
    chip.append(open)
  }

  private applyState(chip: HTMLElement) {
    chip.setAttribute('aria-disabled', String(this.disabled))
    chip.toggleAttribute('data-composer-block-selected', this.selected)
    for (const button of chip.querySelectorAll('button')) {
      button.disabled = this.disabled
      button.tabIndex = this.disabled ? -1 : 0
    }
    if (this.chip.segment.type === 'attachment') {
      const open = chip.querySelector('button')
      if (open) open.textContent = t('composer.attachment.chip', { number: this.number })
    }
  }
}

/** Marks text copied from a draft, so that pasting it brings its references back whatever its length. */
const DRAFT_CLIPBOARD = 'application/x-foxwarm-draft'

/** Copies a selection that holds references; false leaves plain text to the editor. */
function copyDraft(event: ClipboardEvent, view: EditorView): boolean {
  const { from, to } = view.state.selection.main
  if (!event.clipboardData || !getComposerChips(view.state).some(chip => chip.segment.type === 'reference' && chip.from < to && chip.to > from)) return false
  const text = view.state.sliceDoc(from, to)
  event.clipboardData.setData('text/plain', text)
  event.clipboardData.setData(DRAFT_CLIPBOARD, text)
  event.preventDefault()
  return true
}

function buildChipDecorations(state: EditorState): DecorationSet {
  const disabled = state.facet(composerDisabled)
  const selections = state.selection.ranges.filter(range => !range.empty)
  let attachmentNumber = 0
  return Decoration.set(getComposerChips(state).map(chip => {
    const number = chip.segment.type === 'attachment' ? ++attachmentNumber : 0
    const selected = selections.some(range => range.from < chip.to && range.to > chip.from)
    return Decoration.replace({ widget: new ComposerChipWidget(chip, number, selected, disabled) }).range(chip.from, chip.to)
  }))
}

const chipDecorations = StateField.define<DecorationSet>({
  create: buildChipDecorations,
  update(decorations, tr) {
    const changed = tr.startState.field(composerChipField) !== tr.state.field(composerChipField)
      || tr.startState.facet(composerDisabled) !== tr.state.facet(composerDisabled)
      || (tr.selection && !tr.startState.selection.eq(tr.state.selection))
    return changed ? buildChipDecorations(tr.state) : decorations.map(tr.changes)
  },
  provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field))],
})

/** While disabled, only the composer's own edits (transcription, replacement) change the draft. */
const blockDisabledEdits = EditorState.transactionFilter.of(tr => (
  tr.docChanged && tr.startState.facet(composerDisabled) && !tr.annotation(composerEdit) ? [] : tr
))

/** An IME composition is its own undo step, separate from typing before it. */
const isolateComposition = EditorState.transactionExtender.of(tr => (
  tr.annotation(Transaction.userEvent) === 'input.type.compose.start' ? { annotations: isolateHistory.of('before') } : null
))

/**
 * Keeps the caret visible inside the editor's own scroller without scrolling
 * page ancestors. Scroll requests can arrive while the view is updating, when
 * layout can't be read, so the adjustment runs in the next measure phase.
 */
const scrollOwnScroller = EditorView.scrollHandler.of((view, range) => {
  view.requestMeasure({
    key: scrollOwnScroller,
    read() {
      const rect = view.coordsAtPos(range.head, range.assoc || 1)
      if (!rect) return null
      const scroller = view.scrollDOM
      const box = scroller.getBoundingClientRect()
      const content = getComputedStyle(view.contentDOM)
      const top = box.top + parseFloat(content.paddingTop)
      const bottom = box.top + scroller.clientHeight - parseFloat(content.paddingBottom)
      if (rect.bottom > bottom) return rect.bottom - bottom
      if (rect.top < top) return rect.top - top
      return null
    },
    write(delta) {
      if (delta) view.scrollDOM.scrollTop += delta
    },
  })
  return true
})

const composerTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: 'inherit', maxHeight: '200px', overflowX: 'hidden', overflowY: 'auto' },
  // minWidth lets wrapped content shrink to the scroller, so chips can cap at the line width.
  // caretColor replaces the base theme's black caret with the native caret in
  // the text color; the console treatment's accent caret (index.css) is more specific.
  '.cm-content': { boxSizing: 'border-box', padding: '8px 16px', minHeight: '60px', minWidth: '0', fontFamily: 'inherit', caretColor: 'auto' },
  '.cm-line': { padding: '0' },
})

function disabledExtensions(disabled: boolean): Extension {
  return [
    composerDisabled.of(disabled),
    EditorView.editable.of(!disabled),
    EditorState.readOnly.of(disabled),
    EditorView.contentAttributes.of({ 'aria-disabled': String(disabled) }),
  ]
}

// The composer owns Enter (send key or exact newline); during IME composition
// Enter belongs to the input method.
const editingKeymap = keymap.of(standardKeymap.filter(binding => binding.key !== 'Enter'))

function placeholderAttributes(placeholder: string): Extension {
  return EditorView.contentAttributes.of(placeholder ? { 'data-placeholder': placeholder, 'aria-placeholder': placeholder } : {})
}

const historyBindings = keymap.of([
  { key: 'Mod-z', run: undo, preventDefault: true },
  { key: 'Mod-y', mac: 'Mod-Shift-z', run: redo, preventDefault: true },
  { key: 'Mod-Shift-z', run: redo, preventDefault: true },
])

function newChipId(): string {
  return globalThis.crypto?.randomUUID?.() || `chip-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

const InlineComposerEditor = forwardRef<InlineComposerEditorHandle, InlineComposerEditorProps>(function InlineComposerEditor({
  draftId,
  sessionId,
  value,
  disabled,
  placeholder,
  onChange,
  onBlur,
  onAttachFiles,
  resolveAttachmentFile,
  onReattachFile,
  onOpenQuote,
  onCommandKeyDown,
  onCompositionPresenceChange,
  onMentionChange,
}, forwardedRef) {
  useI18n()
  const hostRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const callbacksRef = useRef({ sessionId, onChange, onAttachFiles, onCommandKeyDown, onCompositionPresenceChange, onMentionChange, onOpenQuote, resolveAttachmentFile })
  callbacksRef.current = { sessionId, onChange, onAttachFiles, onCommandKeyDown, onCompositionPresenceChange, onMentionChange, onOpenQuote, resolveAttachmentFile }
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const placeholderRef = useRef(placeholder)
  placeholderRef.current = placeholder
  const draftIdRef = useRef(draftId)
  draftIdRef.current = draftId
  const disabledCompartment = useRef(new Compartment()).current
  const placeholderCompartment = useRef(new Compartment()).current
  const lastEmittedRef = useRef('')
  const suppressEmitRef = useRef(false)
  const compositionPresenceRef = useRef(false)
  const compositionFrameRef = useRef<number | null>(null)
  const transcriptionRef = useRef<Transcription | null>(null)
  const caretWasPlacedRef = useRef(false)
  const focusAfterTranscriptionRef = useRef(false)
  const focusedAtPressRef = useRef(false)
  const openChipKeyRef = useRef<string | null>(null)
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null)
  const activeBlockIdRef = useRef(activeBlockId)
  activeBlockIdRef.current = activeBlockId
  const pendingRemovalsRef = useRef<Array<{ edit: DraftEdit; done: (draft: ComposerDraft | null | 'detached') => void }>>([])
  const [activeAttachmentRef, setActiveAttachmentRef] = useState<string | null>(null)
  const reattachInputRef = useRef<HTMLInputElement>(null)

  const setCompositionPresence = useCallback((present: boolean) => {
    if (compositionPresenceRef.current === present) return
    compositionPresenceRef.current = present
    callbacksRef.current.onCompositionPresenceChange?.(present)
  }, [])

  // On a touch device focus raises the on-screen keyboard, so an action elsewhere in the composer
  // gives focus back only if its press found the editor focused (the press itself takes it away).
  useEffect(() => {
    const notePress = () => { focusedAtPressRef.current = !!viewRef.current?.hasFocus }
    document.addEventListener('pointerdown', notePress, true)
    return () => document.removeEventListener('pointerdown', notePress, true)
  }, [])
  const keepsFocus = useCallback(() => !isPrimaryPointerCoarse() || !!viewRef.current?.hasFocus || focusedAtPressRef.current, [])

  const emit = useCallback((view: EditorView) => {
    if (suppressEmitRef.current || view !== viewRef.current) return
    const draft = documentToDraft(view.state)
    const key = JSON.stringify(draft)
    if (key === lastEmittedRef.current) return
    lastEmittedRef.current = key
    callbacksRef.current.onChange(draft)
  }, [])

  // The @ being written. Typing or deleting starts one; moving the caret, undo and restored drafts
  // only keep or end it, so text that merely holds an @ doesn't open the menu.
  const mentionRef = useRef<MentionTrigger | null>(null)
  const updateMention = useCallback((view: EditorView | null, typed: boolean) => {
    const notify = callbacksRef.current.onMentionChange
    if (!notify) return
    const before = view && !disabledRef.current ? textBeforeCaret(view.state) : null
    const found = before && findMentionTrigger(before.text, before.from)
    const previous = mentionRef.current
    const next = found && (typed || (previous?.from === found.from && caretKeepsMention(previous.query, found.query))) ? found : null
    if (next === mentionRef.current || (next && mentionRef.current && next.from === mentionRef.current.from && next.query === mentionRef.current.query)) return
    mentionRef.current = next
    notify(next)
  }, [])

  // Interim IME text is not emitted. Composition can end without a later
  // transaction (or without DOM composition events, as with EditContext), so
  // the committed draft is emitted from the first frame after it ends.
  const scheduleCompositionFlush = useCallback((view: EditorView) => {
    if (compositionFrameRef.current !== null) return
    compositionFrameRef.current = requestAnimationFrame(() => {
      compositionFrameRef.current = null
      if (viewRef.current !== view) return
      if (view.composing) { scheduleCompositionFlush(view); return }
      setCompositionPresence(false)
      emit(view)
      updateMention(view, true)
      applyRemovalsRef.current()
    })
  }, [emit, setCompositionPresence, updateMention])
  const applyRemovalsRef = useRef(() => {})

  const insertChips = useCallback((view: EditorView, segments: ComposerChipSegment[], range = view.state.selection.main) => {
    if (segments.length === 0) return
    view.dispatch({ ...insertChipsSpec(view.state, segments, range.from, range.to), annotations: isolateHistory.of('full') })
  }, [])

  const removeChip = useCallback((view: EditorView, chip: ComposerChip) => {
    if (disabledRef.current) return
    view.dispatch({
      changes: { from: chip.from, to: chip.to },
      selection: EditorSelection.cursor(chip.from),
      userEvent: 'delete.chip',
      annotations: isolateHistory.of('full'),
    })
    if (keepsFocus()) view.focus()
  }, [keepsFocus])

  const toggleNotify = useCallback((view: EditorView, chip: ComposerChip) => {
    if (chip.segment.type !== 'reference' || chip.segment.reference.kind !== 'session') return
    const { reference } = chip.segment
    const segment: ComposerReferenceSegment = { ...chip.segment, reference: reference.notify ? withoutNotify(reference) : { ...reference, notify: true } }
    const shift = serializeComposerSegment(segment).length - (chip.to - chip.from)
    const moved = (pos: number) => pos >= chip.to ? pos + shift : Math.min(pos, chip.from)
    const { anchor, head } = view.state.selection.main
    view.dispatch({
      ...insertChipsSpec(view.state, [segment], chip.from, chip.to),
      selection: EditorSelection.single(moved(anchor), moved(head)),
      scrollIntoView: false,
      userEvent: 'input.notify',
      annotations: isolateHistory.of('full'),
    })
  }, [])

  const openChip = useCallback((chip: ComposerChip) => {
    if (disabledRef.current) return
    if (chip.segment.type === 'reference') return
    if (chip.segment.type === 'quote') { callbacksRef.current.onOpenQuote?.(chip.segment.reference); return }
    openChipKeyRef.current = chip.segment.type === 'attachment' ? chip.segment.ref : chip.segment.id
    if (chip.segment.type === 'attachment') setActiveAttachmentRef(chip.segment.ref)
    else setActiveBlockId(chip.segment.id)
  }, [])

  /** The selection the editor kept, or the end of a draft whose caret was never placed. */
  const retainedRange = (view: EditorView) => caretWasPlacedRef.current ? view.state.selection.main : EditorSelection.cursor(view.state.doc.length)

  const pendingQuotesRef = useRef<ComposerQuoteSegment[]>([])
  const insertPendingQuotes = useCallback(() => {
    const view = viewRef.current
    if (!view || disabledRef.current || !pendingQuotesRef.current.length) return
    // The reader selected text in the timeline; a selection the draft kept is only a place to
    // insert at, never something to replace.
    const range = EditorSelection.cursor(retainedRange(view).head)
    view.focus()
    insertChips(view, pendingQuotesRef.current.splice(0), range)
  }, [insertChips])

  const insertAttachmentsAt = useCallback((view: EditorView, files: File[], point?: { x: number; y: number }) => {
    if (disabledRef.current || files.length === 0) return
    let range = retainedRange(view)
    if (point) {
      const pos = view.posAtCoords(point, false)
      range = EditorSelection.cursor(snapOutsideChips(view.state, pos))
    }
    const segments = callbacksRef.current.onAttachFiles(files)
    if (keepsFocus()) view.focus()
    insertChips(view, segments, range)
  }, [insertChips, keepsFocus])

  const createState = useCallback((draft: ComposerDraft) => createComposerState(draft, [
    composerChipExtensions,
    chipDecorations,
    chipEnvironment.of(callbacksRef as { current: ChipEnvironment }),
    disabledCompartment.of(disabledExtensions(disabledRef.current)),
    placeholderCompartment.of(placeholderAttributes(placeholderRef.current)),
    EditorView.contentAttributes.of(view => ({ 'data-empty': view.state.doc.length === 0 ? 'true' : 'false' })),
    blockDisabledEdits,
    history(),
    isolateComposition,
    Prec.highest(EditorView.domEventHandlers({
      keydown(event, view) {
        if (view.state.facet(composerDisabled)) {
          const key = event.key.toLowerCase()
          return ((event.ctrlKey || event.metaKey) && ['x', 'v', 'z', 'y'].includes(key)) || ['Enter', 'Backspace', 'Delete'].includes(event.key)
        }
        if (event.isComposing || view.composing) return false
        if (callbacksRef.current.onCommandKeyDown(event)) return true
        if (event.key !== 'Enter') return false
        insertNewline(view)
        return true
      },
      beforeinput(event, view) {
        if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return false
        if (!view.state.facet(composerDisabled)) (event.inputType === 'historyUndo' ? undo : redo)(view)
        return true
      },
      paste(event, view) {
        if (view.state.facet(composerDisabled)) return true
        const fileItems = [...(event.clipboardData?.items || [])].filter(item => item.kind === 'file')
        const files = fileItems.map(item => item.getAsFile()).filter((file): file is File => !!file)
        if (files.length > 0) {
          insertAttachmentsAt(view, files)
          return true
        }
        const text = event.clipboardData?.getData('text/plain') || ''
        const own = event.clipboardData?.getData(DRAFT_CLIPBOARD)
        if (own && !fileItems.length) {
          const { from, to } = view.state.selection.main
          view.dispatch({ ...insertChipsSpec(view.state, pastedDraftSegments(own, newChipId, true), from, to), annotations: isolateHistory.of('full') })
          return true
        }
        if (fileItems.length > 0) {
          if (text) view.dispatch(view.state.replaceSelection(text), { userEvent: 'input.paste', scrollIntoView: true })
          return true
        }
        if (!canConvertPasteToBlock(text)) {
          // References copied from a draft or a message come back as chips.
          const segments = mayHoldReference(text) ? pastedDraftSegments(text, newChipId) : []
          if (!segments.some(segment => segment.type === 'reference')) return false
          const { from, to } = view.state.selection.main
          view.dispatch({ ...insertChipsSpec(view.state, segments, from, to), annotations: isolateHistory.of('full') })
          return true
        }
        insertChips(view, [{ type: 'pasted-text', id: newChipId(), text }])
        return true
      },
      // Dropped files become attachments through the composer's drop target;
      // dragging a selection that contains chips would turn them into text.
      drop(event) {
        return !!event.dataTransfer?.files.length
      },
      // A collapsed selection copies nothing, as in a plain text field.
      copy(event, view) {
        return view.state.selection.ranges.every(range => range.empty) || copyDraft(event, view)
      },
      cut(event, view) {
        if (view.state.selection.ranges.every(range => range.empty)) return true
        if (view.state.facet(composerDisabled) || !copyDraft(event, view)) return false
        view.dispatch(view.state.replaceSelection(''), { userEvent: 'delete.cut', scrollIntoView: true })
        return true
      },
      dragstart(_event, view) {
        const chips = getComposerChips(view.state)
        return view.state.selection.ranges.some(range => chips.some(chip => range.from < chip.to && range.to > chip.from))
      },
      focus() {
        caretWasPlacedRef.current = true
        return false
      },
      // Switching windows keeps the menu; going elsewhere on the page ends the mention.
      blur() {
        if (document.hasFocus()) updateMention(null, false)
        return false
      },
    })),
    editingKeymap,
    historyBindings,
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({
      role: 'textbox',
      'aria-label': t('composer.editorLabel'),
      'aria-multiline': 'true',
      spellcheck: 'true',
      autocorrect: 'on',
      autocapitalize: 'sentences',
      class: 'foxwarm-chat-composer-textarea text-[16px] leading-6 text-fw-text-strong dark:text-fw-text-strong',
    }),
    EditorView.editorAttributes.of({ class: 'foxwarm-inline-composer-editor' }),
    scrollOwnScroller,
    composerTheme,
    EditorView.updateListener.of(update => {
      if (update.view !== viewRef.current) return
      const owner = transcriptionRef.current
      if (owner && update.docChanged) {
        owner.from = update.changes.mapPos(owner.from, -1)
        owner.to = Math.max(owner.from, update.changes.mapPos(owner.to, 1))
      }
      if (update.view.composing) {
        setCompositionPresence(update.state.doc.toString().trim().length > 0)
        if (update.docChanged) scheduleCompositionFlush(update.view)
        // Android keyboards compose ordinary words, so waiting for the end would never filter.
        if (update.docChanged && COMPOSES_WORDS) updateMention(update.view, true)
        return
      }
      // A removal that waited for a composition runs once the editor is idle again.
      if (pendingRemovalsRef.current.length) queueMicrotask(() => applyRemovalsRef.current())
      if (update.docChanged || update.transactions.some(tr => tr.effects.some(effect => effect.is(updateComposerChip) || effect.is(addComposerChips)))) {
        setCompositionPresence(false)
        emit(update.view)
      }
      if (update.docChanged || update.selectionSet) {
        updateMention(update.view, update.transactions.some(tr => tr.docChanged && (tr.isUserEvent('input.type') || tr.isUserEvent('input.mention') || tr.isUserEvent('delete'))))
      }
    }),
  ]), [disabledCompartment, emit, insertAttachmentsAt, insertChips, placeholderCompartment, scheduleCompositionFlush, setCompositionPresence, updateMention])

  // iOS ends a composition only some 100ms after a press elsewhere, such as Send's, has taken
  // focus. An editor whose text is replaced and that is focused again before then stays tied to the
  // replaced text, and the next words never reach it. So a new editor takes over at once, with
  // whatever is typed next, and the old one stays out of sight until its composition has ended.
  const retiredViewRef = useRef<{ view: EditorView; finish: () => void } | null>(null)
  const replaceComposingView = useCallback((old: EditorView, state: EditorState) => {
    retiredViewRef.current?.finish()
    const focused = old.hasFocus
    const replaced = old.state.doc.toString()
    const draftId = draftIdRef.current
    const view = new EditorView({ state })
    old.dom.setAttribute('aria-hidden', 'true')
    // Out of a hardware keyboard's Tab order; the IME can still focus it.
    old.contentDOM.tabIndex = -1
    // CodeMirror's own position is !important too.
    old.dom.style.cssText += ';position:absolute!important;inset:0;opacity:0;pointer-events:none'
    old.dom.before(view.dom)
    viewRef.current = view
    if (focused) view.focus()
    let left = false
    const notePress = (event: Event) => { left = !(event.target instanceof Node && view.dom.contains(event.target)) }
    // iOS focuses the old editor to end its composition. Focus goes on to the new one, unless the
    // user has since pressed something else.
    const passFocusOn = () => { if (old.hasFocus && !left && viewRef.current === view) view.focus() }
    const finish = () => {
      if (retiredViewRef.current?.view !== old) return
      retiredViewRef.current = null
      clearTimeout(timeout)
      old.contentDOM.removeEventListener('compositionend', ended)
      document.removeEventListener('pointerdown', notePress, true)
      passFocusOn()
      // A key pressed before the end still joins the old composition.
      const added = addedWhileComposing(replaced, old.state.doc.toString())
      if (added && viewRef.current === view && draftIdRef.current === draftId) {
        const { anchor, head } = view.state.selection.main
        view.dispatch({ changes: { from: 0, insert: added }, selection: EditorSelection.single(anchor + added.length, head + added.length), userEvent: 'input.type' })
      }
      old.destroy()
    }
    // CodeMirror may read the text an IME ends with only in the next frame.
    const ended = () => { setTimeout(() => { passFocusOn(); requestAnimationFrame(() => setTimeout(finish)) }) }
    const timeout = setTimeout(finish, COMPOSITION_END_TIMEOUT_MS)
    old.contentDOM.addEventListener('compositionend', ended)
    document.addEventListener('pointerdown', notePress, true)
    retiredViewRef.current = { view: old, finish }
    return view
  }, [])
  useEffect(() => () => retiredViewRef.current?.finish(), [])

  const resetState = useCallback((draft: ComposerDraft) => {
    let view = viewRef.current
    if (!view) return
    transcriptionRef.current = null
    if (view.composing) view = replaceComposingView(view, createState(draft))
    else view.setState(createState(draft))
    lastEmittedRef.current = JSON.stringify(documentToDraft(view.state))
    setCompositionPresence(false)
    updateMention(null, false)
    setActiveBlockId(null)
    setActiveAttachmentRef(null)
  }, [createState, replaceComposingView, setCompositionPresence, updateMention])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const initial = new EditorView({ parent: host, state: createState(value) })
    viewRef.current = initial
    lastEmittedRef.current = JSON.stringify(documentToDraft(initial.state))
    // iOS moves a collapsed caret past either end of the document into the
    // neighboring page text while the editor keeps focus, where no caret is
    // painted. CodeMirror ignores selections outside its content, so put the
    // DOM selection back at the editor's own selection. Real focus moves
    // change the active element and are left alone.
    const keepCaretInEditor = () => {
      const view = viewRef.current
      const selection = document.getSelection()
      if (!view || !selection || selection.rangeCount === 0 || !selection.isCollapsed || view.composing) return
      if (document.activeElement !== view.contentDOM || view.contentDOM.contains(selection.focusNode)) return
      view.focus()
      if (!view.contentDOM.contains(document.getSelection()?.focusNode ?? null)) {
        const { node, offset } = view.domAtPos(view.state.selection.main.head)
        document.getSelection()?.collapse(node, offset)
      }
    }
    // Registered after CodeMirror's own listener, which records the new DOM selection first.
    document.addEventListener('selectionchange', keepCaretInEditor)
    // Making room for an open request or a keyboard, or wrapping anew, must not hide the line being typed.
    const sizes = new ResizeObserver(() => {
      const view = viewRef.current
      if (view?.hasFocus) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main) })
    })
    sizes.observe(host)
    return () => {
      sizes.disconnect()
      document.removeEventListener('selectionchange', keepCaretInEditor)
      if (compositionFrameRef.current !== null) cancelAnimationFrame(compositionFrameRef.current)
      compositionFrameRef.current = null
      viewRef.current?.destroy()
      viewRef.current = null
    }
    // The view is created once; later drafts arrive through draftId changes or replaceDraft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Edits from outside (a failed send coming back, an arrived one leaving) wait until no
  // composition, transcription or pasted-text editor is open, so none of them loses input. The
  // result starts a fresh editor state (undo must not mix sent and unsent content), with the caret
  // kept on the same text.
  const applyRemovals = useCallback(() => {
    const view = viewRef.current
    if (!view || view.composing || activeBlockIdRef.current || transcriptionRef.current) return
    for (const { edit, done } of pendingRemovalsRef.current.splice(0)) {
      const result = edit(documentToDraft(view.state))
      if (!result) { done(null); continue }
      const focused = view.hasFocus
      const head = Math.max(0, view.state.selection.main.head + result.caretShift)
      resetState(result.draft)
      view.dispatch({ selection: EditorSelection.cursor(snapOutsideChips(view.state, Math.min(head, view.state.doc.length))), annotations: Transaction.addToHistory.of(false) })
      if (focused) view.focus()
      done(result.draft)
    }
  }, [resetState])
  applyRemovalsRef.current = applyRemovals
  useEffect(() => { if (!activeBlockId) applyRemovals() }, [activeBlockId, applyRemovals])
  useEffect(() => () => {
    for (const { done } of pendingRemovalsRef.current.splice(0)) done('detached')
  }, [])

  const mountedDraftIdRef = useRef(draftId)
  useEffect(() => {
    if (mountedDraftIdRef.current === draftId) return
    mountedDraftIdRef.current = draftId
    caretWasPlacedRef.current = false
    focusAfterTranscriptionRef.current = false
    pendingQuotesRef.current = []
    resetState(value)
  }, [draftId, resetState, value])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({ effects: disabledCompartment.reconfigure(disabledExtensions(disabled)) })
    if (disabled) {
      updateMention(null, false)
      setActiveBlockId(null)
      setActiveAttachmentRef(null)
    } else if (focusAfterTranscriptionRef.current) {
      focusAfterTranscriptionRef.current = false
      view.focus()
    }
    if (!disabled) insertPendingQuotes()
  }, [disabled, disabledCompartment, insertPendingQuotes, updateMention])

  useEffect(() => {
    viewRef.current?.dispatch({ effects: placeholderCompartment.reconfigure(placeholderAttributes(placeholder)) })
  }, [placeholder, placeholderCompartment])

  const flushForSubmit = useCallback((): ComposerDraft => {
    // Letters that joined the last sent composition belong to this draft.
    retiredViewRef.current?.finish()
    const view = viewRef.current
    if (!view) return makePlainComposerDraft()
    setCompositionPresence(false)
    emit(view)
    return documentToDraft(view.state)
  }, [emit, setCompositionPresence])

  const focusEnd = useCallback(() => {
    const view = viewRef.current
    if (!view) return
    view.focus()
    view.dispatch({ selection: EditorSelection.cursor(view.state.doc.length), scrollIntoView: true })
  }, [])

  const findChip = useCallback((key: string): ComposerChip | null => {
    const view = viewRef.current
    if (!view) return null
    return getComposerChips(view.state).find(chip => (chip.segment.type === 'attachment' ? chip.segment.ref : chip.segment.id) === key) || null
  }, [])

  const beginTranscription = useCallback(() => {
    const view = viewRef.current
    if (!view || disabledRef.current || transcriptionRef.current) return false
    // A pointer on the microphone may have blurred an in-progress composition.
    flushForSubmit()
    const pos = caretWasPlacedRef.current ? view.state.selection.main.head : view.state.doc.length
    transcriptionRef.current = { draftId: draftIdRef.current, from: pos, to: pos, text: '' }
    return true
  }, [flushForSubmit])

  const updateTranscription = useCallback((text: string) => {
    const view = viewRef.current
    const owner = transcriptionRef.current
    if (!view || !owner || owner.draftId !== draftIdRef.current || owner.text === text) return
    // Partial results stay out of history; endTranscription records one step.
    view.dispatch({
      changes: { from: owner.from, to: owner.to, insert: text },
      annotations: [composerEdit.of(true), Transaction.addToHistory.of(false)],
    })
    owner.to = owner.from + text.length
    owner.text = text
  }, [])

  const endTranscription = useCallback((shouldFocus = false) => {
    const view = viewRef.current
    const owner = transcriptionRef.current
    if (!view || !owner || owner.draftId !== draftIdRef.current) return
    transcriptionRef.current = null
    if (owner.text) {
      suppressEmitRef.current = true
      try {
        view.dispatch({ changes: { from: owner.from, to: owner.to }, annotations: [composerEdit.of(true), Transaction.addToHistory.of(false)] })
      } finally {
        suppressEmitRef.current = false
      }
      view.dispatch({
        changes: { from: owner.from, insert: owner.text },
        selection: EditorSelection.cursor(owner.from + owner.text.length),
        userEvent: 'input.transcription',
        annotations: [composerEdit.of(true), isolateHistory.of('full')],
      })
    }
    // Recording has already closed a touch keyboard; its end doesn't bring it back.
    if (shouldFocus && !isPrimaryPointerCoarse()) {
      if (disabledRef.current) focusAfterTranscriptionRef.current = true
      else view.focus()
    }
    applyRemovalsRef.current()
  }, [])

  useImperativeHandle(forwardedRef, () => ({
    focus: () => viewRef.current?.focus(),
    keepsFocus,
    flushForSubmit,
    insertAttachments: (files, point) => {
      const view = viewRef.current
      if (view) insertAttachmentsAt(view, files, point)
    },
    insertQuote: (reference, text) => {
      pendingQuotesRef.current.push({ type: 'quote', id: newChipId(), reference, text })
      insertPendingQuotes()
    },
    replaceMentionQuery: query => {
      const view = viewRef.current
      const mention = mentionRef.current
      if (!view || !mention || disabledRef.current) return
      view.dispatch({
        changes: { from: mention.from + 1, to: mention.to, insert: query },
        selection: EditorSelection.cursor(mention.from + 1 + query.length),
        scrollIntoView: true,
        userEvent: 'input.mention',
      })
      view.focus()
    },
    insertReference: (reference, shown) => {
      const view = viewRef.current
      const mention = mentionRef.current
      if (!view || !mention || disabledRef.current) return
      insertChips(view, [{ type: 'reference', id: newChipId(), reference, ...(shown && shown !== referenceName(reference) ? { shown } : {}) }], EditorSelection.range(mention.from, mention.to))
      view.focus()
    },
    openAttachment: ref => {
      const chip = findChip(ref)
      if (chip) openChip(chip)
    },
    removeAttachment: ref => {
      const view = viewRef.current
      const chip = findChip(ref)
      if (view && chip) removeChip(view, chip)
    },
    replaceDraft: (draft, shouldFocusEnd = false) => {
      resetState(draft)
      if (shouldFocusEnd) focusEnd()
    },
    editWhenIdle: (edit, done) => {
      pendingRemovalsRef.current.push({ edit, done })
      applyRemovals()
    },
    beginTranscription,
    updateTranscription,
    endTranscription,
  }), [applyRemovals, beginTranscription, endTranscription, findChip, flushForSubmit, focusEnd, insertAttachmentsAt, insertChips, insertPendingQuotes, keepsFocus, openChip, removeChip, resetState, updateTranscription])

  const handleClick = useCallback((event: React.MouseEvent) => {
    const view = viewRef.current
    const button = event.target instanceof Element ? event.target.closest('button') : null
    const element = button?.closest<HTMLElement>(CHIP_SELECTOR)
    if (!view || !button || !element || disabledRef.current) return
    const chip = findChip(chipElementKey(element))
    if (!chip) return
    event.preventDefault()
    if (button.dataset.composerNotify) {
      const focused = document.activeElement === button
      toggleNotify(view, chip)
      if (focused) view.dom.querySelector<HTMLElement>(`[data-composer-reference-id="${chipElementKey(element)}"] [data-composer-notify]`)?.focus()
    } else if (button.dataset.composerBlockRemove) removeChip(view, chip)
    else openChip(chip)
  }, [findChip, openChip, removeChip, toggleNotify])

  const closeModal = useCallback(() => {
    setActiveBlockId(null)
    setActiveAttachmentRef(null)
    const key = openChipKeyRef.current
    requestAnimationFrame(() => {
      const button = [...(hostRef.current?.querySelectorAll<HTMLElement>(CHIP_SELECTOR) || [])]
        .find(element => chipElementKey(element) === key)
        ?.querySelector<HTMLButtonElement>('[data-composer-block-open]')
      if (button) button.focus()
      else viewRef.current?.focus()
    })
  }, [])

  // Replaces a chip's text and metadata as one undoable step.
  const replaceChip = useCallback((chip: ComposerChip, segment: ComposerPastedTextSegment) => {
    const view = viewRef.current
    if (!view || disabledRef.current) return false
    const text = serializeComposerSegment(segment)
    view.dispatch({
      changes: { from: chip.from, to: chip.to, insert: text },
      effects: addComposerChips.of([{ from: chip.from, to: chip.from + text.length, segment, revision: chip.revision + 1 }]),
      selection: EditorSelection.cursor(chip.from + text.length),
      userEvent: 'input.chip',
      annotations: isolateHistory.of('full'),
    })
    return true
  }, [])

  const activeBlockChip = activeBlockId ? findChip(activeBlockId) : null
  const activeBlock = activeBlockChip?.segment.type === 'pasted-text' ? activeBlockChip.segment : null
  const activeAttachmentChip = activeAttachmentRef ? findChip(activeAttachmentRef) : null
  const activeAttachment = activeAttachmentChip?.segment.type === 'attachment' ? activeAttachmentChip.segment : null
  const activeAttachmentFile = activeAttachment ? resolveAttachmentFile(activeAttachment.ref) : undefined
  // While an image is previewed, the viewer switches among the draft's own previewable
  // images in draft order. Object URLs are made from the editor-owned Files for that time only.
  const draftImages = useMemo((): ImageGalleryEntry[] | null => {
    if (!activeAttachment || !activeAttachmentFile || !isSafeImagePreviewMime(activeAttachment.mimeType)) return null
    const view = viewRef.current
    const images = (view ? getComposerChips(view.state) : []).flatMap(chip => {
      if (chip.segment.type !== 'attachment' || !isSafeImagePreviewMime(chip.segment.mimeType)) return []
      const file = chip.segment.ref === activeAttachment.ref ? activeAttachmentFile : resolveAttachmentFile(chip.segment.ref)
      return file ? [{ segment: chip.segment, file }] : []
    })
    const sequence = images.some(image => image.segment.ref === activeAttachment.ref) ? images : [{ segment: activeAttachment, file: activeAttachmentFile }]
    return sequence.map(({ segment, file }) => ({ key: `draft:${segment.ref}`, src: URL.createObjectURL(file), mimeType: segment.mimeType, title: segment.name }))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the draft cannot change under the modal viewer
  }, [activeAttachment, activeAttachmentFile])
  useEffect(() => () => { for (const image of draftImages || []) URL.revokeObjectURL(image.src) }, [draftImages])
  const activeImageSrc = activeAttachment ? draftImages?.find(image => image.key === `draft:${activeAttachment.ref}`)?.src : undefined
  const draftGallery = useImageGalleryStore(draftImages || NO_DRAFT_IMAGES)

  return (
    <div
      data-composer-editor
      className="relative"
      onClick={handleClick}
      // Ticking keeps the caret, and a phone's keyboard, where they are.
      onMouseDown={event => { if (event.target instanceof Element && event.target.closest('[data-composer-notify]')) event.preventDefault() }}
      onKeyDown={(event) => {
        // Chip controls are outside CodeMirror's input handling; keep history keys working there.
        const view = viewRef.current
        const key = event.key.toLowerCase()
        if (!view || !(event.target instanceof HTMLButtonElement) || !(event.ctrlKey || event.metaKey) || (key !== 'z' && key !== 'y')) return
        event.preventDefault()
        // The focused chip may be removed by this step; keep focus in the editor.
        view.focus()
        if (key === 'y' || event.shiftKey) redo(view)
        else undo(view)
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onBlur()
      }}
    >
      <div ref={hostRef} />
      {!disabled && activeBlock && activeBlockChip && (
        <PastedTextModal
          text={activeBlock.text}
          onClose={closeModal}
          onSave={(text) => {
            const chip = findChip(activeBlock.id)
            if (chip && replaceChip(chip, { ...activeBlock, text })) closeModal()
          }}
          onRestoreToText={(text) => {
            const view = viewRef.current
            const chip = findChip(activeBlock.id)
            if (!view || !chip || disabledRef.current) return
            view.dispatch({
              changes: { from: chip.from, to: chip.to, insert: text },
              selection: EditorSelection.cursor(chip.from + text.length),
              userEvent: 'input.chip',
              annotations: isolateHistory.of('full'),
            })
            setActiveBlockId(null)
            requestAnimationFrame(() => viewRef.current?.focus())
          }}
        />
      )}
      {!disabled && activeAttachment && activeImageSrc && <ImageGalleryContext.Provider value={draftGallery}>
        <ImagePreviewDialog src={activeImageSrc} mimeType={activeAttachment.mimeType} title={activeAttachment.name} galleryItem={`draft:${activeAttachment.ref}`} onClose={() => setActiveAttachmentRef(null)} />
      </ImageGalleryContext.Provider>}
      {!disabled && activeAttachment && activeAttachmentChip && !activeImageSrc && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 p-4" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setActiveAttachmentRef(null) }}>
          <div role="dialog" aria-modal="true" aria-label={t('composer.attachment.info')} className="w-full max-w-lg rounded-lg border border-fw-border bg-fw-surface p-4 shadow-xl">
            <div className="font-medium text-fw-text-strong">{activeAttachment.name}</div>
            <div className="mt-1 text-sm text-fw-text-muted">{activeAttachment.mimeType || 'application/octet-stream'} · {formatCount(activeAttachment.size)} B</div>
            {!activeAttachmentFile && <div className="mt-2 text-sm text-fw-warning">{t('composer.attachment.mustReattach')}</div>}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              {!activeAttachmentFile && (
                <>
                  <button type="button" data-composer-reattach className="rounded border border-fw-border px-3 py-1.5 text-sm text-fw-text hover:bg-fw-hover" onClick={() => reattachInputRef.current?.click()}>
                    {t('composer.attachment.reattach')}
                  </button>
                  <input ref={reattachInputRef} type="file" className="hidden" tabIndex={-1} aria-hidden="true" onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    const view = viewRef.current
                    if (!file || !view || disabledRef.current) return
                    onReattachFile(activeAttachment.ref, file)
                    const segment: ComposerAttachmentSegment = { ...activeAttachment, name: file.name || activeAttachment.name, mimeType: file.type || 'application/octet-stream', size: file.size }
                    view.dispatch({
                      effects: updateComposerChip.of({ from: activeAttachmentChip.from, segment, previous: activeAttachment }),
                      annotations: isolateHistory.of('full'),
                    })
                    setActiveAttachmentRef(null)
                  }} />
                </>
              )}
              <button type="button" className="rounded border border-fw-border px-3 py-1.5 text-sm text-fw-danger" onClick={() => {
                const view = viewRef.current
                if (view) removeChip(view, activeAttachmentChip)
                setActiveAttachmentRef(null)
              }}>{t('composer.attachment.remove')}</button>
              <button type="button" className="rounded bg-fw-accent px-3 py-1.5 text-sm text-fw-accent-text" onClick={() => setActiveAttachmentRef(null)}>{t('common.close')}</button>
            </div>
          </div>
        </div>, document.body,
      )}
    </div>
  )
})

export default memo(InlineComposerEditor, (previous, next) => (
  previous.draftId === next.draftId
  && previous.disabled === next.disabled
  && previous.placeholder === next.placeholder
))
