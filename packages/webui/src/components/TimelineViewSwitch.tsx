import { Layers, List, MessagesSquare } from 'lucide-react'
import SegmentedControl from './SegmentedControl'
import { useI18n } from '../i18n/react'
import type { TimelineView } from '../chatPreferences'

const VIEWS = ['conversation', 'grouped', 'detailed'] as const satisfies readonly TimelineView[]
// Distinct outlines at 16px: speech bubbles, a stack of grouped layers, a full list.
const ICONS = { conversation: MessagesSquare, grouped: Layers, detailed: List } as const
const LABELS = { detailed: 'sessionMenu.view.detailed', grouped: 'sessionMenu.view.grouped', conversation: 'sessionMenu.view.conversation' } as const
const DETAILS = { detailed: 'sessionMenu.view.detailedDetail', grouped: 'sessionMenu.view.groupedDetail', conversation: 'sessionMenu.view.conversationDetail' } as const

/**
 * The timeline view switch: the three views as icons that switch at once, each named in its tooltip
 * and accessible name, with the tooltip's second line saying what the view shows. The Chat header
 * shows it; in a Chat narrower than 640px the Session options panel shows it in a row instead.
 */
export default function TimelineViewSwitch({ view, onChange, size = 'default', attribute = 'data-timeline-view-switch' }: {
  view: TimelineView
  onChange: (view: TimelineView) => void
  size?: 'default' | 'compact'
  attribute?: `data-${string}`
}) {
  const { t } = useI18n()
  return (
    <SegmentedControl
      label={t('sessionMenu.timelineView')}
      value={view}
      onChange={onChange}
      attribute={attribute}
      size={size}
      display="icon"
      options={VIEWS.map(mode => ({ value: mode, label: t(LABELS[mode]), description: t(DETAILS[mode]), icon: ICONS[mode] }))}
    />
  )
}
