import { createContext, memo, useContext, useState } from 'react'
import { ArrowUp, BellOff, Ellipsis, Hourglass, ScrollText, Trash2 } from 'lucide-react'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import { isHeldDelivery, type SendDelivery } from '../sendDelivery'
import { useI18n } from '../i18n/react'

export type QueuedMessageAction = { type: 'delivery'; delivery: SendDelivery } | { type: 'remove' }

/** Supplied by Chat around the queued preview timeline when the viewer may manage its own queued input. */
export const QueuedMessageActionsContext = createContext<((clientMessageId: string, action: QueuedMessageAction) => void) | null>(null)

/**
 * The delivery note under a user message sent without waking or when idle, and, for the viewer's
 * own queued input, the menu that changes its delivery or removes it.
 */
export const MessageDeliveryNote = memo(function MessageDeliveryNote({ delivery, queued, sentToModel, scriptRunId, clientMessageId, align = 'end' }: {
  delivery: unknown
  queued: boolean
  sentToModel?: boolean
  /** Set on queued previews reserved for a tool script to receive. */
  scriptRunId?: unknown
  clientMessageId?: string
  /** User bubbles sit on the right; Session messages and events on the left. */
  align?: 'start' | 'end'
}) {
  const { t } = useI18n()
  const act = useContext(QueuedMessageActionsContext)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const held = isHeldDelivery(delivery) ? delivery : null
  if (queued && sentToModel) return <div data-search-exclude className="mt-1 text-xs text-fw-text-muted">{t('timeline.delivery.sentToModel')}</div>
  const script = queued && !!scriptRunId
  const manageable = queued && !!act && !!clientMessageId
  if (!held && !manageable && !script) return null
  const current: SendDelivery = held || 'now'
  const choose = (next: SendDelivery) => () => { if (next !== current) act!(clientMessageId!, { type: 'delivery', delivery: next }) }
  const entries: ContextMenuEntry[] = [
    { key: 'now', icon: <ArrowUp size={14} />, label: t('timeline.delivery.sendNow'), selection: 'radio', checked: current === 'now', onSelect: choose('now') },
    { key: 'when-idle', icon: <Hourglass size={14} />, label: t('composer.delivery.whenIdle'), selection: 'radio', checked: current === 'when-idle', onSelect: choose('when-idle') },
    { key: 'no-wake', icon: <BellOff size={14} />, label: t('composer.delivery.noWake'), selection: 'radio', checked: current === 'no-wake', onSelect: choose('no-wake') },
    { key: 'separator', type: 'separator' },
    { key: 'remove', icon: <Trash2 size={14} />, label: t('timeline.delivery.remove'), danger: true, onSelect: () => act!(clientMessageId!, { type: 'remove' }) },
  ]
  const label = script ? t('timeline.delivery.waitingForScript') : held === 'when-idle'
    ? t(queued ? 'timeline.delivery.queuedWhenIdle' : 'timeline.delivery.sentWhenIdle')
    : held === 'no-wake' ? t(queued ? 'timeline.delivery.queuedNoWake' : 'timeline.delivery.sentNoWake') : null
  return (
    <div data-message-delivery={script ? 'script' : held || 'now'} data-search-exclude className={`mt-1 flex items-center gap-1 text-xs leading-5 text-fw-text-muted ${align === 'end' ? 'justify-end' : 'justify-start'}`}>
      {label && <span className="inline-flex items-center gap-1">
        {script ? <ScrollText size={12} aria-hidden="true" /> : held === 'when-idle' ? <Hourglass size={12} aria-hidden="true" /> : <BellOff size={12} aria-hidden="true" />}
        {label}
      </span>}
      {manageable && <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        aria-label={t('timeline.delivery.manage')}
        title={t('timeline.delivery.manage')}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
        className="inline-flex h-5 w-6 items-center justify-center rounded text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring"
      ><Ellipsis size={14} /></button>}
      {manageable && <ContextMenu open={!!anchor} anchor={anchor} preferredPlacement="bottom-end" entries={entries} onClose={() => setAnchor(null)} />}
    </div>
  )
})
