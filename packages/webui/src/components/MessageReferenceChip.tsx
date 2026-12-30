import { createElement, memo, useContext, useState } from 'react'
import { Send } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { referenceIcon, referenceIconShapes, referenceName, shortenReferencePath, type MessageReference, type ReferenceIcon } from '../messageReference'
import { MessageQuoteContext } from './MessageQuote'

export function ReferenceIconView({ icon, size, className }: { icon: ReferenceIcon; size: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    {referenceIconShapes(icon).map(([tag, attributes], index) => createElement(tag, { key: index, ...attributes }))}
  </svg>
}

/**
 * A reference inside a sent message, at its place in the text. Sessions and files open; a shortened
 * path that can't be opened shows itself in full. The text stays whole for copying and quoting.
 */
export const MessageReferenceChip = memo(function MessageReferenceChip({ reference, notified = false }: { reference: MessageReference; notified?: boolean }) {
  const { t } = useI18n()
  const open = useContext(MessageQuoteContext)?.openReference?.(reference)
  const name = referenceName(reference)
  const short = shortenReferencePath(reference)
  const [expanded, setExpanded] = useState(false)
  const content = <>
    <ReferenceIconView icon={referenceIcon(reference)} size={13} className="shrink-0" />
    <span className="foxwarm-reference-label">{short && !expanded ? <>{short[0]}<span className="foxwarm-reference-hidden">{short[1]}</span>{short[2]}</> : name}</span>
    {notified && <span data-search-exclude className="foxwarm-reference-notified"><Send size={11} aria-hidden="true" />{t('timeline.reference.notified')}</span>}
  </>
  const shared = { 'data-message-reference': reference.kind, className: 'foxwarm-message-reference', title: reference.kind === 'session' ? reference.session : name }
  return open
    ? <button type="button" {...shared} data-notified={notified || undefined} aria-label={notified ? t('timeline.reference.openNotified', { name }) : t(reference.kind === 'session' ? 'timeline.reference.openSession' : 'timeline.reference.openFile', { name })} onClick={event => { event.stopPropagation(); open(event.currentTarget) }}>{content}</button>
    : short ? <button type="button" {...shared} data-expanded={expanded || undefined} aria-expanded={expanded} aria-label={name} onClick={event => { event.stopPropagation(); setExpanded(value => !value) }}>{content}</button>
    : <span {...shared}>{content}</span>
})
