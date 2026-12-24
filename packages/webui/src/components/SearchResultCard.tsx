import { ArrowUpRight, ChevronDown, ChevronUp, Layers, MessageSquareText } from 'lucide-react'
import type { TimelineView } from '../chatPreferences'
import ChatTimeline from './ChatTimeline'
import type { Message } from './chatShared'
import { formatTimelineTimeMarker } from './timelineTime'
import { makeFoxwarmPopupUrl } from '../popupWebUi'
import { t } from '../i18n'
import { sessionDisplayTitle } from '../sessionTitle'
import { useI18n } from '../i18n/react'

/**
 * A message result of the Search tab: a search hit (its message window or CTX-BLOCK card) or an
 * exact reference's window, with Load earlier/later around it.
 */
export type SearchResult = {
  key: string
  sessionId: string
  kind: 'messages' | 'block' | 'unavailable'
  messages: Message[]
  firstSeq?: number
  lastSeq?: number
  hasEarlier: boolean
  hasLater: boolean
  requestedRange?: { startSeq: number; endSeq: number }
  shownRange?: { startSeq: number; endSeq: number }
  hasMoreInTarget?: boolean
  fallbackExcerpt?: string
  matchedFacts?: Array<{ kind?: string; text: string }>
  /** Where Open at message goes: the hit's best message, or a block's first original message. */
  anchorSeq?: number
  blockId?: number
  loading?: 'earlier' | 'later'
  error?: string
}

/** Catalog facts for a result's header; absent for a Session that no longer exists. */
export type SearchResultSession = { sessionId: string; displayName?: string; agent?: string }

function StartTime({ messages }: { messages: readonly Message[] }) {
  const first = messages[0]
  const timestamp = first?.__meta?.contextBlock
    ? first.__meta.contextBlock.rawStartTimestamp
    : first?.__meta?.timestamp
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp < 0
    || !Number.isFinite(new Date(timestamp).getTime())) return null
  const time = formatTimelineTimeMarker({ timestamp })
  return <time className="shrink-0 whitespace-nowrap" dateTime={new Date(timestamp).toISOString()} title={time.title}>{time.text}</time>
}

function RangeRow({ result, direction, onLoad }: {
  result: SearchResult
  direction?: 'earlier' | 'later'
  onLoad?: () => void
}) {
  useI18n()
  const visible = result.firstSeq
    ? `msg#${result.firstSeq}${result.lastSeq && result.lastSeq !== result.firstSeq ? `–${result.lastSeq}` : ''}`
    : t('historySearch.range.messages')
  // A single message needs no range of its own.
  const selected = result.requestedRange && result.requestedRange.endSeq !== result.requestedRange.startSeq
    ? [t('historySearch.range.selected', { start: result.requestedRange.startSeq, end: result.requestedRange.endSeq }), ...(result.shownRange ? [t('historySearch.range.shown', { start: result.shownRange.startSeq, end: result.shownRange.endSeq })] : [])].join(' · ')
    : ''
  const range = selected ? `${visible} · ${selected}` : visible
  const action = direction === 'earlier' ? t('historySearch.range.loadEarlier')
    : result.hasMoreInTarget ? t('historySearch.range.continue') : t('historySearch.range.loadLater')
  const content = <>
    <span aria-hidden="true" className="flex w-10 shrink-0 self-stretch items-center justify-center border-r border-dashed border-fw-border text-fw-text-muted">
      {direction === 'earlier' ? <ChevronUp size={16} /> : direction === 'later' ? <ChevronDown size={16} /> : null}
    </span>
    {direction && <span className="flex shrink-0 items-center px-3 font-medium">{result.loading === direction ? t('common.loading') : action}</span>}
    <span className="min-w-0 flex-1 px-3 py-2 text-right text-fw-text-muted">{range}</span>
  </>
  const className = 'flex min-h-9 w-full items-stretch border-y border-fw-border bg-fw-neutral-surface text-left text-xs text-fw-text transition-colors dark:border-fw-border'
  return direction ? (
    <button type="button" data-history-page={direction} onClick={onLoad} disabled={!!result.loading}
      aria-label={t('historySearch.range.label', { action, range })} className={`${className} hover:bg-fw-hover disabled:cursor-wait disabled:opacity-60`}>
      {content}
    </button>
  ) : <div data-history-range className={className}>{content}</div>
}

export default function SearchResultCard({ result, session, agentName, isMobile, timelineView, showUsageBadge, showUserMessageMetadata, onLoad, onOpenSession, onOpenMessage }: {
  result: SearchResult
  session?: SearchResultSession
  /** The Agent's display name. */
  agentName?: string
  isMobile: boolean
  timelineView: TimelineView
  showUsageBadge: boolean
  showUserMessageMetadata: boolean
  onLoad: (direction: 'earlier' | 'later') => void
  onOpenSession?: (sessionId: string) => void
  /** Opens the Session at the result's anchor; absent without one. */
  onOpenMessage?: () => void
}) {
  useI18n()
  const sessionId = session?.sessionId || result.sessionId
  // The ID follows as secondary text whenever the title isn't the ID itself.
  const title = sessionDisplayTitle({ id: result.sessionId, displayName: session?.displayName })
  const name = title !== result.sessionId ? title : undefined
  return (
    <section data-history-result={result.key} data-session-id={result.sessionId} className="min-w-0 rounded-lg border border-fw-border bg-fw-surface p-3 sm:p-4">
      <header className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-fw-border pb-2.5 text-xs text-fw-text-muted">
        <span className="flex min-w-0 flex-1 items-center gap-2">
          {result.kind === 'block' ? <Layers className="h-4 w-4 shrink-0" aria-hidden="true" /> : <MessageSquareText className="h-4 w-4 shrink-0" aria-hidden="true" />}
          <a href={makeFoxwarmPopupUrl(window.location.href, { kind: 'chat', sessionId }).toString()}
            target={onOpenSession ? undefined : '_blank'} rel="noopener noreferrer" title={t('system.sessions.open')}
            data-search-result-session
            className="min-w-0 truncate text-sm font-semibold text-fw-text-strong hover:underline"
            onClick={event => {
              if (!onOpenSession || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
              event.preventDefault()
              onOpenSession(sessionId)
            }}>{name || result.sessionId}</a>
          {session?.agent && <span className="shrink-0 rounded bg-fw-surface-sunken px-1.5 text-xs">{agentName || session.agent}</span>}
          {name && <span className="min-w-0 truncate font-mono">{result.sessionId}</span>}
        </span>
        <span className="flex shrink-0 items-center gap-3">
          <StartTime messages={result.messages} />
          {onOpenMessage && <button type="button" data-search-open-at-message onClick={onOpenMessage}
            className="inline-flex items-center gap-1 rounded-md border border-fw-border px-2 py-1 text-xs text-fw-text hover:bg-fw-hover">
            <ArrowUpRight size={14} aria-hidden="true" />{t('historySearch.openAtMessage')}
          </button>}
        </span>
      </header>
      {result.kind === 'unavailable' ? <p className="text-sm">{result.fallbackExcerpt ? t('common.sentences', { first: t('historySearch.unavailable'), second: t('historySearch.cachedExcerpt', { excerpt: result.fallbackExcerpt }) }) : t('historySearch.unavailable')}</p> : (
        <>
          {result.hasEarlier && <div className="mb-3"><RangeRow result={result} direction="earlier" onLoad={() => onLoad('earlier')} /></div>}
          {!result.hasEarlier && !result.hasLater && !!result.firstSeq && <div className="mb-3"><RangeRow result={result} /></div>}
          <ChatTimeline sessionId={result.sessionId} messages={result.messages} isMobile={isMobile} timelineView={timelineView} showUsageBadge={showUsageBadge} showUserMessageMetadata={showUserMessageMetadata} />
          {result.hasLater && <div className="mt-3"><RangeRow result={result} direction="later" onLoad={() => onLoad('later')} /></div>}
          {result.matchedFacts?.map((fact, factIndex) => <p key={factIndex} className="mt-2 text-xs text-fw-text-muted">{fact.kind ? t('historySearch.factKind', { kind: fact.kind, text: fact.text }) : t('historySearch.fact', { text: fact.text })}</p>)}
          {result.error && <p role="alert" className="mt-2 text-sm text-fw-warning">{result.error}</p>}
        </>
      )}
    </section>
  )
}
