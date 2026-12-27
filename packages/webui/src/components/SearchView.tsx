import { isMember } from '../memberAccess'
import MobilePageHeader from './MobilePageHeader'
import type { TimelineView } from '../chatPreferences'
import { WorkbenchHeaderDragArea, WorkbenchPaneControls, WorkbenchTabClose, WorkbenchTabIcon, useWorkbenchTabHeader, WorkbenchTabHeaderProvider, type WorkbenchTabHeaderValue } from './WorkbenchTabHeader'
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { ChevronDown, ClipboardList, CornerDownRight, History, Layers, LoaderCircle, MessageSquareText, Search, TextSearch, X } from 'lucide-react'
import { matchPages, pagesLead } from '../pageCatalog'
import { usePageCatalog } from '../management/pageSearch'
import { SECTION_ICONS } from '../management/icons'
import type { Session } from './SessionListCore'
import ContextMenu from './ContextMenu'
import SessionSelector from './SessionSelector'
import SearchResultCard, { type SearchResult, type SearchResultSession } from './SearchResultCard'
import { Marked } from './GlobalSearchPalette'
import { taskStatusLabel } from './StatusBadge'
import { API_BASE_PATH } from '../config'
import { chunkBoundedIds } from '../boundedSessionReplay'
import { makeFoxwarmPopupUrl } from '../popupWebUi'
import { agentDisplayNames, type AgentSummary } from '../agentCreation'
import { isSessionRuntimeActive } from '../sessionRuntimeState'
import { formatRelativeTime } from '../i18n/format'
import { t } from '../i18n'
import { sessionDisplayTitle } from '../sessionTitle'
import { useI18n } from '../i18n/react'
import {
  formatReference, parseSearchReference, readRecentSearches, readSessionsById, recordRecentSearch, searchErrorMessage, searchMessages,
  useRecentSessions, useReferenceCheck, useSessionSearch, type MessageHit, type ReferenceState, type ReferenceTarget, type SearchReference,
} from '../globalSearch'

const SESSION_PAGE = 8
const SESSION_MORE = 20
const SESSION_LIMIT_MAX = 100
const MESSAGE_LIMIT = 20
const RECENT_SHOWN = 5
const PAGE_LIMIT = 4

export type SearchDraft = { query: string; agentName: string; sessionId: string }

type WindowResponse = Pick<SearchResult, 'messages' | 'firstSeq' | 'lastSeq' | 'hasEarlier' | 'hasLater' | 'hasMoreInTarget' | 'shownRange'>
type CompactState = { status: 'idle' } | { status: 'loading' | 'done' | 'error'; query: string; hits: MessageHit[]; error: string }

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : t('historySearch.error.load')
}

async function readHistory(path: string, signal: AbortSignal): Promise<any> {
  const response = await fetch(`${API_BASE_PATH}${path}`, { signal })
  const body = await response.json()
  if (!response.ok) throw new Error(body.code || body.error ? searchErrorMessage(body, response.status) : t('historySearch.error.load'))
  return body
}

function mergeMessages(previous: SearchResult['messages'], incoming: SearchResult['messages'], direction: 'earlier' | 'later'): SearchResult['messages'] {
  const oldSeqs = new Set(previous.map(message => message.__meta?.seq).filter((seq): seq is number => typeof seq === 'number'))
  const unique = incoming.filter(message => !oldSeqs.has(message.__meta?.seq || -1))
  return direction === 'earlier' ? [...unique, ...previous] : [...previous, ...unique]
}

const sessionName = (session: Session) => sessionDisplayTitle(session)

function Section({ id, label, aside, children }: { id: string; label: string; aside?: ReactNode; children: ReactNode }) {
  return <section data-search-section={id} className="space-y-2">
    <div className="flex items-baseline justify-between px-1 text-sm font-semibold text-fw-text-muted">
      <h3>{label}</h3>
      {aside && <span className="text-xs font-normal">{aside}</span>}
    </div>
    {children}
  </section>
}

/**
 * Search (D-webui-global-search): the Search tab and the mobile Search page. One box: Sessions
 * match as you type, an exact reference resolves to a Go to row, and Enter or Search messages
 * runs the message search. The tab shows full result cards with Open at message and scope chips
 * for an Agent or one Session; the mobile page shows compact hits and the recent lists.
 */
export default function SearchView({ visible = true, mobileHome = false, tabId, isMobile, timelineView, showUsageBadge, showUserMessageMetadata, agents, onBack, onOpenSession, onOpenMessage, onOpenTask, initialDraft, onDraftChange, onSearchStarted, onTitleChange, submitNonce, header }: {
  visible?: boolean
  mobileHome?: boolean
  tabId?: string
  isMobile: boolean
  timelineView: TimelineView
  showUsageBadge: boolean
  showUserMessageMetadata: boolean
  agents?: readonly AgentSummary[]
  onBack?: () => void
  onOpenSession?: (sessionId: string) => void
  /** Opens a Session at a message; `reference` (such as `B#3`) is what Search shows if its timeline can't. */
  onOpenMessage?: (sessionId: string, seq: number, reference?: string) => void
  onOpenTask?: (taskId: string) => void
  initialDraft?: SearchDraft
  onDraftChange?: (draft: SearchDraft) => void
  onSearchStarted?: (draft: SearchDraft) => void
  /** The submitted search as a title: the query, or a reference with its Session's name. */
  onTitleChange?: (title: string) => void
  /** Each new value submits `initialDraft` (a search handed over by global search). */
  submitNonce?: number
  header?: WorkbenchTabHeaderValue | null
}) {
  useI18n()
  const inheritedHeader = useWorkbenchTabHeader()
  const tabHeader = header === undefined ? inheritedHeader : header
  const instanceId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const queryInputRef = useRef<HTMLInputElement>(null)
  const agentChipRef = useRef<HTMLButtonElement>(null)
  const sessionPickerRef = useRef<HTMLDivElement>(null)
  const [searchHint, setSearchHint] = useState<(() => string) | null>(null)
  // Message search off or down: the mobile page offers no message search, only references.
  // Why message search can't run now: switched off on this server, or down for the moment.
  const [messagesUnavailable, setMessagesUnavailable] = useState<'disabled' | 'unavailable' | null>(null)
  const [query, setQuery] = useState(initialDraft?.query || '')
  const [agentName, setAgentName] = useState(initialDraft?.agentName || '')
  const [sessionId, setSessionId] = useState(initialDraft?.sessionId || '')
  const [scopeSession, setScopeSession] = useState<{ requestedId: string; session: Session | null } | null>(null)
  const [agentMenuOpen, setAgentMenuOpen] = useState(false)
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false)
  const [results, setResults] = useState<SearchResult[]>([])
  const [resultSessions, setResultSessions] = useState(new Map<string, SearchResultSession>())
  const [compact, setCompact] = useState<CompactState>({ status: 'idle' })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [searched, setSearched] = useState(false)
  const [recentSearches, setRecentSearches] = useState(() => readRecentSearches())
  const generation = useRef(0)
  const requests = useRef(new Set<AbortController>())
  const trimmed = query.trim()
  // Without a way to open Tasks (a popped-out view), a Task ID is ordinary text.
  const asReference = (text: string) => {
    const parsed = parseSearchReference(text)
    return parsed?.kind === 'task' && !onOpenTask ? null : parsed
  }
  const parsed = useMemo(() => asReference(trimmed), [trimmed, !onOpenTask])
  const reference = useReferenceCheck(parsed, sessionId || null, visible)
  const [more, setMore] = useState({ query: '', limit: SESSION_PAGE })
  const sessionLimit = more.query === trimmed ? more.limit : SESSION_PAGE
  // Sessions as you type, within the Agent scope; not for a reference or within one Session.
  const sessionsShown = !parsed && !sessionId
  const sessions = useSessionSearch(sessionsShown ? trimmed : '', sessionLimit, SESSION_PAGE, agentName ? { agent: agentName } : {}, visible)
  // Read again each time the page shows: Sessions opened meanwhile come first.
  const recent = useRecentSessions(undefined, RECENT_SHOWN, mobileHome && visible)
  const agentNames = useMemo(() => agentDisplayNames(agents), [agents])
  // The mobile page also finds pages (the Management center's sections and settings), as the palette does.
  const catalog = usePageCatalog(mobileHome && visible && !!trimmed)
  const pageMatches = useMemo(() => mobileHome && catalog && !parsed ? matchPages(catalog.pages, trimmed).slice(0, PAGE_LIMIT) : [], [mobileHome, catalog, parsed, trimmed])

  useEffect(() => {
    if (visible) queryInputRef.current?.focus({ preventScroll: true })
  }, [visible])

  // A reused blank tab can receive a prefilled query from outside.
  const externalQuery = initialDraft?.query || ''
  useEffect(() => {
    if (!searched && externalQuery && externalQuery !== query) setQuery(externalQuery)
  }, [externalQuery])

  // The Session chip names its Session, by ID until the name is read.
  useEffect(() => {
    if (!sessionId) { setScopeSession(null); return }
    if (scopeSession?.requestedId === sessionId) return
    const controller = new AbortController()
    void readSessionsById([sessionId], controller.signal).then(([session]) => { if (!controller.signal.aborted) setScopeSession({ requestedId: sessionId, session }) }, () => {})
    return () => controller.abort()
  }, [sessionId])

  // Message search as last read: ready, starting, switched off on this server, or down for now;
  // null until read, or when the status couldn't be read.
  const messageState = useRef<'ready' | 'starting' | 'disabled' | 'unavailable' | null>(null)
  const readMessageSearch = async (signal: AbortSignal) => {
    const status = await readHistory(isMember() ? '/history/status' : '/setup/status', signal)
    const capability = status?.capabilities?.historySearch
    if (typeof capability?.available !== 'boolean') throw new Error('Search status missing')
    if (signal.aborted) return null
    const state = capability.available ? 'ready'
      : capability.state === 'starting' ? 'starting'
      : capability.state === 'off' && !capability.platformProvided ? 'disabled' : 'unavailable'
    messageState.current = state
    setMessagesUnavailable(state === 'disabled' || state === 'unavailable' ? state : null)
    setSearchHint(state === 'ready' ? null
      : state === 'disabled' ? () => () => t('historySearch.hint.unavailable')
      : () => () => t('historySearch.hint.temporarilyUnavailable'))
    return state
  }

  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    setSearchHint(() => () => t('historySearch.hint.checking'))
    void readMessageSearch(controller.signal).catch(() => {
      if (controller.signal.aborted) return
      messageState.current = null
      setSearchHint(() => () => t('historySearch.hint.unknown'))
    })
    return () => controller.abort()
  }, [visible])

  // The Session picker closes on a press outside it or Esc.
  useEffect(() => {
    if (!sessionPickerOpen) return
    const onPointer = (event: PointerEvent) => {
      if (!sessionPickerRef.current?.contains(event.target as Node)) setSessionPickerOpen(false)
    }
    document.addEventListener('pointerdown', onPointer)
    return () => document.removeEventListener('pointerdown', onPointer)
  }, [sessionPickerOpen])

  const invalidate = () => {
    generation.current += 1
    requests.current.forEach(controller => controller.abort())
    requests.current.clear()
    setResults([])
    setResultSessions(new Map())
    setCompact({ status: 'idle' })
    setError('')
    setSearched(false)
    setLoading(false)
  }
  useEffect(() => () => {
    generation.current += 1
    requests.current.forEach(controller => controller.abort())
    requests.current.clear()
  }, [])

  const draft = (change: Partial<SearchDraft>) => {
    const next = { query, agentName, sessionId, ...change }
    onDraftChange?.(next)
    return next
  }
  const edit = (value: string) => {
    setQuery(value)
    draft({ query: value })
    // Mobile hits answer the text they were searched for: editing drops them and stops their search.
    if (mobileHome && (compact.status !== 'idle' || loading)) invalidate()
  }
  // What the shown message results answer: the last text submitted here, not a later edit of the box.
  const submittedQuery = useRef('')
  // A search already submitted runs again in a new scope, so its results, their count and the
  // Sessions always belong to the chips. The old results go at once, and each change drops the
  // search before it, also while that one still waits for the search status.
  const chooseScope = (scope: { agentName: string; sessionId: string }) => {
    if (scope.agentName === agentName && scope.sessionId === sessionId) return
    setAgentName(scope.agentName)
    setSessionId(scope.sessionId)
    draft(scope)
    // A reference that names its Session shows the same messages in every scope.
    const reference = asReference(submittedQuery.current)
    if (!submittedQuery.current || reference && (reference.kind === 'task' || reference.sessionId)) return
    invalidate()
    setLoading(true)
    void run({ query: submittedQuery.current, ...scope })
  }
  // A Session belongs to one Agent: a new Agent scope replaces the Session scope.
  const chooseAgent = (agent: string) => chooseScope({ agentName: agent, sessionId: '' })
  const chooseSession = (id: string | null) => {
    chooseScope({ agentName: id ? '' : agentName, sessionId: id || '' })
    setSessionPickerOpen(false)
  }
  // The picker's callback stays the same across renders, as its effects expect.
  const chooseSessionRef = useRef(chooseSession)
  chooseSessionRef.current = chooseSession
  const onSessionChosen = useCallback((id: string | null) => chooseSessionRef.current(id), [])

  // Catalog names and Agents for the result headers; a Session that is gone keeps its ID.
  const loadResultSessions = async (items: SearchResult[], turn: number): Promise<Map<string, SearchResultSession>> => {
    const all = new Map<string, SearchResultSession>()
    const ids = [...new Set(items.map(item => item.sessionId))]
    if (!ids.length) return all
    const controller = new AbortController()
    requests.current.add(controller)
    try {
      for (const batch of chunkBoundedIds(ids, 100)) {
        if (controller.signal.aborted || turn !== generation.current) return all
        try {
          const found = await readSessionsById(batch, controller.signal)
          if (controller.signal.aborted || turn !== generation.current) return all
          const known = new Map<string, SearchResultSession>()
          batch.forEach((id, index) => {
            const session = found[index]
            if (session) known.set(id, { sessionId: session.id, displayName: session.displayName?.trim() || undefined, agent: session.agent || 'main' })
          })
          setResultSessions(previous => new Map([...previous, ...known]))
          known.forEach((value, key) => all.set(key, value))
        } catch {
          // Optional list metadata must never hide or block the archived messages.
        }
      }
    } finally {
      requests.current.delete(controller)
    }
    return all
  }

  const openTarget = (target: ReferenceTarget) => {
    if (target.kind === 'task') onOpenTask?.(target.task.id)
    else onOpenMessage?.(target.session.id, target.seq, target.kind === 'block' ? target.reference : undefined)
  }

  // A reference submitted on the mobile page before its check finished opens once it has,
  // unless the text changed or the page was left meanwhile.
  const pendingOpen = useRef<string | null>(null)
  useEffect(() => {
    if (pendingOpen.current === null) return
    if (pendingOpen.current !== trimmed || !visible) { pendingOpen.current = null; return }
    if (!reference || reference.status === 'checking') return
    pendingOpen.current = null
    if (reference.status === 'found') openTarget(reference.target)
  }, [reference, trimmed, visible])

  // A reference's title names its Session: by name once known, until then by ID.
  const titleFor = (value: string, target: SearchReference | null, session: string, name?: string) =>
    target && target.kind !== 'task' ? `${formatReference(target)} · ${name || session}` : value

  const submittedNonce = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (submitNonce === undefined || submitNonce === submittedNonce.current || !initialDraft) return
    submittedNonce.current = submitNonce
    setQuery(initialDraft.query)
    setAgentName(initialDraft.agentName)
    setSessionId(initialDraft.sessionId)
    void run(initialDraft)
  }, [submitNonce])

  const run = async (submittedDraft: SearchDraft) => {
    const value = submittedDraft.query.trim()
    const target = asReference(value)
    // A Task opens its details; a reference on the mobile page opens once it resolved.
    if (target?.kind === 'task') { if (reference?.status === 'found' && reference.target.kind === 'task') openTarget(reference.target); else onOpenTask?.(target.taskId); return }
    if (target && mobileHome) {
      if (reference?.status === 'found') openTarget(reference.target)
      else if (!reference || reference.status === 'checking') pendingOpen.current = value
      return
    }
    submittedQuery.current = value
    // Unless message search was ready, read its state again first: it may have come back. If it
    // is off or down, the mobile hint under the box already says so; the tab says it where results
    // go, instead of sending a request that can only fail. An unreadable state lets the server answer.
    if (!target && messageState.current !== 'ready') {
      const turn = generation.current
      const state = await readMessageSearch(new AbortController().signal).catch(() => null)
      if (turn !== generation.current) return
      if (state === 'disabled' || state === 'unavailable') {
        if (!mobileHome) { invalidate(); setError(t(state === 'disabled' ? 'historySearch.error.disabled' : 'historySearch.error.unavailable')) }
        return
      }
    }
    onSearchStarted?.(submittedDraft)
    const titleSession = target?.sessionId || submittedDraft.sessionId.trim()
    const knownName = reference?.status === 'found' && reference.target.kind !== 'task' && reference.target.session.id === titleSession
      ? sessionName(reference.target.session) : undefined
    onTitleChange?.(titleFor(value, target, titleSession, knownName))
    invalidate()
    const turn = generation.current
    const controller = new AbortController()
    requests.current.add(controller)
    setLoading(true)
    const selectedSession = target?.sessionId || submittedDraft.sessionId.trim()
    try {
      if (!value) throw new Error(t('historySearch.error.empty'))
      if (target && !selectedSession) throw new Error(t('historySearch.error.chooseSession'))
      if (!target) {
        recordRecentSearch(value)
        setRecentSearches(readRecentSearches())
      }
      if (mobileHome) {
        setCompact({ status: 'loading', query: value, hits: [], error: '' })
        const hits = await searchMessages(value, { limit: MESSAGE_LIMIT }, controller.signal)
        if (turn === generation.current) setCompact({ status: 'done', query: value, hits, error: '' })
        return
      }
      const params = new URLSearchParams()
      let path: string
      if (target) {
        params.set('sessionId', selectedSession)
        params.set('target', formatReference(target))
        path = `/history/window?${params}`
      } else {
        params.set('query', value)
        params.set('limit', String(MESSAGE_LIMIT))
        if (submittedDraft.agentName.trim()) params.set('agentName', submittedDraft.agentName.trim())
        if (selectedSession) params.set('sessionId', selectedSession)
        path = `/history/search?${params}`
      }
      const payload = await readHistory(path, controller.signal)
      if (turn !== generation.current) return
      let next: SearchResult[]
      if (target) {
        if (!payload.messages?.length) throw new Error(t('historySearch.error.notFound'))
        next = [{ key: `${selectedSession}:${formatReference(target)}`, sessionId: selectedSession, kind: payload.kind === 'block' ? 'block' : 'messages',
          messages: payload.messages, firstSeq: payload.firstSeq, lastSeq: payload.lastSeq,
          hasEarlier: payload.hasEarlier, hasLater: payload.hasLater,
          requestedRange: payload.requestedRange || undefined, shownRange: payload.shownRange || undefined,
          hasMoreInTarget: payload.hasMoreInTarget,
          anchorSeq: target.kind === 'block' ? payload.block?.rawStartSeq : target.start,
          blockId: target.kind === 'block' ? target.block : undefined }]
      } else next = payload.results || []
      setResults(next)
      void loadResultSessions(next, turn).then(names => {
        const name = target && names.get(selectedSession)?.displayName
        if (name && turn === generation.current) onTitleChange?.(titleFor(value, target, selectedSession, name))
      })
      setSearched(true)
    } catch (cause) {
      if (controller.signal.aborted || turn !== generation.current) return
      if (mobileHome) setCompact({ status: 'error', query: value, hits: [], error: errorText(cause) })
      else setError(errorText(cause))
    } finally {
      requests.current.delete(controller)
      if (turn === generation.current) setLoading(false)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void run({ query, agentName, sessionId })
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

  const rowClass = 'flex w-full min-w-0 items-start gap-3 rounded-lg px-3 py-2.5 text-left text-sm text-fw-text hover:bg-fw-hover'
  const agentLabelFor = (agent: string) => agentNames.get(agent) || agent
  const sessionRow = (session: Session, marked: string) => {
    const agent = session.agent || 'main'
    // A link, so a popped-out Search tab (no workbench to switch) opens the Session in a window.
    return <a key={session.id} data-search-row="session" data-session-id={session.id} className={rowClass}
      href={makeFoxwarmPopupUrl(window.location.href, { kind: 'chat', sessionId: session.id }).toString()}
      target={onOpenSession ? undefined : '_blank'} rel="noopener noreferrer"
      onClick={event => {
        if (!onOpenSession || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        onOpenSession(session.id)
      }}>
      <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-fw-text-strong"><Marked text={sessionName(session)} query={marked} /></span>
        <span className="block truncate text-xs text-fw-text-muted">
          {[...(agentLabelFor(agent) === sessionName(session) ? [] : [agentLabelFor(agent)]), ...(sessionName(session) !== session.id && !mobileHome ? [session.id] : []), formatRelativeTime(session.lastMessageTime), ...(session.archived ? [t('globalSearch.archived')] : [])].join(' · ')}
        </span>
      </span>
      {isSessionRuntimeActive(session) && <LoaderCircle className="mt-1 h-3.5 w-3.5 shrink-0 animate-spin text-fw-special" aria-hidden="true" />}
    </a>
  }

  const goTo = (state: ReferenceState | null): ReactNode => {
    if (!parsed || !state) return null
    if (state.status === 'found') {
      const { target } = state
      // Nothing to open with here (a popped-out view): Enter shows the reference below.
      if (target.kind === 'task' ? !onOpenTask : !onOpenMessage) return null
      return <Section id="goto" label={t('globalSearch.group.goTo')}>
        <button type="button" data-search-row="reference" data-session-id={target.kind === 'task' ? undefined : target.session.id} onClick={() => openTarget(target)} className={rowClass}>
          {target.kind === 'task' ? <ClipboardList className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" /> : <CornerDownRight className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />}
          <span className="min-w-0 flex-1 truncate">{target.kind === 'task'
            ? <>{target.task.title} <span className="text-xs text-fw-text-muted">· {t('globalSearch.task')}{target.task.status ? ` · ${taskStatusLabel(target.task.status)}` : ''}</span></>
            : t('globalSearch.reference', { reference: target.reference, session: sessionName(target.session) })}</span>
        </button>
      </Section>
    }
    const text = state.status === 'checking' ? t('globalSearch.referenceChecking', { reference: formatReference(parsed) })
      : state.status === 'missing' ? t(parsed.kind === 'task' ? 'globalSearch.referenceMissingTask' : parsed.kind === 'block' ? 'globalSearch.referenceMissingBlock' : 'globalSearch.referenceMissing')
      : state.status === 'no-session' ? t('globalSearch.referenceNoSession', { session: parsed.kind === 'task' ? '' : parsed.sessionId || '' })
      : t('historySearch.error.chooseSession')
    return <Section id="goto" label={t('globalSearch.group.goTo')}><p className="px-3 text-sm text-fw-text-muted" data-search-reference-state={state.status}>{text}</p></Section>
  }

  const sessionsSection = (): ReactNode => {
    // Nothing until the first answer, so the heading doesn't stand empty.
    if (!sessionsShown || !trimmed || (!sessions.page && !sessions.error)) return null
    const page = sessions.page
    const canShowMore = !!page?.hasMore && sessionLimit < SESSION_LIMIT_MAX
    const remaining = Math.max(0, (page?.total || 0) - (page?.sessions.length || 0))
    return <Section id="sessions" label={t('globalSearch.group.sessions')} aside={page?.total ? t('globalSearch.matchCount', { count: page.total }) : undefined}>
      {sessions.error && !page && <p role="alert" className="px-3 text-sm text-fw-danger">{t('globalSearch.sessionsFailed', { error: sessions.error })}</p>}
      {sessions.current && !sessions.error && !page?.sessions.length && <p className="px-3 text-sm text-fw-text-muted" data-search-no-sessions>{t('globalSearch.noSessions')}</p>}
      {!!page?.sessions.length && <div className={mobileHome ? '' : 'rounded-lg border border-fw-border bg-fw-surface p-1'}>
        {page.sessions.map(session => sessionRow(session, trimmed))}
        {canShowMore && <button type="button" data-search-more-sessions onClick={() => setMore({ query: trimmed, limit: Math.min(SESSION_LIMIT_MAX, sessionLimit + SESSION_MORE) })}
          className="w-full rounded-lg px-3 py-2 text-left text-sm text-fw-accent hover:bg-fw-hover">
          {sessions.limit < sessionLimit ? t('common.loading') : t('globalSearch.showMoreSessions', { count: Math.min(SESSION_MORE, SESSION_LIMIT_MAX - sessionLimit, remaining) })}
        </button>}
      </div>}
    </Section>
  }

  // Pages: first when the query names one exactly (and no Session has that name), else after the
  // Sessions, above the message search and its hits.
  const pagesFirst = pageMatches.length > 0 && pagesLead(pageMatches, sessions.current ? sessions.page?.sessions || [] : [], trimmed)
  const pagesSection = (): ReactNode => {
    if (!pageMatches.length || !catalog) return null
    return <Section id="pages" label={t('globalSearch.group.pages')}>
      <div>{pageMatches.map(({ entry }) => {
        const section = entry.kind === 'section' || entry.kind === 'anchor' ? entry.section : undefined
        const Icon = section ? SECTION_ICONS[section] : Search
        return <button key={entry.key} type="button" data-search-row="page" data-page-key={entry.key} data-page-section={section} onClick={() => catalog.open(entry)} className={rowClass}>
          <Icon className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-fw-text-strong"><Marked text={entry.label} query={trimmed} /></span>
            {entry.hint && <span className="block truncate text-xs text-fw-text-muted">{entry.hint}</span>}
          </span>
        </button>
      })}</div>
    </Section>
  }

  // The mobile page: recent lists for an empty box, then the action and compact hits.
  const mobileContent = (): ReactNode => {
    if (!trimmed) return <>
      {!!recent.sessions.length && <Section id="recent" label={t('globalSearch.group.recent')}>{recent.sessions.map(session => sessionRow(session, ''))}</Section>}
      {!!recentSearches.length && <Section id="recent-searches" label={t('globalSearch.group.recentSearches')}>
        {recentSearches.map(value => <button key={value} type="button" data-search-row="recent-search" onClick={() => { setQuery(value); draft({ query: value }); void run({ query: value, agentName: '', sessionId: '' }) }} className={rowClass}>
          <History className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" /><span className="min-w-0 flex-1 truncate">{value}</span>
        </button>)}
      </Section>}
    </>
    if (parsed) return null
    const hits = compact.status !== 'idle' && compact.query === trimmed ? compact : null
    if (!hits && messagesUnavailable) return null
    return <Section id="messages" label={t('globalSearch.group.messages')} aside={hits?.status === 'done' && hits.hits.length ? t('historySearch.resultCount', { count: hits.hits.length }) : undefined}>
      {!hits && <>
        <button type="submit" form={`search-form-${instanceId}`} data-search-row="search-messages" className="flex w-full items-center gap-3 rounded-xl border border-fw-border bg-fw-surface px-4 py-3 text-left text-sm text-fw-text-strong">
          <TextSearch className="h-5 w-5 shrink-0 text-fw-text-muted" aria-hidden="true" /><span className="min-w-0 flex-1 truncate">{t('globalSearch.searchMessages', { query: trimmed })}</span>
        </button>
        <p className="px-1 text-xs text-fw-text-muted">{t('historySearch.keyboardHint')}</p>
      </>}
      {hits?.status === 'loading' && <p role="status" className="flex items-center gap-2 px-3 text-sm text-fw-text-muted"><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />{t('globalSearch.searching')}</p>}
      {hits?.status === 'error' && <p role="alert" className="px-3 text-sm text-fw-danger">{t('globalSearch.messagesFailed', { error: hits.error })}</p>}
      {hits?.status === 'done' && !hits.hits.length && <p className="px-3 text-sm text-fw-text-muted" data-search-no-messages>{t('globalSearch.noMessages')}</p>}
      {hits?.status === 'done' && hits.hits.map(hit => <button key={hit.key} type="button" data-search-row="message" data-session-id={hit.sessionId} data-anchor-seq={hit.anchorSeq}
        disabled={!hit.anchorSeq} onClick={() => hit.anchorSeq && onOpenMessage?.(hit.sessionId, hit.anchorSeq, hit.kind === 'block' && hit.blockId ? `B#${hit.blockId}` : undefined)}
        className="flex w-full min-w-0 flex-col gap-1 border-b border-fw-border px-1 py-3 text-left">
        <span className="flex w-full min-w-0 items-baseline gap-2">
          {hit.kind === 'block' && <Layers className="h-3.5 w-3.5 shrink-0 self-center text-fw-text-muted" aria-hidden="true" />}
          <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-fw-text-strong">{sessionDisplayTitle({ id: hit.sessionId, displayName: hit.displayName })}</span>
          {hit.anchorTime && <span className="shrink-0 text-xs text-fw-text-muted">{formatRelativeTime(hit.anchorTime)}</span>}
        </span>
        <span className="line-clamp-2 break-words text-sm text-fw-text">
          {hit.snippet?.text
            ? hit.snippet.speaker === 'user' ? t('globalSearch.you', { text: hit.snippet.text }) : hit.snippet.text
            : hit.kind === 'unavailable' ? t('globalSearch.unavailableHit') : ''}
        </span>
      </button>)}
    </Section>
  }

  const agentLabel = agentName ? agentNames.get(agentName) || agentName : t('historySearch.scope.all')
  const sessionLabel = sessionId ? (scopeSession?.requestedId === sessionId && scopeSession.session ? sessionName(scopeSession.session) : sessionId) : t('historySearch.scope.all')
  const chipClass = 'inline-flex max-w-[16rem] items-center gap-1.5 rounded-full border border-fw-border bg-fw-surface px-3 py-1 text-sm hover:bg-fw-hover'
  const box = <div className={mobileHome ? 'relative' : 'flex items-center gap-2 rounded-xl border border-fw-border bg-fw-surface py-1.5 pl-3 pr-1.5 focus-within:border-fw-accent-border'}>
    {!mobileHome && <Search className="h-5 w-5 shrink-0 text-fw-text-muted" aria-hidden="true" />}
    <input ref={queryInputRef} data-history-query-input data-bare-field={mobileHome ? undefined : true} value={query} onChange={event => edit(event.target.value)}
      type="search" enterKeyHint="search" spellCheck={false} autoComplete="off"
      aria-label={mobileHome && catalog ? t('globalSearch.placeholderPages') : t('globalSearch.placeholder')} placeholder={mobileHome && catalog ? t('globalSearch.placeholderPages') : t('globalSearch.placeholder')}
      className={mobileHome ? 'mobile-header-search w-full pr-11 [&::-webkit-search-cancel-button]:hidden' : 'min-w-0 flex-1 bg-transparent py-1 text-base text-fw-text-strong outline-none placeholder:text-fw-text-muted [&::-webkit-search-cancel-button]:hidden'} />
    {mobileHome
      ? query && <button type="button" aria-label={t('historySearch.clear')} data-tooltip onClick={() => { edit(''); queryInputRef.current?.focus() }} className="absolute right-0 top-0 inline-flex h-11 w-11 items-center justify-center text-fw-text-muted"><X size={18} /></button>
      : <button type="submit" disabled={loading} data-search-submit className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-fw-accent px-3 py-1.5 text-sm text-fw-accent-text disabled:opacity-50"><Search size={16} aria-hidden="true" /> {t('historySearch.submit')}</button>}
  </div>

  const view = (
    <div className="foxwarm-content-gutter h-full min-h-0 overflow-y-auto bg-fw-canvas py-5 text-fw-text" data-history-search-view data-history-tab-id={tabId}>
      <div className="foxwarm-content-column space-y-5">
        {!mobileHome && <WorkbenchHeaderDragArea className="flex items-center gap-3">
          {tabHeader ? <>
            <WorkbenchTabClose className="rounded p-1 text-fw-text-muted hover:bg-fw-hover" iconClassName="h-5 w-5" />
            <WorkbenchTabIcon className="inline-flex items-center text-fw-text-muted"><Search className="h-5 w-5" /></WorkbenchTabIcon>
          </> : onBack && <button type="button" onClick={onBack} className="rounded px-2 py-1 hover:bg-fw-hover">{t('common.back')}</button>}
          <h2 className="text-lg font-semibold text-fw-text-strong">{t('historySearch.title')}</h2>
          <WorkbenchPaneControls />
        </WorkbenchHeaderDragArea>}
        {!mobileHome && <form id={`search-form-${instanceId}`} onSubmit={submit} className="space-y-3">
          {box}
          <div className="flex flex-wrap items-center gap-2">
            <button ref={agentChipRef} type="button" data-search-scope="agent" data-scope-value={agentName || undefined} aria-haspopup="menu" aria-expanded={agentMenuOpen} onClick={() => setAgentMenuOpen(true)} className={chipClass}>
              <span className="text-fw-text-muted">{t('historySearch.scope.agent')}</span><span className="min-w-0 truncate font-medium text-fw-text-strong">{agentLabel}</span><ChevronDown size={14} aria-hidden="true" />
            </button>
            <div ref={sessionPickerRef} className="relative">
              <button type="button" data-search-scope="session" data-scope-value={sessionId || undefined} aria-expanded={sessionPickerOpen} onClick={() => setSessionPickerOpen(open => !open)} className={chipClass}>
                <span className="text-fw-text-muted">{t('historySearch.scope.session')}</span><span className="min-w-0 truncate font-medium text-fw-text-strong">{sessionLabel}</span><ChevronDown size={14} aria-hidden="true" />
              </button>
              {sessionPickerOpen && <div data-search-session-picker onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setSessionPickerOpen(false) } }}
                className="absolute left-0 top-full z-30 mt-1 w-[min(24rem,calc(100vw-2rem))] space-y-2 rounded-xl border border-fw-border bg-fw-surface p-2 shadow-xl">
                <SessionSelector value={sessionId || null} onChange={onSessionChosen} placeholder={t('historySearch.chooseSession')} />
                {sessionId && <button type="button" data-search-scope-session-clear onClick={() => onSessionChosen(null)} className="w-full rounded-lg px-2 py-1.5 text-left text-sm hover:bg-fw-hover">{t('historySearch.allSessions')}</button>}
              </div>}
            </div>
            {searchHint && <p data-history-search-hint role="status" className="ml-auto text-xs text-fw-text-muted">{searchHint()}</p>}
          </div>
          <ContextMenu open={agentMenuOpen} anchor={agentChipRef.current} preferredPlacement="bottom-start" onClose={() => setAgentMenuOpen(false)} entries={[
            { key: 'all', label: t('historySearch.allAgents'), checked: !agentName, selection: 'radio', onSelect: () => chooseAgent('') },
            { key: 'separator', type: 'separator' },
            ...(agents || []).map(agent => ({ key: `agent:${agent.id}`, label: agentNames.get(agent.id) || agent.id, checked: agentName === agent.id, selection: 'radio' as const, onSelect: () => chooseAgent(agent.id) })),
          ]} />
        </form>}
        {mobileHome && searchHint && <p data-history-search-hint role="status" className="px-1 text-xs text-fw-text-muted">{searchHint()}</p>}
        {goTo(reference)}
        {pagesFirst && pagesSection()}
        {sessionsSection()}
        {!pagesFirst && pagesSection()}
        {mobileHome ? mobileContent() : <>
          {(loading || error || searched) && <Section id="messages" label={t('globalSearch.group.messages')} aside={searched && results.length ? t('historySearch.resultCount', { count: results.length }) : undefined}>
            {loading && <p role="status" className="flex items-center gap-2 px-1 text-sm text-fw-text-muted"><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />{t('globalSearch.searching')}</p>}
            {error && <p role="alert" className="rounded border border-fw-warning p-3 text-fw-warning">{error}</p>}
            {searched && !loading && results.length === 0 && <p className="px-1 text-sm text-fw-text-muted">{t('globalSearch.noMessages')}</p>}
          </Section>}
          <div className="space-y-5" data-history-search-results>
            {results.map((result, index) => {
              const session = resultSessions.get(result.sessionId)
              const anchor = result.anchorSeq
              return <SearchResultCard key={`${result.key}:${index}`} result={result} session={session} agentName={session?.agent ? agentNames.get(session.agent) : undefined}
                isMobile={isMobile} timelineView={timelineView} query={submittedQuery.current} showUsageBadge={showUsageBadge} showUserMessageMetadata={showUserMessageMetadata}
                onLoad={direction => void load(result.key, direction)} onOpenSession={onOpenSession}
                onOpenMessage={anchor && onOpenMessage ? () => onOpenMessage(session?.sessionId || result.sessionId, anchor, result.kind === 'block' && result.blockId ? `B#${result.blockId}` : undefined) : undefined} />
            })}
          </div>
        </>}
      </div>
    </div>
  )

  const mobileView = mobileHome ? <div className="mobile-page-root mobile-history-page relative h-full min-h-0">
    <MobilePageHeader title={t('historySearch.title')}>
      <form id={`search-form-${instanceId}`} onSubmit={submit} role="search">{box}</form>
    </MobilePageHeader>
    {view}
  </div> : view
  return header === undefined ? mobileView : <WorkbenchTabHeaderProvider value={header}>{mobileView}</WorkbenchTabHeaderProvider>
}
