import { useState, type ReactNode } from 'react'
import { useI18n } from '../i18n/react'
import SegmentedControl from './SegmentedControl'
import SessionSequenceView from './SessionSequenceView'
import SessionWaterfallView from './SessionWaterfallView'

type TimelineView = 'columns' | 'waterfall'
const VIEW_KEY = 'foxwarm.timeline.view'

export interface TimelineScope { sessionId?: string; connectedOnly: boolean; expansion?: ReadonlyMap<string, boolean> }
export interface TimelineViewProps {
  expansion?: ReadonlyMap<string, boolean>
  onExpansionChange: (expansion: ReadonlyMap<string, boolean>) => void
  pinned: string | null
  connectedOnly: boolean
  setConnectedOnly: (connected: boolean) => void
  onSelectSession: (sessionId: string) => void
  viewSwitch: ReactNode
}

/** Both forms share the scope retained by the Management host. */
export default function SessionTimeline({ scope, onScopeChange, currentSession, onSelectSession }: {
  scope: TimelineScope
  onScopeChange: (scope: TimelineScope) => void
  currentSession?: string
  onSelectSession: (sessionId: string) => void
}) {
  const { t } = useI18n()
  const [view, setView] = useState<TimelineView>(() => localStorage.getItem(VIEW_KEY) === 'columns' ? 'columns' : 'waterfall')
  const change = (next: TimelineView) => { localStorage.setItem(VIEW_KEY, next); setView(next) }
  const viewSwitch = (
    <SegmentedControl label={t('sequence.view')} size="compact" attribute="data-timeline-view" value={view} onChange={change}
      options={[{ value: 'waterfall', label: t('sequence.view.waterfall'), title: t('waterfall.description') }, { value: 'columns', label: t('sequence.view.columns'), title: t('sequence.description') }]} />
  )
  const pinned = scope.sessionId || currentSession || null
  const View = view === 'waterfall' ? SessionWaterfallView : SessionSequenceView
  return <View pinned={pinned} connectedOnly={scope.connectedOnly} onSelectSession={onSelectSession} viewSwitch={viewSwitch}
    expansion={scope.expansion} onExpansionChange={expansion => onScopeChange({ ...scope, expansion })}
    setConnectedOnly={connectedOnly => onScopeChange({ ...scope, sessionId: pinned ?? undefined, connectedOnly })} />
}
