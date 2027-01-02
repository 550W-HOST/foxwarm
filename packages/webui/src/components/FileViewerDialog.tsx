import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, Code2, Copy, Download, ExternalLink, File as FileIcon, MessageSquarePlus, MoreHorizontal, Music, RefreshCw, WrapText, X } from 'lucide-react'
import { isIosApp, openRawFile } from '../iosApp'
import { isPrimaryPointerCoarse } from '../pointerQueries'
import { PhoneFileLayers, usePhoneLayer } from '../phoneSessionPanel'
import { copyTextToClipboard } from '../clipboard'
import { ViewerCaption } from './FileCaption'
import ImagePreviewDialog, { isSafeImagePreviewMime } from './ImagePreviewDialog'
import { MarkdownContent, MessageMarkdownSurface } from './AssistantMarkdown'
import type { CodeLinkActivate } from './CodeFileLink'
import type { CodeLinkBase } from '../codeFileLinks'
import SimpleCodeEditor from './SimpleCodeEditor'
import ContextMenu from './ContextMenu'
import { NoteButton, NotedText, NoteEditor, NotePickHint, NotesBar, revealNote, useDocNotes, type Fresh, type NotePlace } from './DocNotes'
import { RangeSelectionBar } from './SelectionActionBar'
import { useMobileChatViewport } from '../chatPreferences'
import type { CodeEditorHandle } from '../codeEditor/runtime'
import { formatLines, parseLines, type DocNote } from '../docNotes'
import { clipQuoteText, QUOTE_SELECTION_LIMIT, type DocumentQuote } from '../messageQuote'
import { useBackdropDismiss } from './backdropDismiss'
import { formatCount } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { t as translate } from '../i18n/core'
import { formatJson } from '../jsonFormat'
import { frontMatterAsCode } from '../markdownFrontMatter'
import { tooltip } from '../tooltip'

/** Text beyond this many bytes is not loaded; the viewer shows the beginning and offers the download. */
export const TEXT_PREVIEW_BYTES = 1024 * 1024
/** A NUL byte in this prefix marks a file as binary. */
const SNIFF_BYTES = 8192

/**
 * What the viewer shows: text the caller already holds (with an optional language and a
 * loading state for a refresh), or a file it reads from a same-origin URL.
 */
export type FileViewerContent =
  | { kind: 'text'; text: string; language?: 'json' | 'markdown'; loading?: boolean }
  | {
      kind: 'file'
      url: string
      size?: number
      mimeType?: string
      /**
       * Image, video or audio source when it differs from `url`: the same file served inline with
       * its media type, and with byte ranges for the players.
       */
      previewUrl?: string
      /** The read route refuses the file for its size; the viewer says so without requesting it. */
      overReadLimit?: boolean
    }

type Loaded =
  | { state: 'loading' }
  | { state: 'media'; media: 'video' | 'audio' }
  | { state: 'error'; message: string; tooLarge?: boolean; missing?: boolean }
  | { state: 'binary'; size?: number }
  | { state: 'text'; text: string; shownBytes: number; size?: number; truncated: boolean }

export const formatFileSize = (size?: number) => size === undefined ? '' : size < 1024 ? `${formatCount(size)} B` : size < 1024 * 1024 ? `${formatCount(Math.round(size / 1024))} KB` : `${formatCount(size / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`

const RASTER_EXTENSIONS: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
const extensionOf = (name: string) => /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''

/** The raster MIME type the image viewer shows this file as, if any. */
export const fileImageMime = (name: string, mimeType?: string): string | null =>
  isSafeImagePreviewMime(mimeType) ? mimeType!.toLowerCase() : !mimeType || mimeType === 'application/octet-stream' ? RASTER_EXTENSIONS[extensionOf(name)] ?? null : null

const MEDIA_EXTENSIONS: Record<string, 'video' | 'audio'> = {
  mp4: 'video', m4v: 'video', webm: 'video', mov: 'video',
  mp3: 'audio', m4a: 'audio', aac: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', wav: 'audio', flac: 'audio',
}

/**
 * Whether the viewer plays this file as video or audio: by a `video/*` or `audio/*` MIME type, or
 * by extension when the type is unknown. Whether the browser can decode it shows when it plays.
 */
export const fileMediaKind = (name: string, mimeType?: string): 'video' | 'audio' | null => {
  const type = mimeType?.toLowerCase().split(';')[0].trim()
  if (type?.startsWith('video/')) return 'video'
  if (type?.startsWith('audio/')) return 'audio'
  return !type || type === 'application/octet-stream' ? MEDIA_EXTENSIONS[extensionOf(name)] ?? null : null
}

const ascii = (value: string) => Array.from(value, char => char.charCodeAt(0))
// Binary formats whose leading bytes can still pass the text check: a PDF without compressed
// streams is valid ASCII. Only a signature at the start of the file counts; text may mention one.
const BINARY_SIGNATURES = [ascii('%PDF-'), ascii('PK\x03\x04'), ascii('PK\x05\x06')]
const startsWith = (bytes: Uint8Array, signature: number[]) => signature.every((byte, index) => bytes[index] === byte)
/** A file is binary by its content: a NUL byte in its first 8 KiB, or a binary signature at offset 0. */
const looksBinary = (bytes: Uint8Array) => bytes.subarray(0, SNIFF_BYTES).includes(0) || BINARY_SIGNATURES.some(signature => startsWith(bytes, signature))

const textKind = (name: string, mimeType?: string): 'markdown' | 'json' | 'text' => {
  const extension = extensionOf(name)
  if (['md', 'markdown', 'mdx'].includes(extension) || mimeType === 'text/markdown') return 'markdown'
  if (extension === 'json' || mimeType === 'application/json') return 'json'
  return 'text'
}

async function failure(response: Response): Promise<Loaded> {
  if (response.status === 404) return { state: 'error', message: translate('timeline.files.fileUnavailable'), missing: true }
  if (response.status === 413) return { state: 'error', message: translate('fileViewer.tooLarge'), tooLarge: true }
  const payload = await response.json().catch(() => null) as { error?: unknown } | null
  return { state: 'error', message: typeof payload?.error === 'string' && payload.error ? payload.error : translate('fileViewer.loadFailed') }
}

const concat = (chunks: Uint8Array[], limit: number) => {
  const bytes = new Uint8Array(Math.min(limit, chunks.reduce((sum, chunk) => sum + chunk.length, 0)))
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= bytes.length) break
    const part = chunk.subarray(0, bytes.length - offset)
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes
}

/** Reads at most `TEXT_PREVIEW_BYTES` of the file and decides from its content whether it is UTF-8 text. */
async function readTextPrefix(url: string, size: number | undefined, signal: AbortSignal): Promise<Loaded> {
  const response = await fetch(url, { credentials: 'same-origin', signal })
  if (!response.ok) return failure(response)
  const length = Number(response.headers.get('Content-Length'))
  const chunks: Uint8Array[] = []
  let total = 0
  let ended = false
  if (response.body) {
    const reader = response.body.getReader()
    let sniffed = false
    while (total <= TEXT_PREVIEW_BYTES) {
      const { done, value } = await reader.read()
      if (done) { ended = true; break }
      chunks.push(value)
      total += value.length
      // A binary file is known from its first 8 KiB; the rest isn't read.
      if (!sniffed && total >= SNIFF_BYTES) {
        sniffed = true
        if (looksBinary(chunks.length === 1 ? chunks[0] : concat(chunks, SNIFF_BYTES))) break
      }
    }
    if (!ended) void reader.cancel().catch(() => {})
  } else {
    const all = new Uint8Array(await response.arrayBuffer())
    chunks.push(all)
    total = all.length
    ended = true
  }
  const shownBytes = Math.min(total, TEXT_PREVIEW_BYTES)
  const bytes = concat(chunks, shownBytes)
  const truncated = !ended || total > TEXT_PREVIEW_BYTES
  const known = size ?? (Number.isFinite(length) && length > 0 ? length : ended ? total : undefined)
  if (looksBinary(bytes)) return { state: 'binary', size: known }
  try {
    // A cut inside a multi-byte character is not an error: `stream` leaves it pending.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated })
    return { state: 'text', text, shownBytes, size: known, truncated }
  } catch {
    return { state: 'binary', size: known }
  }
}

interface Props {
  /** File name, also used to choose the language and the Markdown/JSON views. */
  title: string
  /** A second header line, such as the full path. */
  subtitle?: string
  /** The path a phone's More actions copies. */
  copyPath?: string
  /** What the file was sent with, shown under the title. */
  caption?: string
  content: FileViewerContent
  onClose: () => void
  onRefresh?: () => void
  /** A notice row under the header (state of the shown content). */
  status?: ReactNode
  /** A new snapshot of in-memory text: the editor restarts and the copy state resets. */
  snapshotVersion?: number
  onDownload?: () => void
  downloadPending?: boolean
  /** Why the download can't be offered (the file is over a route's limit); the button stays disabled. */
  downloadUnavailable?: string
  downloadError?: string
  /** The raw file for the browser to render itself. */
  openHref?: string
  /** The read route answered 413: the file is over its size limit (it may have grown since a stat). */
  onReadTooLarge?: () => void
  /** Where focus returns on close, when the element that opened the viewer is gone (a menu item). */
  returnFocus?: HTMLElement | null
  /**
   * File links in the rendered Markdown: they resolve against `base` (the file's directory on its
   * Node) and open the file-link menu through `activate`.
   */
  markdownLinks?: { base: CodeLinkBase; activate: CodeLinkActivate | undefined }
  /** Layers the viewer opens above itself (the file-link menu, a further viewer). */
  overlays?: ReactNode
  /** Opens the file in Code, for editing; the caller closes the viewer. */
  onOpenInCode?: () => void
  /** What notes on the shown file quote; without it the file takes no notes. */
  noteSource?: DocumentQuote
  /** The quoted part to show on opening. */
  reveal?: DocumentQuote & { quote: string }
  /** A line to show and place the cursor on (a file link's line); Markdown opens as Source then. */
  revealLine?: number
}

/**
 * The one file viewer ([D-webui-file-viewer]): a modal for text (line numbers, wrap toggle),
 * Markdown (Rendered and Source) and JSON (pretty-printed, folded) and the native video and audio
 * players, handing images to the full-screen image viewer and offering a download for anything else.
 */
export default function FileViewerDialog(props: Props) {
  usePhoneLayer(props.onClose)
  const { content, title } = props
  const image = content.kind === 'file' ? fileImageMime(title, content.mimeType) : null
  if (content.kind === 'file' && image && !content.overReadLimit) {
    return <ImagePreviewDialog src={content.previewUrl ?? content.url} mimeType={image} title={title} caption={props.caption} onClose={props.onClose}
      onDownload={props.onDownload} downloadPending={props.downloadPending} downloadError={props.downloadError} noteSource={props.noteSource} reveal={props.reveal} />
  }
  return <TextViewer {...props} />
}

const toolButton = 'inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-md border border-fw-border px-2 text-xs text-fw-text hover:bg-fw-hover disabled:cursor-not-allowed disabled:opacity-50'

function TextViewer({ title, subtitle, copyPath, caption, content, onClose, onRefresh, status, snapshotVersion = 0, onDownload, downloadPending, downloadUnavailable, downloadError, openHref, returnFocus, onReadTooLarge, markdownLinks, overlays, onOpenInCode, revealLine, noteSource, reveal }: Props) {
  const { t } = useI18n()
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const copyTimeoutRef = useRef<number | null>(null)
  const mountedRef = useRef(false)
  const [copied, setCopied] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [markdownMode, setMarkdownMode] = useState<'rendered' | 'source'>(revealLine ? 'source' : 'rendered')
  const kind = content.kind === 'text' ? content.language ?? 'text' : textKind(title, content.mimeType)
  // A quoted part of rendered Markdown is found there; of anything else, by its line.
  const shownLine = revealLine ?? (kind === 'markdown' ? undefined : parseLines(reveal?.lines)?.start)
  const revealRequest = useMemo(() => shownLine ? { line: shownLine, column: 1 } : null, [shownLine])
  const overLimit = content.kind === 'file' && !!content.overReadLimit
  // Video and audio play from their source in the native player; the file isn't read as text.
  const media = content.kind === 'file' && !overLimit ? fileMediaKind(title, content.mimeType) : null
  const mediaUrl = content.kind === 'file' ? content.previewUrl ?? content.url : null
  const [loaded, setLoaded] = useState<Loaded>(content.kind === 'file' ? media ? { state: 'media', media } : { state: 'loading' } : { state: 'text', text: content.text, shownBytes: 0, truncated: false })
  const fileUrl = content.kind === 'file' ? content.url : null
  const fileSize = content.kind === 'file' ? content.size : undefined

  useEffect(() => {
    mountedRef.current = true
    const previousFocus = document.activeElement
    closeRef.current?.focus({ preventScroll: true })
    return () => {
      mountedRef.current = false
      if (copyTimeoutRef.current !== null) window.clearTimeout(copyTimeoutRef.current)
      const target = previousFocus instanceof HTMLElement && previousFocus.isConnected ? previousFocus : returnFocus
      if (target?.isConnected) target.focus({ preventScroll: true })
    }
  }, [])

  // Escape closes the viewer wherever focus is, before the editor or Chat see the key. Tab from outside
  // the dialog (focus dropped to the page) comes back into it; Tab inside wraps at the overlay. Both
  // only while the viewer is the top layer: a menu or another viewer opened above it handles its own.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const backdrop = useBackdropDismiss(onClose)
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!isTopLayer(overlayRef.current)) return
      if (event.key === 'Tab') {
        const dialog = dialogRef.current
        const active = document.activeElement
        if (!dialog || (active instanceof Node && dialog.contains(active))) return
        event.preventDefault()
        const focusable = focusableIn(dialog)
        ;(event.shiftKey ? focusable[focusable.length - 1] : focusable[0])?.focus({ preventScroll: true })
        return
      }
      if (event.key !== 'Escape' || event.isComposing) return
      // A comment box cancels itself.
      if (event.target instanceof Element && event.target.closest('[data-note-box]')) return
      if (notesRef.current.escape()) { event.preventDefault(); event.stopPropagation(); return }
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', keydown, true)
    return () => document.removeEventListener('keydown', keydown, true)
  }, [])

  // Notes (webui-document-notes): on rendered Markdown by block, on source by line, else on the file.
  const notes = useDocNotes(noteSource ?? null, { text: loaded.state === 'text' ? loaded.text : undefined })
  const notesRef = useRef(notes)
  notesRef.current = notes
  const mobile = useMobileChatViewport()
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null)
  const [editor, setEditor] = useState<CodeEditorHandle | null>(null)
  const sourceRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [newer, setNewer] = useState<Loaded | null>(null)
  useEffect(() => { setNewer(null) }, [fileUrl, snapshotVersion])
  const reading = useRef<Promise<Loaded | null> | null>(null)
  /** Reads the file again, once at a time, and offers a new version. */
  const recheck = useCallback(async () => {
    if (!fileUrl) return null
    const next = await (reading.current ??= readTextPrefix(fileUrl, undefined, new AbortController().signal).catch(() => null).finally(() => { reading.current = null }))
    const changed = next?.state === 'text' && loaded.state === 'text' && next.text !== loaded.text
    if (changed && mountedRef.current) setNewer(next)
    return { next, changed }
  }, [fileUrl, loaded])
  const readForSend = async (): Promise<Fresh> => {
    if (loaded.state !== 'text' || !fileUrl) return {}
    const read = await recheck()
    if (read?.next?.state === 'error' && read.next.missing) return 'missing'
    if (read?.next?.state !== 'text') { notes.fail({ key: 'notes.readFailed' }); return null }
    return read.changed ? null : { text: read.next.text }
  }
  const watching = notes.notes.length > 0 && loaded.state === 'text'
  useEffect(() => {
    if (!watching) return
    const check = () => { if (!document.hidden) void recheck() }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => { window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', check) }
  }, [watching, recheck])
  useEffect(() => {
    if (!reveal || loaded.state !== 'text') return
    const frame = requestAnimationFrame(() => revealNote(scrollRef.current, reveal))
    return () => cancelAnimationFrame(frame)
  }, [reveal, loaded.state])

  const onReadTooLargeRef = useRef(onReadTooLarge)
  onReadTooLargeRef.current = onReadTooLarge
  useEffect(() => {
    if (fileUrl === null) return
    if (media) {
      setLoaded({ state: 'media', media })
      return
    }
    if (overLimit) {
      setLoaded({ state: 'error', message: translate('fileViewer.tooLarge') })
      return
    }
    const controller = new AbortController()
    setLoaded({ state: 'loading' })
    readTextPrefix(fileUrl, fileSize, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setLoaded(result)
      if (result.state === 'error' && result.tooLarge) onReadTooLargeRef.current?.()
    }, error => {
      if (!controller.signal.aborted) setLoaded({ state: 'error', message: error instanceof Error && error.message ? error.message : translate('fileViewer.loadFailed') })
    })
    return () => controller.abort()
  }, [fileUrl, fileSize, overLimit, media, snapshotVersion])

  const memoryText = content.kind === 'text' ? content.text : null
  useEffect(() => { if (memoryText !== null) setLoaded({ state: 'text', text: memoryText, shownBytes: 0, truncated: false }) }, [memoryText])
  useEffect(() => { setCopied(false) }, [snapshotVersion])

  const text = loaded.state === 'text' ? loaded.text : ''
  // A complete JSON file is shown indented, each value spelled as in the file; in-memory JSON is
  // already formatted.
  const shownText = useMemo(() => {
    // A link to a line keeps the file's own lines.
    if (kind !== 'json' || content.kind !== 'file' || loaded.state !== 'text' || loaded.truncated || shownLine) return text
    return formatJson(text) ?? text
  }, [kind, content.kind, loaded, text, shownLine])
  const loading = content.kind === 'text' ? !!content.loading : loaded.state === 'loading'
  const viewKind = loaded.state === 'text' ? kind : loaded.state === 'binary' ? 'unsupported' : loaded.state === 'media' ? loaded.media : loaded.state
  // The player's error (a format the browser can't decode, an unreadable file) is the
  // can't-be-previewed state with the download.
  // A focused player that errors unmounts; focus moves on to the fallback's Download (or Close)
  // instead of dropping to the page behind the dialog.
  const refocusAfterMediaError = useRef(false)
  const mediaFailed = (event: React.SyntheticEvent<HTMLMediaElement>) => {
    refocusAfterMediaError.current = document.activeElement === event.currentTarget
    setLoaded({ state: 'binary', size: fileSize })
  }
  useEffect(() => {
    if (!refocusAfterMediaError.current || loaded.state !== 'binary') return
    refocusAfterMediaError.current = false
    const download = dialogRef.current?.querySelector<HTMLElement>('[data-file-viewer-fallback] [data-file-viewer-download]:not(:disabled)')
    ;(download ?? closeRef.current)?.focus({ preventScroll: true })
  }, [loaded.state])
  const showEditor = loaded.state === 'text' && !(kind === 'markdown' && markdownMode === 'rendered')

  // Lines are the file's own only while the shown text is.
  const ownLines = shownText === text
  useEffect(() => { editor?.setNotedLines(ownLines ? notes.notes.flatMap(note => note.changed ? [] : parseLines(note.lines) ?? []) : []) }, [editor, notes.notes, ownLines])
  const sourcePlace = (): { place: NotePlace; anchor: { left: number; top: number; bottom: number } } | null => {
    const selection = editor?.selection()
    const quote = selection && clipQuoteText(selection.text, QUOTE_SELECTION_LIMIT)
    if (!selection || !quote) return null
    const box = selection.box ?? { left: window.innerWidth / 2, top: window.innerHeight / 2, bottom: window.innerHeight / 2 }
    return { place: { quote, ...(ownLines ? { lines: formatLines(selection.start, selection.end) } : {}) }, anchor: box }
  }
  const writeNote = (from: HTMLElement) => {
    if (loaded.state === 'text' && !showEditor) { notes.setPicking(!notes.picking); return }
    const box = from.getBoundingClientRect()
    const at = showEditor ? sourcePlace() : null
    notes.begin(at?.place ?? { quote: '' }, at?.anchor ?? { left: box.left, top: box.top, bottom: box.bottom })
  }
  const revealInViewer = (note: DocNote) => {
    const line = parseLines(note.lines)?.start
    if (showEditor && line) editor?.revealPosition(line, 1)
    else revealNote(scrollRef.current, note)
  }

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(shownText)
      if (!mountedRef.current) return
      setCopied(true)
      if (copyTimeoutRef.current !== null) window.clearTimeout(copyTimeoutRef.current)
      copyTimeoutRef.current = window.setTimeout(() => {
        setCopied(false)
        copyTimeoutRef.current = null
      }, 1500)
    } catch (error) {
      console.error('Failed to copy file text:', error)
    }
  }

  // While a download is being signed the button stays focusable (aria-disabled): a disabled
  // button would drop keyboard focus to the page behind the modal.
  const download = () => { if (!downloadPending && !downloadUnavailable) onDownload?.() }
  const downloadButton = (primary: boolean) => onDownload ? (
    <button type="button" onClick={download} disabled={!!downloadUnavailable} aria-disabled={downloadPending || undefined} data-file-viewer-download
      className={primary ? 'inline-flex items-center gap-1.5 rounded-md bg-fw-accent px-3 py-1.5 text-xs font-medium text-fw-accent-text hover:opacity-90 disabled:opacity-50 aria-disabled:opacity-50' : `${toolButton} aria-disabled:opacity-50`}
      aria-label={t('fileViewer.link.download')} {...tooltip({ detail: downloadUnavailable })}>
      <Download size={14} />{primary ? t('fileViewer.link.download') : null}
    </button>
  ) : null
  const newTabLink = (primary: boolean) => openHref ? (
    <a href={openHref} target="_blank" rel="noopener noreferrer" onClick={event => { if (isIosApp()) { event.preventDefault(); openRawFile(openHref, title) } }} data-file-viewer-new-tab className={primary ? 'inline-flex items-center gap-1.5 rounded-md border border-fw-border px-3 py-1.5 text-xs text-fw-text hover:bg-fw-hover' : toolButton}
      data-tooltip aria-label={t('fileViewer.link.newTab')}>
      <ExternalLink size={14} />{primary ? t('fileViewer.link.newTab') : null}
    </a>
  ) : null

  // Beside Comment a phone has room for one more button.
  const collapsed = mobile && notes.enabled && (loaded.state === 'text' || loaded.state === 'media')

  return createPortal(<>
    <div
      ref={overlayRef}
      {...backdrop}
      data-file-viewer-overlay
      className="fixed inset-0 z-50 flex items-center justify-center bg-fw-overlay/50 p-2 sm:p-4"
      onClick={(event) => { event.stopPropagation(); backdrop.onClick(event) }}
      onKeyDown={(event) => {
        // A menu open above this viewer dismisses itself on Escape at the document.
        if (event.key === 'Escape' && !isTopLayer(overlayRef.current)) return
        // Portal events still bubble through the owning card/Chat. Keep editor Find local.
        event.stopPropagation()
        if (event.key !== 'Tab' || !dialogRef.current) return
        const focusable = focusableIn(dialogRef.current)
        if (!focusable.length) return
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus({ preventScroll: true })
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-file-viewer
        data-file-viewer-kind={viewKind}
        /* Audio takes the height of its player; text, video and the fallbacks fill the tall body. */
        className={`flex ${viewKind === 'audio' ? 'max-h-[85vh]' : 'h-[85vh]'} min-h-0 w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl dark:bg-fw-canvas`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className={`flex shrink-0 items-center justify-between gap-2 px-3 sm:px-4 ${caption ? 'pb-1.5 pt-2.5' : 'border-b border-fw-border py-2.5'}`}>
          <div className="min-w-0 flex-1">
            <div id={titleId} className="truncate text-sm font-semibold text-fw-text-strong" title={title}>{title}</div>
            {subtitle ? <div className="truncate font-mono text-[11px] text-fw-text-muted" title={subtitle} data-file-viewer-subtitle>{subtitle}</div> : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {notes.enabled && !loading && loaded.state !== 'error' ? <NoteButton compact active={notes.picking} onClick={event => writeNote(event.currentTarget)} /> : null}
            {collapsed ? <button type="button" aria-label={t('fileViewer.more')} aria-haspopup="menu" aria-expanded={!!moreAnchor} data-file-viewer-more onClick={event => setMoreAnchor(event.currentTarget)} className={toolButton}><MoreHorizontal size={16} /></button> : <>
            {kind === 'markdown' && loaded.state === 'text' ? (
              <div role="group" aria-label={t('fileViewer.markdownView')} className="inline-flex h-8 overflow-hidden rounded-md border border-fw-border text-xs" data-file-viewer-markdown-mode={markdownMode}>
                {(['rendered', 'source'] as const).map(mode => (
                  <button key={mode} type="button" aria-pressed={markdownMode === mode} onClick={() => setMarkdownMode(mode)}
                    className={`px-2.5 ${markdownMode === mode ? 'bg-fw-accent-surface font-medium text-fw-accent' : 'text-fw-text hover:bg-fw-hover'}`}>
                    {mode === 'rendered' ? t('fileViewer.rendered') : t('fileViewer.source')}
                  </button>
                ))}
              </div>
            ) : null}
            {showEditor ? (
              <button type="button" aria-pressed={wrap} onClick={() => setWrap(value => !value)} data-tooltip aria-label={t('fileViewer.wrap')} data-file-viewer-wrap
                className={`${toolButton} ${wrap ? 'border-fw-accent-border bg-fw-accent-surface text-fw-accent' : ''}`}>
                <WrapText size={14} />
              </button>
            ) : null}
            {onRefresh ? <button type="button" onClick={onRefresh} className={toolButton} data-tooltip aria-label={t('common.refresh')}><RefreshCw size={14} /></button> : null}
            {onOpenInCode ? <button type="button" onClick={onOpenInCode} className={toolButton} data-tooltip aria-label={t('fileViewer.link.openInCode')} data-file-viewer-open-in-code><Code2 size={14} /></button> : null}
            {loaded.state === 'text' ? (
              <button type="button" onClick={handleCopy} disabled={!shownText || loading} className={toolButton} data-tooltip aria-label={copied ? t('common.copied') : t('common.copy')} data-file-viewer-copy>
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            ) : null}
            {loaded.state === 'text' || loaded.state === 'media' ? newTabLink(false) : null}
            {loaded.state === 'text' || loaded.state === 'media' ? downloadButton(false) : null}
            </>}
            <button ref={closeRef} type="button" onClick={onClose} aria-label={t('common.close')} data-tooltip className="rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"><X size={18} /></button>
          </div>
        </div>
        {caption ? <ViewerCaption text={caption} /> : null}
        {status}
        {newer ? <div role="status" data-file-viewer-newer className="flex shrink-0 items-center gap-2 bg-fw-accent-surface px-4 py-1.5 text-fw-small text-fw-text"><span>{t('notes.newVersion')}</span>
          <button type="button" onClick={() => { setLoaded(newer); setNewer(null) }} className="font-medium text-fw-accent hover:underline">{t('notes.showNew')}</button></div> : null}
        {notes.picking ? <NotePickHint /> : null}
        {loaded.state === 'text' && loaded.truncated ? (
          <div role="status" data-file-viewer-partial className="flex shrink-0 flex-wrap items-center gap-2 border-b border-fw-border-muted bg-fw-neutral-surface px-4 py-1.5 text-xs text-fw-text-muted">
            <span>{loaded.size !== undefined ? t('fileViewer.partial', { shown: formatFileSize(loaded.shownBytes), total: formatFileSize(loaded.size) }) : t('fileViewer.partialUnknown', { shown: formatFileSize(loaded.shownBytes) })}</span>
            {onDownload && !downloadUnavailable ? <button type="button" onClick={download} aria-disabled={downloadPending || undefined} className="font-medium text-fw-accent hover:underline aria-disabled:opacity-50">{t('fileViewer.link.download')}</button> : null}
          </div>
        ) : null}
        {downloadError ? <div role="alert" className="shrink-0 border-b border-fw-danger-border bg-fw-danger-surface px-4 py-1.5 text-xs text-fw-danger">{downloadError}</div> : null}
        {loading ? <div role="status" className="shrink-0 px-4 py-2 text-xs text-fw-text-muted">{t('common.loading')}</div> : null}
        <div data-file-viewer-content className="flex min-h-0 flex-1 flex-col">
          {loaded.state === 'text' && kind === 'markdown' && markdownMode === 'rendered' ? (
            <div ref={scrollRef} data-file-viewer-rendered className="min-h-0 flex-1 overflow-auto px-4 py-3 sm:px-6">
              <div className="mx-auto max-w-3xl"><NotedText notes={notes} revision={shownText} scroller={scrollRef}><MessageMarkdownSurface><MarkdownContent sourceLines={notes.enabled || !!reveal} text={frontMatterAsCode(shownText)} citations={false} linkBase={markdownLinks?.base} onCodeLink={markdownLinks?.activate} /></MessageMarkdownSurface></NotedText></div>
            </div>
          ) : showEditor && (shownText || content.kind === 'file') ? (
            <div ref={sourceRef} className="min-h-0 flex-1">
            <SimpleCodeEditor key={`${snapshotVersion}:${kind}`} onReady={setEditor} value={shownText} onChange={ignoreChange} readOnly height="100%" wordWrap={wrap}
              language={kind === 'json' || kind === 'markdown' ? kind : undefined} fileName={title}
              initialFoldLevel={kind === 'json' && content.kind === 'text' ? 2 : undefined} focusRequest={isPrimaryPointerCoarse() ? undefined : 1} revealRequest={revealRequest} ariaLabel={title} />
            {notes.enabled && editor && <RangeSelectionBar containerRef={sourceRef} resetKey={notes.editing ? 'editing' : ''} className="z-[60]" label={t('notes.write')}
              read={(_, range) => { const at = editor.selection().empty ? null : sourcePlace(); return at && { value: at, first: range, last: range } }}
              actions={at => [{ id: 'note', label: t('notes.write'), icon: <MessageSquarePlus size={14} aria-hidden="true" />, run: () => notes.begin(at.place, at.anchor) }]} />}
            </div>
          ) : loaded.state === 'media' && mediaUrl && loaded.media === 'video' ? (
            <div className="relative min-h-0 flex-1 bg-black">
              {/* Focusable (tabIndex) so the dialog's Tab order reaches the player and its keys. */}
              <video src={mediaUrl} controls preload="metadata" playsInline tabIndex={0} aria-label={title} onError={mediaFailed}
                data-file-viewer-player className="absolute inset-0 h-full w-full object-contain" />
            </div>
          ) : loaded.state === 'media' && mediaUrl ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
              <Music size={36} className="text-fw-text-muted" aria-hidden="true" />
              <div className="max-w-full truncate text-sm font-medium text-fw-text-strong">{title}</div>
              {fileSize !== undefined ? <div className="text-xs text-fw-text-muted">{formatFileSize(fileSize)}</div> : null}
              <audio src={mediaUrl} controls preload="metadata" tabIndex={0} aria-label={title} onError={mediaFailed}
                data-file-viewer-player className="w-full max-w-xl" />
            </div>
          ) : loaded.state === 'binary' || loaded.state === 'error' ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center" data-file-viewer-fallback>
              <FileIcon size={36} className="text-fw-text-muted" aria-hidden="true" />
              <div className="max-w-full truncate text-sm font-medium text-fw-text-strong">{title}</div>
              {loaded.state === 'binary' && loaded.size !== undefined ? <div className="text-xs text-fw-text-muted">{formatFileSize(loaded.size)}</div> : null}
              <p role={loaded.state === 'error' ? 'alert' : undefined} className={`text-sm ${loaded.state === 'error' ? 'text-fw-danger' : 'text-fw-text-muted'}`}>{loaded.state === 'error' ? loaded.message : t('fileViewer.unsupported')}</p>
              <div className="flex flex-wrap items-center justify-center gap-2">{downloadButton(true)}{loaded.state === 'binary' ? newTabLink(true) : null}</div>
              {onDownload && downloadUnavailable ? <p className="text-xs text-fw-text-muted" data-file-viewer-download-unavailable>{downloadUnavailable}</p> : null}
            </div>
          ) : null}
        </div>
        <NotesBar notes={notes} onReveal={loaded.state === 'text' ? revealInViewer : undefined} beforeSend={readForSend} onSent={onClose} />
        <NoteEditor notes={notes} />
      </div>
    </div>
    {moreAnchor ? <ContextMenu open anchor={moreAnchor} trigger={moreAnchor} preferredPlacement="bottom-end" title={title} onClose={() => setMoreAnchor(null)} entries={[
      ...(kind === 'markdown' && loaded.state === 'text' ? (['rendered', 'source'] as const).map(mode => ({ key: mode, selection: 'radio' as const, checked: markdownMode === mode, label: t(mode === 'rendered' ? 'fileViewer.rendered' : 'fileViewer.source'), onSelect: () => setMarkdownMode(mode) })) : []),
      ...(showEditor ? [{ key: 'wrap', checked: wrap, label: t('fileViewer.wrap'), onSelect: () => setWrap(value => !value) }] : []),
      ...(onRefresh ? [{ key: 'refresh', label: t('common.refresh'), onSelect: onRefresh }] : []),
      ...(onOpenInCode ? [{ key: 'code', label: t('fileViewer.link.openInCode'), onSelect: onOpenInCode }] : []),
      ...(loaded.state === 'text' ? [{ key: 'copy', label: t('common.copy'), onSelect: () => void handleCopy() }] : []),
      ...(copyPath ? [{ key: 'path', label: t('fileViewer.link.copyPath'), onSelect: () => void copyTextToClipboard(copyPath).catch(() => {}) }] : []),
      ...(openHref ? [{ key: 'tab', label: t('fileViewer.link.newTab'), onSelect: () => openRawFile(openHref, title) }] : []),
      ...(onDownload && !downloadUnavailable ? [{ key: 'download', label: t('fileViewer.link.download'), onSelect: download }] : []),
    ]} /> : null}
    {overlays ? (
      // Keys in the layers above (the link menu, a further viewer) don't reach Chat either; Escape
      // goes on to the document, where the menu dismisses itself.
      <span className="contents" onKeyDown={(event) => { if (event.key !== 'Escape') event.stopPropagation() }}><OverFile>{overlays}</OverFile></span>
    ) : null}
  </>, document.body,
  )
}

const ignoreChange = () => {}

/** In the phone's Session panel, a further viewer is a layer over the panel's file. */
function OverFile({ children }: { children: ReactNode }) {
  const where = useContext(PhoneFileLayers)
  return <PhoneFileLayers.Provider value={where && 'over'}>{children}</PhoneFileLayers.Provider>
}

// The layers that can stack over a viewer, all portaled to the end of the body in the order they open.
const LAYER_SELECTOR = '[data-file-viewer-overlay], [role="menu"], dialog[open]'
const isTopLayer = (overlay: HTMLElement | null) => {
  const layers = document.querySelectorAll(LAYER_SELECTOR)
  return !!overlay && layers[layers.length - 1] === overlay
}


// The code editor's text is its contenteditable content element, which Tab reaches although its
// `tabIndex` property reads -1.
const focusableIn = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], textarea, input, [tabindex="0"], [contenteditable]:not([contenteditable="false"])'))
  .filter(element => (element.tabIndex >= 0 || (element.isContentEditable && !element.hasAttribute('tabindex'))) && element.getClientRects().length > 0)
