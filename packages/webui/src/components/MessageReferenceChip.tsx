import { createContext, createElement, memo, useContext, useState } from 'react'
import { Send } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { referenceIcon, referenceIconShapes, referenceName, shortenReferencePath, type MessageReference, type ReferenceIcon } from '../messageReference'
import { MessageQuoteContext } from './MessageQuote'

export function ReferenceIconView({ icon, size, className }: { icon: ReferenceIcon; size: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    {referenceIconShapes(icon).map(([tag, attributes], index) => createElement(tag, { key: index, ...attributes }))}
  </svg>
}

/** Copies of this Session's messages that are still on their way or didn't arrive, as `notifyKey`s. */
export const NotifyDeliveryContext = createContext<{ waiting: ReadonlySet<string>; failed: ReadonlySet<string> } | null>(null)
export const notifyKey = (seq: number, session: string) => `${seq} ${session}`

const NOTIFIED = {
  waiting: ['timeline.reference.notifying', 'timeline.reference.openNotifying'],
  sent: ['timeline.reference.notified', 'timeline.reference.openNotified'],
  failed: ['timeline.reference.notNotified', 'timeline.reference.openNotNotified'],
} as const

/**
 * A reference inside a sent message, at its place in the text. Sessions and files open; a shortened
 * path that can't be opened shows itself in full. The text stays whole for copying and quoting.
 * `seq` is the message's number, which it has once it is in the history: only then can a copy leave.
 */
export const MessageReferenceChip = memo(function MessageReferenceChip({ reference, notified = false, seq }: { reference: MessageReference; notified?: boolean; seq?: number }) {
  const { t } = useI18n()
  const open = useContext(MessageQuoteContext)?.openReference?.(reference)
  const deliveries = useContext(NotifyDeliveryContext)
  const key = notified && seq !== undefined && reference.kind === 'session' ? notifyKey(seq, reference.session) : null
  const delivery = !notified ? null : !key || deliveries?.waiting.has(key) ? 'waiting' : deliveries?.failed.has(key) ? 'failed' : 'sent'
  const name = referenceName(reference)
  const short = shortenReferencePath(reference)
  const [expanded, setExpanded] = useState(false)
  const content = <>
    <ReferenceIconView icon={referenceIcon(reference)} size={13} className="shrink-0" />
    <span className="foxwarm-reference-label">{short && !expanded ? <>{short[0]}<span className="foxwarm-reference-hidden">{short[1]}</span>{short[2]}</> : name}</span>
    {delivery && <span data-search-exclude className="foxwarm-reference-notified"><Send size={11} aria-hidden="true" />{t(NOTIFIED[delivery][0])}</span>}
  </>
  const shared = { 'data-message-reference': reference.kind, className: 'foxwarm-message-reference', title: reference.kind === 'session' ? reference.session : name }
  return open
    ? <button type="button" {...shared} data-notified={delivery ?? undefined} aria-label={delivery ? t(NOTIFIED[delivery][1], { name }) : t(reference.kind === 'session' ? 'timeline.reference.openSession' : 'timeline.reference.openFile', { name })} onClick={event => { event.stopPropagation(); open(event.currentTarget) }}>{content}</button>
    : short ? <button type="button" {...shared} data-expanded={expanded || undefined} aria-expanded={expanded} aria-label={name} onClick={event => { event.stopPropagation(); setExpanded(value => !value) }}>{content}</button>
    : <span {...shared}>{content}</span>
})
