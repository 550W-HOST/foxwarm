import MobilePageHeader from './MobilePageHeader'
import type { TimelineView } from '../chatPreferences'
import { WorkbenchHeaderDragArea, WorkbenchPaneControls, WorkbenchTabClose, WorkbenchTabIcon, useWorkbenchTabHeader, WorkbenchTabHeaderProvider, type WorkbenchTabHeaderValue } from './WorkbenchTabHeader'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ArrowUpRight, ChevronDown, ChevronUp, History, Search } from 'lucide-react'
import ChatTimeline from './ChatTimeline'
import type { Message } from './chatShared'
import { formatTimelineTimeMarker } from './timelineTime'
import { API_BASE_PATH } from '../config'
import { chunkBoundedIds } from '../boundedSessionReplay'
import { makeFoxwarmPopupUrl } from '../popupWebUi'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'

type HistoryResult = {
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
  loading?: 'earlier' | 'later'
  error?: string
}

type WindowResponse = Pick<HistoryResult, 'messages' | 'firstSeq' | 'lastSeq' | 'hasEarlier' | 'hasLater' | 'hasMoreInTarget' | 'shownRange'>
type SessionHeaderMetadata = { sessionId: string; displayName?: string }
const LOCATOR = /^msg#([1-9]\d*)(?:-([1-9]\d*))?$/i
const COPY_REFERENCE = /^sessionId=(\S+)\s+(msg#[1-9]\d*(?:-[1-9]\d*)?)$/i

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : t('historySearch.error.load')
}

async function readHistory(path: string, signal: AbortSignal): Promise<any> {
  const response = await fetch(`${API_BASE_PATH}${path}`, { signal })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || t('historySearch.error.load'))
  return body
}

function mergeMessages(previous: Message[], incoming: Message[], direction: 'earlier' | 'later'): Message[] {
  const oldSeqs = new Set(previous.map(message => message.__meta?.seq).filter((seq): seq is number => typeof seq === 'number'))
  const unique = incoming.filter(message => !oldSeqs.has(message.__meta?.seq || -1))
  return direction === 'earlier' ? [...unique, ...previous] : [...previous, ...unique]
}

function HistoryStartTime({ messages }: { messages: readonly Message[] }) {
  const first = messages[0]
  const timestamp = first?.__meta?.contextBlock
    ? first.__meta.contextBlock.rawStartTimestamp
    : first?.__meta?.timestamp
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp < 0
    || !Number.isFinite(new Date(timestamp).getTime())) return null
  const time = formatTimelineTimeMarker({ timestamp })
  return <time className="shrink-0 whitespace-nowrap" dateTime={new Date(timestamp).toISOString()} title={time.title}>{time.text}</time>
}

function HistoryRangeRow({ result, direction, onLoad }: {
  result: HistoryResult
  direction?: 'earlier' | 'later'
  onLoad?: () => void
}) {
  useI18n()
  const visible = result.firstSeq
    ? `msg#${result.firstSeq}${result.lastSeq && result.lastSeq !== result.firstSeq ? `–${result.lastSeq}` : ''}`
    : t('historySearch.range.messages')
  const selected = result.requestedRange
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

export type HistorySearchDraft = { query: string; agentName: string; sessionId: string }

export default function HistorySearchView({ visible = true, mobileHome = false, tabId, isMobile, timelineView, showUsageBadge, showUserMessageMetadata, knownSessions = [], onBack, onOpenSession, initialDraft, onDraftChange, onSearchStarted, submitNonce, header }: {
  visible?: boolean
  mobileHome?: boolean
  tabId?: string
  isMobile: boolean
  timelineView: TimelineView
  showUsageBadge: boolean
  showUserMessageMetadata: boolean
  knownSessions?: string[]
  onBack?: () => void
  onOpenSession?: (sessionId: string) => void
  initialDraft?: HistorySearchDraft
  onDraftChange?: (draft: HistorySearchDraft) => void
  onSearchStarted?: (draft: HistorySearchDraft) => void
  /** Each new value submits `initialDraft` (a search handed over by global search). */
  submitNonce?: number
  header?: WorkbenchTabHeaderValue | null
}) {
  useI18n()
  const inheritedHeader = useWorkbenchTabHeader()
  const tabHeader = header === undefined ? inheritedHeader : header
  const instanceId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const queryInputId = `history-search-query-${instanceId}`
  const sessionDatalistId = `history-known-sessions-${instanceId}`
  const queryInputRef = useRef<HTMLInputElement>(null)
  const [searchHint, setSearchHint] = useState<(() => string) | null>(null)
  const [query, setQuery] = useState(initialDraft?.query || '')
  const [agentName, setAgentName] = useState(initialDraft?.agentName || '')
  const [sessionId, setSessionId] = useState(initialDraft?.sessionId || '')
  const [results, setResults] = useState<HistoryResult[]>([])
  const [sessionMetadata, setSessionMetadata] = useState(new Map<string, SessionHeaderMetadata>())
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [searched, setSearched] = useState(false)
  const generation = useRef(0)
  const requests = useRef(new Set<AbortController>())

  useEffect(() => {
    if (visible) queryInputRef.current?.focus({ preventScroll: true })
  }, [visible])

  // A reused blank tab can receive a prefilled query from outside (the session filter).
  const externalQuery = initialDraft?.query || ''
  useEffect(() => {
    if (!searched && externalQuery && externalQuery !== query) setQuery(externalQuery)
  }, [externalQuery])

  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    setSearchHint(() => () => t('historySearch.hint.checking'))
    void readHistory('/setup/status', controller.signal).then(status => {
      const capability = status?.capabilities?.historySearch
      if (typeof capability?.available !== 'boolean') throw new Error('Search status missing')
      if (!controller.signal.aborted) setSearchHint(capability.available ? null
        : capability.reason ? () => () => t('historySearch.hint.unavailableReason', { reason: capability.reason }) : () => () => t('historySearch.hint.unavailable'))
    }).catch(() => {
      if (!controller.signal.aborted) setSearchHint(() => () => t('historySearch.hint.unknown'))
    })
    return () => controller.abort()
  }, [visible])

  const invalidate = () => {
    generation.current += 1
    requests.current.forEach(controller => controller.abort())
    requests.current.clear()
    setResults([])
    setSessionMetadata(new Map())
    setError('')
    setSearched(false)
    setLoading(false)
  }
  useEffect(() => () => {
    generation.current += 1
    requests.current.forEach(controller => controller.abort())
    requests.current.clear()
  }, [])

  const loadSessionMetadata = async (items: HistoryResult[], turn: number) => {
    const ids = [...new Set(items.map(item => item.sessionId))]
    if (!ids.length) return
    const controller = new AbortController()
    requests.current.add(controller)
    try {
      for (const batch of chunkBoundedIds(ids, 100)) {
        if (controller.signal.aborted || turn !== generation.current) return
        try {
          const response = await fetch(`${API_BASE_PATH}/session-list/by-id`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: batch, includePaths: false }), signal: controller.signal,
          })
          if (!response.ok) continue
          const payload = await response.json() as { results?: Array<{ requestedId: string; session?: { id: string; displayName?: string } | null }> }
          if (controller.signal.aborted || turn !== generation.current) return
          const metadata = new Map<string, SessionHeaderMetadata>()
          for (const item of payload.results || []) {
            const name = item.session?.displayName?.trim()
            if (batch.includes(item.requestedId) && item.session) metadata.set(item.requestedId, {
              sessionId: item.session.id, ...(name ? { displayName: name } : {}),
            })
          }
          setSessionMetadata(previous => new Map([...previous, ...metadata]))
        } catch {
          // Optional list metadata must never hide or block the archived messages.
        }
      }
    } finally {
      requests.current.delete(controller)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void run({ query, agentName, sessionId })
  }

  const submittedNonce = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (submitNonce === undefined || submitNonce === submittedNonce.current || !initialDraft) return
    submittedNonce.current = submitNonce
    setQuery(initialDraft.query)
    setAgentName(initialDraft.agentName)
    setSessionId(initialDraft.sessionId)
    void run(initialDraft)
  }, [submitNonce])

  const run = async (submittedDraft: HistorySearchDraft) => {
    onSearchStarted?.(submittedDraft)
    invalidate()
    const turn = generation.current
    const controller = new AbortController()
    requests.current.add(controller)
    setLoading(true)
    const value = submittedDraft.query.trim()
    const copied = value.match(COPY_REFERENCE)
    const locator = copied?.[2] || (LOCATOR.test(value) ? value : '')
    const selectedSession = copied?.[1] || submittedDraft.sessionId.trim()
    try {
      if (!value) throw new Error(t('historySearch.error.empty'))
      if (locator && !selectedSession) throw new Error(t('historySearch.error.chooseSession'))
      const params = new URLSearchParams()
      let path: string
      if (locator) {
        params.set('sessionId', selectedSession)
        params.set('target', locator)
        path = `/history/window?${params}`
      } else {
        params.set('query', value)
        if (submittedDraft.agentName.trim()) params.set('agentName', submittedDraft.agentName.trim())
        if (selectedSession) params.set('sessionId', selectedSession)
        path = `/history/search?${params}`
      }
      const payload = await readHistory(path, controller.signal)
      if (turn !== generation.current) return
      let nextResults: HistoryResult[]
      if (locator) {
        if (!payload.messages?.length) throw new Error(t('historySearch.error.notFound'))
        nextResults = [{ key: `${selectedSession}:${locator}`, sessionId: selectedSession, kind: 'messages',
          messages: payload.messages, firstSeq: payload.firstSeq, lastSeq: payload.lastSeq,
          hasEarlier: payload.hasEarlier, hasLater: payload.hasLater,
          requestedRange: payload.requestedRange, shownRange: payload.shownRange,
          hasMoreInTarget: payload.hasMoreInTarget }]
      } else nextResults = payload.results || []
      setResults(nextResults)
      void loadSessionMetadata(nextResults, turn)
      setSearched(true)
    } catch (cause) {
      if (!controller.signal.aborted && turn === generation.current) setError(errorText(cause))
    } finally {
      requests.current.delete(controller)
      if (turn === generation.current) setLoading(false)
    }
  }

  const load = async (key: string, direction: 'earlier' | 'later') => {
    const result = results.find(item => item.key === key)
    if (!result || result.loading || result.kind === 'unavailable') return
    const anchor = direction === 'earlier' ? result.firstSeq : result.lastSeq
    if (!anchor) return
    const turn = generation.current
    const controller = new AbortController()
    requests.current.add(controller)
    setResults(previous => previous.map(item => item.key === key ? { ...item, loading: direction, error: undefined } : item))
    const params = new URLSearchParams({ sessionId: result.sessionId, [direction === 'earlier' ? 'beforeSeq' : 'afterSeq']: String(anchor) })
    if (direction === 'later' && result.hasMoreInTarget && result.requestedRange) {
      params.set('targetEndSeq', String(result.requestedRange.endSeq))
    }
    try {
      const page = await readHistory(`/history/window?${params}`, controller.signal) as WindowResponse
      if (turn !== generation.current) return
      setResults(previous => previous.map(item => item.key !== key ? item : {
        ...item,
        messages: mergeMessages(item.messages, page.messages, direction),
        firstSeq: direction === 'earlier' ? page.firstSeq || item.firstSeq : item.firstSeq,
        lastSeq: direction === 'later' ? page.lastSeq || item.lastSeq : item.lastSeq,
        hasEarlier: direction === 'earlier' ? page.hasEarlier : item.hasEarlier,
        hasLater: direction === 'later' ? page.hasLater : item.hasLater,
        hasMoreInTarget: direction === 'later' ? page.hasMoreInTarget || false : item.hasMoreInTarget,
        shownRange: direction === 'later' && page.shownRange ? {
          startSeq: item.shownRange?.startSeq || item.firstSeq || page.shownRange.startSeq,
          endSeq: page.shownRange.endSeq,
        } : item.shownRange,
        loading: undefined,
      }))
    } catch (cause) {
      if (!controller.signal.aborted && turn === generation.current) setResults(previous => previous.map(item => item.key === key ? { ...item, error: errorText(cause), loading: undefined } : item))
    } finally {
      requests.current.delete(controller)
    }
  }

  const view = (
    <div className="foxwarm-content-gutter h-full min-h-0 overflow-y-auto bg-fw-canvas py-5 text-fw-text" data-history-search-view data-history-tab-id={tabId}>
      <div className="foxwarm-content-column space-y-5">
        {!mobileHome && <WorkbenchHeaderDragArea className="flex items-center gap-3">
          {tabHeader ? <>
            <WorkbenchTabClose className="rounded p-1 text-fw-text-muted hover:bg-fw-hover" iconClassName="h-5 w-5" />
            <WorkbenchTabIcon className="inline-flex items-center text-fw-text-muted"><History className="h-5 w-5" /></WorkbenchTabIcon>
          </> : onBack && <button type="button" onClick={onBack} className="rounded px-2 py-1 hover:bg-fw-hover">{t('common.back')}</button>}
          <h2 className="text-lg font-semibold text-fw-text-strong">{t('historySearch.title')}</h2>
          <WorkbenchPaneControls />
        </WorkbenchHeaderDragArea>}
        <form id={`history-form-${instanceId}`} onSubmit={submit} className="space-y-3 rounded-lg border border-fw-border bg-fw-surface p-4">
          <label className="block text-sm font-medium" htmlFor={queryInputId}>{t('historySearch.queryLabel')}</label>
          <div className="flex gap-2">
            <input ref={queryInputRef} id={queryInputId} data-history-query-input value={query} onChange={event => { const value = event.target.value; setQuery(value); onDraftChange?.({ query: value, agentName, sessionId }) }} placeholder={t('historySearch.queryPlaceholder')} className="min-w-0 flex-1 rounded border border-fw-border bg-fw-canvas px-3 py-2 text-fw-text-strong" />
            {!mobileHome && <button type="submit" disabled={loading} className="inline-flex items-center gap-1 rounded bg-fw-accent px-3 py-2 text-fw-accent-text disabled:opacity-50"><Search size={16} /> {t('historySearch.submit')}</button>}
          </div>
          <div className="flex flex-wrap gap-2">
            <label className="min-w-36 flex-1 text-xs">{t('historySearch.agent')}
              <input value={agentName} onChange={event => { const value = event.target.value; setAgentName(value); onDraftChange?.({ query, agentName: value, sessionId }) }} placeholder={t('historySearch.allAgents')} className="mt-1 w-full rounded border border-fw-border bg-fw-canvas px-2 py-1.5 text-sm text-fw-text-strong" />
            </label>
            <label className="min-w-40 flex-[2] text-xs">{t('historySearch.session')}
              <input list={sessionDatalistId} data-history-session-input value={sessionId} onChange={event => { const value = event.target.value; setSessionId(value); onDraftChange?.({ query, agentName, sessionId: value }) }} placeholder={t('historySearch.allSessions')} className="mt-1 w-full rounded border border-fw-border bg-fw-canvas px-2 py-1.5 text-sm text-fw-text-strong" />
              <datalist id={sessionDatalistId} data-history-session-list>{knownSessions.map(id => <option key={id} value={id} />)}</datalist>
            </label>
          </div>
          {searchHint && <p data-history-search-hint role="status" className="text-xs text-fw-text-muted">{searchHint()}</p>}
        </form>
        {loading && <p role="status">{t('historySearch.searching')}</p>}
        {error && <p role="alert" className="rounded border border-fw-warning p-3 text-fw-warning">{error}</p>}
        {searched && !loading && results.length === 0 && <p>{t('historySearch.noResults')}</p>}
        <div className="space-y-5" data-history-search-results>
          {results.map((result, index) => (
            <section key={`${result.key}:${index}`} data-history-result={result.key} className="min-w-0 rounded-lg border border-fw-border bg-fw-surface p-3 sm:p-4">
              <header className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b border-fw-border pb-2 text-xs text-fw-text-muted">
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate font-medium text-fw-text-strong" title={result.sessionId + (sessionMetadata.get(result.sessionId)?.displayName ? ` (${sessionMetadata.get(result.sessionId)?.displayName})` : '')}>
                    {result.sessionId}{sessionMetadata.get(result.sessionId)?.displayName && ` (${sessionMetadata.get(result.sessionId)?.displayName})`}
                  </span>
                  <a href={makeFoxwarmPopupUrl(window.location.href, { kind: 'chat', sessionId: sessionMetadata.get(result.sessionId)?.sessionId || result.sessionId }).toString()}
                    target={onOpenSession ? undefined : '_blank'} rel="noopener noreferrer" title={t('system.sessions.open')} aria-label={t('system.sessions.open')}
                    className="shrink-0 rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
                    onClick={event => {
                      if (!onOpenSession || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
                      event.preventDefault()
                      onOpenSession(sessionMetadata.get(result.sessionId)?.sessionId || result.sessionId)
                    }}><ArrowUpRight size={14} /></a>
                </span>
                <HistoryStartTime messages={result.messages} />
              </header>
              {result.kind === 'unavailable' ? <p className="text-sm">{result.fallbackExcerpt ? t('common.sentences', { first: t('historySearch.unavailable'), second: t('historySearch.cachedExcerpt', { excerpt: result.fallbackExcerpt }) }) : t('historySearch.unavailable')}</p> : (
                <>
                  {result.hasEarlier && <div className="mb-3"><HistoryRangeRow result={result} direction="earlier" onLoad={() => void load(result.key, 'earlier')} /></div>}
                  {!result.hasEarlier && !result.hasLater && !!result.firstSeq && <div className="mb-3"><HistoryRangeRow result={result} /></div>}
                  <ChatTimeline sessionId={result.sessionId} messages={result.messages} isMobile={isMobile} timelineView={timelineView} showUsageBadge={showUsageBadge} showUserMessageMetadata={showUserMessageMetadata} />
                  {result.hasLater && <div className="mt-3"><HistoryRangeRow result={result} direction="later" onLoad={() => void load(result.key, 'later')} /></div>}
                  {result.matchedFacts?.map((fact, factIndex) => <p key={factIndex} className="mt-2 text-xs text-fw-text-muted">{fact.kind ? t('historySearch.factKind', { kind: fact.kind, text: fact.text }) : t('historySearch.fact', { text: fact.text })}</p>)}
                  {result.error && <p role="alert" className="mt-2 text-sm text-fw-warning">{result.error}</p>}
                </>
              )}
            </section>
          ))}
        </div>
      </div>
    </div>
  )

  const mobileView = mobileHome ? <div className="mobile-page-root mobile-history-page relative h-full min-h-0">
    <MobilePageHeader title={t('historySearch.mobileTitle')} actions={<button type="submit" form={`history-form-${instanceId}`} disabled={loading} aria-label={t('historySearch.title')} className="mobile-header-circle"><Search size={20}/></button>} />
    {view}
  </div> : view
  return header === undefined ? mobileView : <WorkbenchTabHeaderProvider value={header}>{mobileView}</WorkbenchTabHeaderProvider>
}
