import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy, Download, ExternalLink, File as FileIcon, RefreshCw, WrapText, X } from 'lucide-react'
import { copyTextToClipboard } from './chatShared'
import ImagePreviewDialog, { isSafeImagePreviewMime } from './ImagePreviewDialog'
import { MarkdownContent, MessageMarkdownSurface } from './AssistantMarkdown'
import SimpleCodeEditor from './SimpleCodeEditor'
import { formatCount } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { t as translate } from '../i18n/core'
import { formatJson } from '../jsonFormat'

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
      /** Image source when it differs from `url` (a raster preview of the same file). */
      imageUrl?: string
      /** The read route refuses the file for its size; the viewer says so without requesting it. */
      overReadLimit?: boolean
    }

type Loaded =
  | { state: 'loading' }
  | { state: 'error'; message: string }
  | { state: 'binary'; size?: number }
  | { state: 'text'; text: string; shownBytes: number; size?: number; truncated: boolean }

export const formatFileSize = (size?: number) => size === undefined ? '' : size < 1024 ? `${formatCount(size)} B` : size < 1024 * 1024 ? `${formatCount(Math.round(size / 1024))} KB` : `${formatCount(size / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`

const RASTER_EXTENSIONS: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }
const extensionOf = (name: string) => /\.([^./\\]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''

/** The raster MIME type the image viewer shows this file as, if any. */
export const fileImageMime = (name: string, mimeType?: string): string | null =>
  isSafeImagePreviewMime(mimeType) ? mimeType!.toLowerCase() : !mimeType || mimeType === 'application/octet-stream' ? RASTER_EXTENSIONS[extensionOf(name)] ?? null : null

// Formats that are never text, whatever their bytes look like: a PDF without compressed streams,
// for one, is valid ASCII. These go straight to the download (and new tab) page.
const BINARY_EXTENSIONS = new Set([
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar', 'war', 'apk', 'ipa', 'whl', 'nupkg', 'deb', 'rpm', 'dmg', 'iso',
  'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'epub', 'doc', 'xls', 'ppt',
  'mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'oga', 'opus', 'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi',
  'avif', 'bmp', 'ico', 'tif', 'tiff', 'heic', 'psd', 'woff', 'woff2', 'ttf', 'otf',
  'exe', 'dll', 'so', 'dylib', 'o', 'a', 'class', 'wasm', 'pyc', 'sqlite', 'db',
])
const BINARY_MIME_TYPES = new Set(['application/pdf', 'application/zip', 'application/gzip', 'application/x-tar', 'application/x-7z-compressed', 'application/vnd.rar', 'application/x-rar-compressed', 'application/x-bzip2', 'application/x-xz', 'application/wasm'])
const isBinaryFormat = (name: string, mimeType?: string) => {
  const mime = mimeType?.toLowerCase().split(';')[0].trim()
  return BINARY_EXTENSIONS.has(extensionOf(name)) || (!!mime && (BINARY_MIME_TYPES.has(mime) || /^(audio|video|font)\//.test(mime) || (mime.startsWith('image/') && mime !== 'image/svg+xml')))
}
const ascii = (value: string) => Array.from(value, char => char.charCodeAt(0))
const PDF_SIGNATURE = ascii('%PDF-')
const ZIP_SIGNATURES = [ascii('PK\x03\x04'), ascii('PK\x05\x06')]
const startsWith = (bytes: Uint8Array, signature: number[], at = 0) => signature.every((byte, index) => bytes[at + index] === byte)
/** Signatures of binary formats that can pass the text check. A PDF header may follow up to 1 KiB of junk. */
const hasBinarySignature = (bytes: Uint8Array) => ZIP_SIGNATURES.some(signature => startsWith(bytes, signature))
  || Array.from({ length: Math.min(bytes.length, 1024) }, (_, at) => at).some(at => bytes[at] === 0x25 && startsWith(bytes, PDF_SIGNATURE, at))

const textKind = (name: string, mimeType?: string): 'markdown' | 'json' | 'text' => {
  const extension = extensionOf(name)
  if (['md', 'markdown', 'mdx'].includes(extension) || mimeType === 'text/markdown') return 'markdown'
  if (extension === 'json' || mimeType === 'application/json') return 'json'
  return 'text'
}

async function failure(response: Response): Promise<string> {
  if (response.status === 404) return translate('timeline.files.fileUnavailable')
  if (response.status === 413) return translate('fileViewer.tooLarge')
  const payload = await response.json().catch(() => null) as { error?: unknown } | null
  return typeof payload?.error === 'string' && payload.error ? payload.error : translate('fileViewer.loadFailed')
}

/** Reads at most `TEXT_PREVIEW_BYTES` of the file and decides whether it is UTF-8 text. */
async function readTextPrefix(url: string, size: number | undefined, signal: AbortSignal): Promise<Loaded> {
  const response = await fetch(url, { credentials: 'same-origin', signal })
  if (!response.ok) return { state: 'error', message: await failure(response) }
  const length = Number(response.headers.get('Content-Length'))
  const chunks: Uint8Array[] = []
  let total = 0
  let ended = false
  if (response.body) {
    const reader = response.body.getReader()
    while (total <= TEXT_PREVIEW_BYTES) {
      const { done, value } = await reader.read()
      if (done) { ended = true; break }
      chunks.push(value)
      total += value.length
    }
    if (!ended) void reader.cancel().catch(() => {})
  } else {
    const all = new Uint8Array(await response.arrayBuffer())
    chunks.push(all)
    total = all.length
    ended = true
  }
  const shownBytes = Math.min(total, TEXT_PREVIEW_BYTES)
  const bytes = new Uint8Array(shownBytes)
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= shownBytes) break
    const part = chunk.subarray(0, shownBytes - offset)
    bytes.set(part, offset)
    offset += part.length
  }
  const truncated = !ended || total > TEXT_PREVIEW_BYTES
  const known = size ?? (Number.isFinite(length) && length > 0 ? length : ended ? total : undefined)
  if (bytes.subarray(0, SNIFF_BYTES).includes(0) || hasBinarySignature(bytes)) return { state: 'binary', size: known }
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
  /** Where focus returns on close, when the element that opened the viewer is gone (a menu item). */
  returnFocus?: HTMLElement | null
}

/**
 * The one file viewer ([D-webui-file-viewer]): a modal for text (line numbers, wrap toggle),
 * Markdown (Rendered and Source) and JSON (pretty-printed, folded), handing images to the
 * full-screen image viewer and offering a download for anything else.
 */
export default function FileViewerDialog(props: Props) {
  const { content, title } = props
  const image = content.kind === 'file' ? fileImageMime(title, content.mimeType) : null
  if (content.kind === 'file' && image && !content.overReadLimit) {
    return <ImagePreviewDialog src={content.imageUrl ?? content.url} mimeType={image} title={title} onClose={props.onClose}
      onDownload={props.onDownload} downloadPending={props.downloadPending} downloadError={props.downloadError} />
  }
  return <TextViewer {...props} />
}

const toolButton = 'inline-flex h-8 min-w-8 items-center justify-center gap-1 rounded-md border border-fw-border px-2 text-xs text-fw-text hover:bg-fw-hover disabled:cursor-not-allowed disabled:opacity-50'

function TextViewer({ title, subtitle, content, onClose, onRefresh, status, snapshotVersion = 0, onDownload, downloadPending, downloadUnavailable, downloadError, openHref, returnFocus }: Props) {
  const { t } = useI18n()
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const copyTimeoutRef = useRef<number | null>(null)
  const mountedRef = useRef(false)
  const [copied, setCopied] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [markdownMode, setMarkdownMode] = useState<'rendered' | 'source'>('rendered')
  const [loaded, setLoaded] = useState<Loaded>(content.kind === 'file' ? { state: 'loading' } : { state: 'text', text: content.text, shownBytes: 0, truncated: false })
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

  // Escape closes the viewer wherever focus is, before Monaco or Chat see the key. Tab from outside
  // the dialog (focus dropped to the page) comes back into it; Tab inside wraps at the overlay.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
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
      event.preventDefault()
      event.stopPropagation()
      onCloseRef.current()
    }
    document.addEventListener('keydown', keydown, true)
    return () => document.removeEventListener('keydown', keydown, true)
  }, [])

  const binaryFormat = content.kind === 'file' && isBinaryFormat(title, content.mimeType)
  const overLimit = content.kind === 'file' && !!content.overReadLimit
  useEffect(() => {
    if (fileUrl === null) return
    if (overLimit) {
      setLoaded({ state: 'error', message: translate('fileViewer.tooLarge') })
      return
    }
    if (binaryFormat) {
      setLoaded({ state: 'binary', size: fileSize })
      return
    }
    const controller = new AbortController()
    setLoaded({ state: 'loading' })
    readTextPrefix(fileUrl, fileSize, controller.signal).then(result => {
      if (!controller.signal.aborted) setLoaded(result)
    }, error => {
      if (!controller.signal.aborted) setLoaded({ state: 'error', message: error instanceof Error && error.message ? error.message : translate('fileViewer.loadFailed') })
    })
    return () => controller.abort()
  }, [fileUrl, fileSize, binaryFormat, overLimit, snapshotVersion])

  const memoryText = content.kind === 'text' ? content.text : null
  useEffect(() => { if (memoryText !== null) setLoaded({ state: 'text', text: memoryText, shownBytes: 0, truncated: false }) }, [memoryText])
  useEffect(() => { setCopied(false) }, [snapshotVersion])

  const kind = content.kind === 'text' ? content.language ?? 'text' : textKind(title, content.mimeType)
  const text = loaded.state === 'text' ? loaded.text : ''
  // A complete JSON file is shown indented, each value spelled as in the file; in-memory JSON is
  // already formatted.
  const shownText = useMemo(() => {
    if (kind !== 'json' || content.kind !== 'file' || loaded.state !== 'text' || loaded.truncated) return text
    return formatJson(text) ?? text
  }, [kind, content.kind, loaded, text])
  const loading = content.kind === 'text' ? !!content.loading : loaded.state === 'loading'
  const viewKind = loaded.state === 'text' ? kind : loaded.state === 'binary' ? 'unsupported' : loaded.state
  const showEditor = loaded.state === 'text' && !(kind === 'markdown' && markdownMode === 'rendered')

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
      title={downloadUnavailable || t('fileViewer.link.download')} aria-label={t('fileViewer.link.download')}>
      <Download size={14} />{primary ? t('fileViewer.link.download') : null}
    </button>
  ) : null
  const newTabLink = (primary: boolean) => openHref ? (
    <a href={openHref} target="_blank" rel="noopener noreferrer" data-file-viewer-new-tab className={primary ? 'inline-flex items-center gap-1.5 rounded-md border border-fw-border px-3 py-1.5 text-xs text-fw-text hover:bg-fw-hover' : toolButton}
      title={t('fileViewer.link.newTab')} aria-label={t('fileViewer.link.newTab')}>
      <ExternalLink size={14} />{primary ? t('fileViewer.link.newTab') : null}
    </a>
  ) : null

  return createPortal(
    <div
      data-file-viewer-overlay
      className="fixed inset-0 z-50 flex items-center justify-center bg-fw-overlay/50 p-2 sm:p-4"
      onClick={(event) => { event.stopPropagation(); onClose() }}
      onKeyDown={(event) => {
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
        className="flex h-[85vh] min-h-0 w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl dark:bg-fw-canvas"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-fw-border px-3 py-2.5 sm:px-4">
          <div className="min-w-0 flex-1">
            <div id={titleId} className="truncate text-sm font-semibold text-fw-text-strong" title={title}>{title}</div>
            {subtitle ? <div className="truncate font-mono text-[11px] text-fw-text-muted" title={subtitle} data-file-viewer-subtitle>{subtitle}</div> : null}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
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
              <button type="button" aria-pressed={wrap} onClick={() => setWrap(value => !value)} title={t('fileViewer.wrap')} aria-label={t('fileViewer.wrap')} data-file-viewer-wrap
                className={`${toolButton} ${wrap ? 'border-fw-accent-border bg-fw-accent-surface text-fw-accent' : ''}`}>
                <WrapText size={14} />
              </button>
            ) : null}
            {onRefresh ? <button type="button" onClick={onRefresh} className={toolButton} title={t('common.refresh')} aria-label={t('common.refresh')}><RefreshCw size={14} /></button> : null}
            {loaded.state === 'text' ? (
              <button type="button" onClick={handleCopy} disabled={!shownText || loading} className={toolButton} title={copied ? t('common.copied') : t('common.copy')} aria-label={copied ? t('common.copied') : t('common.copy')} data-file-viewer-copy>
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            ) : null}
            {loaded.state === 'text' ? newTabLink(false) : null}
            {loaded.state === 'text' ? downloadButton(false) : null}
            <button ref={closeRef} type="button" onClick={onClose} aria-label={t('common.close')} title={t('common.close')} className="rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"><X size={18} /></button>
          </div>
        </div>
        {status}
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
            <div data-file-viewer-rendered className="min-h-0 flex-1 overflow-auto px-4 py-3 sm:px-6">
              <div className="mx-auto max-w-3xl"><MessageMarkdownSurface><MarkdownContent text={shownText} citations={false} /></MessageMarkdownSurface></div>
            </div>
          ) : showEditor && (shownText || content.kind === 'file') ? (
            <SimpleCodeEditor key={`${snapshotVersion}:${kind}`} value={shownText} onChange={ignoreChange} readOnly height="100%" wordWrap={wrap}
              language={kind === 'json' || kind === 'markdown' ? kind : undefined} fileName={title}
              initialFoldLevel={kind === 'json' && content.kind === 'text' ? 2 : undefined} focusRequest={1} ariaLabel={title} />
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
      </div>
    </div>, document.body,
  )
}

const ignoreChange = () => {}

const focusableIn = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], textarea, input, [tabindex="0"]'))
  .filter(element => element.tabIndex >= 0 && element.getClientRects().length > 0)
