import { useRef, useState } from 'react'
import { ChevronDown, ListCollapse, ListTree, MessagesSquare } from 'lucide-react'
import ContextMenu from './ContextMenu'
import { useI18n } from '../i18n/react'
import type { TimelineView } from '../chatPreferences'

const VIEWS = ['conversation', 'grouped', 'detailed'] as const satisfies readonly TimelineView[]
const ICONS = { detailed: ListTree, grouped: ListCollapse, conversation: MessagesSquare } as const
const LABELS = { detailed: 'sessionMenu.view.detailed', grouped: 'sessionMenu.view.grouped', conversation: 'sessionMenu.view.conversation' } as const
const DETAILS = { detailed: 'sessionMenu.view.detailedDetail', grouped: 'sessionMenu.view.groupedDetail', conversation: 'sessionMenu.view.conversationDetail' } as const

/**
 * The Chat header's timeline view control: the current view's icon and name (the name only in a
 * wide pane), opening a single-choice menu with a line on what each view shows.
 */
export default function TimelineViewSwitch({ view, onChange }: { view: TimelineView; onChange: (view: TimelineView) => void }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [keyboard, setKeyboard] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const Icon = ICONS[view]
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-timeline-view-switch={view}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('sessionMenu.timelineViewCurrent', { view: t(LABELS[view]) })}
        title={t('sessionMenu.timelineView')}
        onClick={event => { setKeyboard(event.detail === 0); setOpen(value => !value) }}
        className={`inline-flex h-fw-control items-center gap-1 rounded-fw-control border border-fw-border px-2 text-fw-control text-fw-text hover:bg-fw-hover dark:border-fw-border-strong dark:text-fw-text-strong ${open ? 'bg-fw-hover' : ''}`}
      >
        <Icon className="h-4 w-4" aria-hidden="true" />
        <span className="foxwarm-chat-sm-label">{t(LABELS[view])}</span>
        <ChevronDown className="h-3.5 w-3.5 text-fw-text-muted" aria-hidden="true" />
      </button>
      <ContextMenu
        open={open}
        anchor={buttonRef.current}
        trigger={buttonRef.current}
        preferredPlacement="bottom-end"
        focusOnOpen={keyboard}
        title={t('sessionMenu.timelineView')}
        onClose={() => {
          setOpen(false)
          // Escape or a choice from the keyboard leaves focus on the switch, not on the page.
          if (keyboard || buttonRef.current?.ownerDocument.activeElement?.closest('[role="menu"]')) buttonRef.current?.focus({ preventScroll: true })
        }}
        entries={[
          { key: 'header', type: 'header', label: t('sessionMenu.timelineView') },
          ...VIEWS.map(mode => {
            const ModeIcon = ICONS[mode]
            return {
              key: mode,
              icon: <ModeIcon size={16} />,
              label: t(LABELS[mode]),
              detail: t(DETAILS[mode]),
              checked: view === mode,
              selection: 'radio' as const,
              onSelect: () => onChange(mode),
            }
          }),
        ]}
      />
    </>
  )
}
