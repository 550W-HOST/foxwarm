import { File as FileIcon, MessageSquareQuote, TriangleAlert } from 'lucide-react'
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { composerDraftPreview, type ComposerAttachmentSegment, type ComposerDraft } from '../composerDraft'
import { useI18n } from '../i18n/react'
import { isSafeImagePreviewMime } from './ImagePreviewDialog'

const isConversation = (target: EventTarget | null) => target instanceof Element && !!target.closest('.foxwarm-chat-message-region')

/** Longer than the time between a touch's end and the click it makes. */
const CLICK_AFTER_TOUCH_MS = 400

/**
 * Whether the message box is being written in: its editor has the focus. The answer waits while a
 * press inside the composer is under way, since a press takes the focus before its click, and a
 * layout that changed in between would move the pressed button away.
 */
export function useComposerEditing(rootRef: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [editing, setEditing] = useState(false)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root || !enabled) return
    let pressed = false, frame = 0, timer = 0, tap: { x: number; y: number; time: number } | null = null
    const focused = () => !!root.querySelector('[data-composer-editor]')?.contains(document.activeElement)
    const read = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { if (!pressed) setEditing(focused()) })
    }
    const release = () => { window.clearTimeout(timer); if (pressed) { pressed = false; read() } }
    const focusIn = () => { if (focused()) setEditing(true) }
    const pointerDown = (event: PointerEvent) => {
      window.clearTimeout(timer)
      pressed = event.target instanceof Node && root.contains(event.target)
      tap = isConversation(event.target) ? { x: event.clientX, y: event.clientY, time: event.timeStamp } : null
    }
    // A tap on the conversation puts the keyboard away; scrolling it or holding a word doesn't. iOS
    // makes no click of a tap on plain text, and a tapped control keeps its place until its own click.
    const leave = () => { if (focused()) (document.activeElement as HTMLElement).blur() }
    const pointerUp = (event: PointerEvent) => {
      if (tap && event.timeStamp - tap.time < CLICK_AFTER_TOUCH_MS && Math.hypot(event.clientX - tap.x, event.clientY - tap.y) < 10
        && !(event.target as Element).closest?.('a, button, input, summary, [role="button"]')) leave()
      tap = null
      window.clearTimeout(timer)
      timer = window.setTimeout(release, CLICK_AFTER_TOUCH_MS)
    }
    const click = (event: MouseEvent) => {
      if (isConversation(event.target)) leave()
      release()
    }
    root.addEventListener('focusin', focusIn)
    root.addEventListener('focusout', read)
    document.addEventListener('pointerdown', pointerDown, true)
    document.addEventListener('pointerup', pointerUp, true)
    document.addEventListener('pointercancel', release, true)
    document.addEventListener('click', click, true)
    setEditing(focused())
    return () => {
      cancelAnimationFrame(frame)
      window.clearTimeout(timer)
      root.removeEventListener('focusin', focusIn)
      root.removeEventListener('focusout', read)
      document.removeEventListener('pointerdown', pointerDown, true)
      document.removeEventListener('pointerup', pointerUp, true)
      document.removeEventListener('pointercancel', release, true)
      document.removeEventListener('click', click, true)
      setEditing(false)
    }
  }, [enabled, rootRef])
  return editing
}

function Thumbnail({ attachment, file, count }: { attachment: ComposerAttachmentSegment; file?: File; count: number }) {
  const image = !!file && isSafeImagePreviewMime(attachment.mimeType)
  const [src, setSrc] = useState<string>()
  useEffect(() => {
    if (!file || !image) { setSrc(undefined); return }
    const url = URL.createObjectURL(file)
    setSrc(url)
    return () => URL.revokeObjectURL(url)
  }, [file, image])
  return <span data-composer-summary-attachments={count} className="relative mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-fw-sm border border-fw-border bg-fw-surface-sunken text-fw-text-muted">
    {src ? <img src={src} alt="" className="h-full w-full rounded-[inherit] object-cover" /> : <FileIcon size={16} />}
    {count > 1 && <span className="absolute -right-1.5 -top-1.5 min-w-4 rounded-full bg-fw-text-strong px-1 text-center text-fw-caption font-semibold leading-4 text-fw-surface">{count}</span>}
  </span>
}

/**
 * What the phone's message box holds while it is one row: the draft's beginning, or its placeholder.
 * It lies over the editor, which stays mounted, and a tap opens that in the same gesture, so iOS
 * raises the keyboard. Assistive technology uses the editor itself.
 */
export default function ComposerSummary({ draft, notes, placeholder, recording, disabled, resolveFile, onOpen }: {
  draft: ComposerDraft
  /** How many annotations go with the message. */
  notes: number
  placeholder: string
  recording: boolean
  disabled: boolean
  resolveFile: (ref: string) => File | undefined
  onOpen: () => void
}) {
  const { t } = useI18n()
  const attachments = draft.segments.filter(segment => segment.type === 'attachment')
  const missing = attachments.some(attachment => !resolveFile(attachment.ref))
  const text = composerDraftPreview({ ...draft, segments: draft.segments.filter(segment => segment.type !== 'attachment') })
  const content = !!text || !!attachments.length || !!notes
  return <div aria-hidden="true" data-composer-summary={content ? 'draft' : 'empty'} onClick={disabled ? undefined : onOpen}
    className="flex min-w-0 items-center gap-1.5 text-[16px] leading-6 text-fw-text-strong">
    {attachments.length > 0 && <Thumbnail attachment={attachments[0]} file={resolveFile(attachments[0].ref)} count={attachments.length} />}
    {notes > 0 && <span className="inline-flex shrink-0 items-center gap-1 text-fw-control text-fw-accent"><MessageSquareQuote size={16} />{notes}</span>}
    {missing ? <span className="flex min-w-0 items-center gap-1 text-fw-ui text-fw-warning"><TriangleAlert size={16} className="shrink-0" /><span className="truncate">{t('composer.summary.reattach')}</span></span>
      : recording && !text ? <span className="truncate text-fw-text-muted">{t('composer.summary.listening')}</span>
      : content ? <><span className="shrink-0 text-fw-control font-medium text-fw-accent">{t('composer.summary.draft')}</span><span className="min-w-0 truncate">{text}</span></>
      : <span className="truncate text-fw-text-subtle">{placeholder}</span>}
  </div>
}
