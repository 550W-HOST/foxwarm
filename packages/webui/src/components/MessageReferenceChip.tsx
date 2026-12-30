import { createElement, memo, useContext } from 'react'
import { Send } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { referenceIcon, referenceIconShapes, referenceName, splitReferenceName, type MessageReference, type ReferenceIcon } from '../messageReference'
import { MessageQuoteContext } from './MessageQuote'

export function ReferenceIconView({ icon, size, className }: { icon: ReferenceIcon; size: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
    {referenceIconShapes(icon).map(([tag, attributes], index) => createElement(tag, { key: index, ...attributes }))}
  </svg>
}

/** A reference inside a sent message, at its place in the text. Sessions and files open. */
export const MessageReferenceChip = memo(function MessageReferenceChip({ reference, notified = false }: { reference: MessageReference; notified?: boolean }) {
  const { t } = useI18n()
  const open = useContext(MessageQuoteContext)?.openReference?.(reference)
  const name = referenceName(reference)
  const [head, tail] = splitReferenceName(reference, name)
  const content = <>
    <ReferenceIconView icon={referenceIcon(reference)} size={13} className="shrink-0" />
    <span className="foxwarm-reference-name"><span>{head}</span>{tail && <span>{tail}</span>}</span>
    {notified && <span className="foxwarm-reference-notified"><Send size={11} aria-hidden="true" />{t('timeline.reference.notified')}</span>}
  </>
  const shared = { 'data-message-reference': reference.kind, className: 'foxwarm-message-reference', title: reference.kind === 'session' ? reference.session : name }
  return open
    ? <button type="button" {...shared} data-notified={notified || undefined} aria-label={notified ? t('timeline.reference.openNotified', { name }) : t(reference.kind === 'session' ? 'timeline.reference.openSession' : 'timeline.reference.openFile', { name })} onClick={event => { event.stopPropagation(); open(event.currentTarget) }}>{content}</button>
    : <span {...shared}>{content}</span>
})
