import { createContext, memo, useContext, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, TextQuote } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { clipQuoteText, documentQuoteName, formatQuoteReference, QUOTE_MESSAGE_LIMIT, type DocumentQuote, type QuoteReference } from '../messageQuote'
import type { MessageReference } from '../messageReference'
import { clampContentStyle, IconToggleButton, type Message } from './chatShared'
import { getContextBlockMetaFromMessage } from './ContextBlockCard'
import { readTimelineElement } from './timelineSelection'
import { NotePlaceText } from './DocNotes'

export interface MessageQuoteController {
  /** Puts a quote in this Chat's composer; null where there is nothing to write in. */
  quote: ((reference: QuoteReference, text: string) => void) | null
  /** Shows the quoted message or summary. */
  open: (reference: QuoteReference) => void
  /** Shows a quoted file or brief; null for one this reader can't open. */
  openDocument?: (document: DocumentQuote) => ((quote: string, from: HTMLElement) => void) | null
  /** Opens the Session or file a reference names; null for what this reader can't open. */
  openReference?: (reference: MessageReference) => ((from: HTMLElement) => void) | null
}

export const MessageQuoteContext = createContext<MessageQuoteController | null>(null)

/** `97372` for a message, `B#2324:97000-97210` for a CTX-BLOCK with its raw range, '' when not persisted. */
export function quoteSource(message: Message): string {
  const block = message.role === 'model' ? getContextBlockMetaFromMessage(message) : null
  if (block) return `B#${block.id}:${block.rawStartSeq}-${block.rawEndSeq}`
  const seq = message.__meta?.seq
  if (message.__meta?.queuedPreview || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return ''
  return String(seq)
}

/** Quotes the beginning of a whole message, as its card or bubble shows it. */
export function QuoteMessageButton({ seq, surface }: { seq: number; surface: string }) {
  const { t } = useI18n()
  const quote = useContext(MessageQuoteContext)?.quote
  if (!quote) return null
  const label = t('timeline.quote.message')
  return (
    <IconToggleButton data-message-quote aria-label={label} title={label} active={false} onClick={event => {
      event.preventDefault()
      event.stopPropagation()
      const element = event.currentTarget.closest(surface)
      if (element) quote(String(seq), clipQuoteText(readTimelineElement(element), QUOTE_MESSAGE_LIMIT))
    }}>
      <TextQuote size={12} />
    </IconToggleButton>
  )
}

const QUOTE_LINES = 4

/** A quote inside a sent message, at its place in the text. */
export const MessageQuoteBlock = memo(function MessageQuoteBlock({ reference, document, text, reveal = false }: { reference: QuoteReference; document?: DocumentQuote; text: string; reveal?: boolean }) {
  const { t } = useI18n()
  const controller = useContext(MessageQuoteContext)
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  const textRef = useRef<HTMLSpanElement>(null)
  const open = expanded || reveal
  useLayoutEffect(() => {
    const element = textRef.current
    if (!element || open) return
    const measure = () => setClipped(element.scrollHeight > element.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [open, text])
  const openDocument = document && controller?.openDocument?.(document)
  const canOpen = document ? !!openDocument : !!controller
  const label = document ? t('notes.open') : reference.startsWith('B#') ? t('timeline.quote.openBlock') : t('timeline.quote.open')
  return (
    <blockquote data-message-quote-block={document ? 'document' : reference} className="foxwarm-message-quote flex min-w-0 max-w-full items-start gap-2 border-l-2 border-current pl-2 text-fw-control" style={{ lineHeight: '1.3em' }}>
      <span className="min-w-0 flex-1">
        <span ref={textRef} data-message-quote-text className="block whitespace-pre-wrap [overflow-wrap:anywhere] opacity-85" style={open ? undefined : clampContentStyle(QUOTE_LINES)}>{text || (document ? documentQuoteName(document) : formatQuoteReference(reference))}</span>
        {document && <span data-message-quote-place className="block text-fw-small opacity-75"><NotePlaceText note={{ ...document, quote: text }} document={!!text || !!document.brief} /></span>}
        {(clipped || expanded) && !reveal && <button type="button" data-search-exclude data-message-quote-expand aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          className="foxwarm-touch-link block text-fw-small underline-offset-2 opacity-75 hover:underline hover:opacity-100">
          {expanded ? t('timeline.quote.less') : t('timeline.quote.more')}
        </button>}
      </span>
      {canOpen && <button type="button" data-search-exclude data-message-quote-open aria-label={label} data-tooltip onClick={event => openDocument ? openDocument(text, event.currentTarget) : controller!.open(reference)}
        className="foxwarm-touch-target foxwarm-touch-target-28 -my-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-fw-sm opacity-75 hover:bg-fw-hover hover:text-fw-text-strong hover:opacity-100 focus-visible:opacity-100">
        <ArrowUpRight size={14} aria-hidden="true" />
      </button>}
    </blockquote>
  )
})
