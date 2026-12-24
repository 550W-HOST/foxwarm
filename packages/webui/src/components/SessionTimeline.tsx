import { useState } from 'react'
import { useI18n } from '../i18n/react'
import SegmentedControl from './SegmentedControl'
import SessionSequenceView from './SessionSequenceView'
import SessionWaterfallView from './SessionWaterfallView'

type TimelineView = 'columns' | 'waterfall'
const VIEW_KEY = 'foxwarm.timeline.view'

/** The Sessions Timeline in its two forms: Session columns, or a waterfall of their calls. */
export default function SessionTimeline(props: { currentSession?: string; onSelectSession: (sessionId: string) => void }) {
  const { t } = useI18n()
  const [view, setView] = useState<TimelineView>(() => localStorage.getItem(VIEW_KEY) === 'waterfall' ? 'waterfall' : 'columns')
  const change = (next: TimelineView) => { localStorage.setItem(VIEW_KEY, next); setView(next) }
  const viewSwitch = (
    <SegmentedControl label={t('sequence.view')} size="compact" attribute="data-timeline-view" value={view} onChange={change}
      options={[{ value: 'columns', label: t('sequence.view.columns'), title: t('sequence.description') }, { value: 'waterfall', label: t('sequence.view.waterfall'), title: t('waterfall.description') }]} />
  )
  return view === 'waterfall' ? <SessionWaterfallView {...props} viewSwitch={viewSwitch} /> : <SessionSequenceView {...props} viewSwitch={viewSwitch} />
}
