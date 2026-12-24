import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ClipboardList, Code2, CornerDownRight, History, Layers, LoaderCircle, MessageSquareText, Search, TextSearch } from 'lucide-react'
import type { Session } from './SessionListCore'
import { agentDisplayNames, type AgentSummary } from '../agentCreation'
import { isSessionRuntimeActive } from '../sessionRuntimeState'
import { taskStatusLabel } from './StatusBadge'
import { formatRelativeTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { shortcutPlatform, workbenchShortcut } from '../workbenchShortcuts'
import {
  formatReference, markTerms, parseSearchReference, readSearchStatus,
  readRecentSearches, recordRecentSearch, searchMessages, useRecentSessions, useReferenceCheck, useSessionSearch,
  type MessageHit, type MessageSearchState, type ReferenceTarget,
} from '../globalSearch'
import { matchPages, pagesLead, type PageEntry } from '../pageCatalog'
import { usePageCatalog } from '../management/pageSearch'
import { SECTION_ICONS } from '../management/icons'

const SESSION_PAGE = 6
// Pages beyond these are a few more letters away; the Management center lists them all.
const PAGE_LIMIT = 4
const SESSION_MORE = 20
// The route's largest page; Show more stops there.
const SESSION_LIMIT_MAX = 100
const MESSAGE_LIMIT = 6
const RECENT_SHOWN = 5
const REFERENCE_EXAMPLE = 'sessionId=main/fix-ci msg#14'

export interface GlobalSearchPaletteProps {
  /**
   * `simple` is Simple mode's presentation: topics (the default Agent's top-level Sessions) by
   * name and conversations (message hits in topics and their background work), without IDs,
   * Agents, references or recents.
   */
  variant?: 'workbench' | 'simple'
  /** Text typed into the sidebar field before the palette opened. */
  initialQuery?: string
  /** The focused Chat's Session: the default for a bare `msg#` or `B#` reference and the scoped search. */
  currentSession?: { id: string; name?: string } | null
  agents?: readonly AgentSummary[]
  onClose: () => void
  /** A Session row, or a topic in Simple mode. */
  onOpenSession: (sessionId: string) => void
  /** A message hit or reference (not in Simple mode); `reference` (such as `B#3`) is what the Search tab shows if the timeline can't. */
  onOpenMessage?: (sessionId: string, seq: number, reference?: string) => void
  /** Simple mode's message hits, with their topic. */
  onOpenHit?: (hit: MessageHit) => void
  onOpenTask?: (taskId: string) => void
  /** The Search tab with this query submitted, scoped to one Session when given. */
  onOpenSearchTab?: (query: string, sessionId?: string) => void
  /** Closes the palette for a page about to open (without returning focus); the page catalog in context opens it. */
  onOpenedPage?: () => void
}

type MessagesState =
  | { status: 'idle' }
  | { status: 'loading' | 'done' | 'error'; query: string; sessionId?: string; hits: MessageHit[]; error: string }

type Row =
  | { kind: 'reference'; key: string; target: ReferenceTarget }
  | { kind: 'session'; key: string; session: Session; recent: boolean }
  | { kind: 'more-sessions'; key: string }
  | { kind: 'recent-search'; key: string; query: string }
  | { kind: 'search-messages'; key: string; sessionId?: string }
  | { kind: 'message'; key: string; hit: MessageHit }
  | { kind: 'search-tab'; key: string }
  | { kind: 'retry'; key: string }
  | { kind: 'page'; key: string; page: PageEntry }

const isMod = (event: KeyboardEvent, apple: boolean) => apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
const sessionName = (session: Session) => session.displayName?.trim() || session.id

export function Marked({ text, query }: { text: string; query: string }) {
  return <>{markTerms(text, query).map((run, index) => run.mark
    ? <mark key={index} className="rounded-sm bg-fw-warning/30 px-px text-inherit">{run.text}</mark>
    : <span key={index}>{run.text}</span>)}</>
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-fw-border bg-fw-surface-sunken px-1 font-sans text-[11px] leading-none text-fw-text-muted">{children}</kbd>
}

/**
 * The quick search palette (D-webui-global-search): Sessions match as you type, message search
 * runs on request, and an exact message reference resolves to a Go to row. Mounted while open.
 */
export default function GlobalSearchPalette({ variant = 'workbench', initialQuery = '', currentSession, agents, onClose, onOpenSession, onOpenMessage, onOpenHit, onOpenTask, onOpenSearchTab, onOpenedPage }: GlobalSearchPaletteProps) {
  const simple = variant === 'simple'
  const { t, rich } = useI18n()
  const apple = shortcutPlatform().apple
  const modKey = apple ? '⌘' : 'Ctrl'
  const altKey = apple ? '⌥' : 'Alt'
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState(initialQuery)
  const trimmed = query.trim()
  const [more, setMore] = useState({ query: '', limit: SESSION_PAGE })
  const sessionLimit = more.query === trimmed ? more.limit : SESSION_PAGE
  // Sessions as you type, or Simple mode's topics by name.
  const sessions = useSessionSearch(trimmed, sessionLimit, SESSION_PAGE, simple ? { topics: true } : {})
  const [messages, setMessages] = useState<MessagesState>({ status: 'idle' })
  const [searchState, setSearchState] = useState<MessageSearchState>('unknown')
  const recent = useRecentSessions(currentSession?.id, RECENT_SHOWN, !simple)
  const [recentSearches] = useState(() => simple ? [] : readRecentSearches())
  // The highlighted row by identity, so rows arriving above it don't move it; null is the first row.
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const messageRequest = useRef<AbortController | null>(null)
  // The text an Enter was pressed for while its first group was still loading; any edit drops it.
  const pendingEnter = useRef<string | null>(null)
  // A recent search to run once the box shows it.
  const pendingSearch = useRef<string | null>(null)
  const agentNames = useMemo(() => agentDisplayNames(agents), [agents])
  const parsed = useMemo(() => simple ? null : parseSearchReference(trimmed), [simple, trimmed])
  // A reference resolves its Session (the current one for a bare `msg#` or `B#`) and checks the
  // message or block, or reads the Task.
  const referenceCurrent = useReferenceCheck(parsed, currentSession?.id)
  // Pages match as you type, on the client; a reference isn't a page name.
  // Asks for the conditional pages' availability only once there is text to match.
  const catalog = usePageCatalog(!!trimmed)
  const noteStatus = catalog?.noteStatus
  const pageMatches = useMemo(() => catalog && !parsed ? matchPages(catalog.pages, trimmed).slice(0, PAGE_LIMIT) : [], [catalog, parsed, trimmed])
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
    const length = inputRef.current?.value.length || 0
    inputRef.current?.setSelectionRange(length, length)
    const controller = new AbortController()
    // The same status answer tells Simple mode's catalog which settings exist here.
    void readSearchStatus(controller.signal).then(({ state, status }) => { setSearchState(state); if (status) noteStatus?.(status) }, () => {})
    return () => { controller.abort(); messageRequest.current?.abort() }
  }, [])

  // The input handles its own keys. Should focus end up elsewhere (a press the dialog didn't
  // stop), Esc and Ctrl/Cmd+K still close the palette and Tab returns to the input: App's
  // shortcuts stay off under a modal dialog.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.target === inputRef.current || event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape' || workbenchShortcut(event, shortcutPlatform()) === 'open-search') {
        event.preventDefault()
        if (!event.repeat) onCloseRef.current()
      } else if (event.key === 'Tab') {
        event.preventDefault()
        inputRef.current?.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // An edit drops message results; a recent search chosen from the list runs for its text.
  useEffect(() => {
    messageRequest.current?.abort()
    setMessages({ status: 'idle' })
    if (pendingSearch.current !== null && pendingSearch.current === trimmed) runMessageSearch(undefined, trimmed)
    pendingSearch.current = null
  }, [trimmed])

  const runMessageSearch = useCallback((sessionId?: string, value = trimmed) => {
    if (!value) return
    const ready = searchState === 'ready' || searchState === 'unknown' || searchState === 'starting' && !!sessionId
    if (!ready) return
    messageRequest.current?.abort()
    const controller = new AbortController()
    messageRequest.current = controller
    if (!simple) recordRecentSearch(value)
    setMessages({ status: 'loading', query: value, sessionId, hits: [], error: '' })
    void searchMessages(value, { sessionId, limit: MESSAGE_LIMIT, topics: simple }, controller.signal).then(
      hits => { if (!controller.signal.aborted) setMessages({ status: 'done', query: value, sessionId, hits, error: '' }) },
      cause => { if (!controller.signal.aborted) setMessages({ status: 'error', query: value, sessionId, hits: [], error: errorText(cause) }) },
    )
  }, [searchState, simple, trimmed])

  const sessionsCurrent = sessions.current
  const page = sessions.page
  const loadingMore = sessionsCurrent && sessions.limit < sessionLimit
  const canShowMore = !simple && !!page?.hasMore && sessionLimit < SESSION_LIMIT_MAX
  const loadMoreSessions = () => {
    if (!page || loadingMore || !canShowMore) return
    setMore({ query: trimmed, limit: Math.min(SESSION_LIMIT_MAX, sessionLimit + SESSION_MORE) })
  }
  const messagesCurrent = messages.status !== 'idle' && messages.query === trimmed
  const messageScopeAllowed = (sessionId?: string) => searchState === 'ready' || searchState === 'unknown' || searchState === 'starting' && !!sessionId
  const messageScope = messages.status === 'idle' ? undefined : messages.sessionId

  // Selectable rows in display order, grouped below.
  const groups = useMemo(() => {
    const result: Array<{ id: string; label: string; aside?: string; rows: Row[]; notice?: ReactNode }> = []
    if (parsed) {
      result.push({ id: 'goto', label: t('globalSearch.group.goTo'), rows: referenceCurrent?.status === 'found' ? [{ kind: 'reference', key: 'reference', target: referenceCurrent.target }] : [] })
    }
    if (!trimmed) {
      if (recent.sessions.length) result.push({ id: 'recent', label: t('globalSearch.group.recent'), rows: recent.sessions.map(session => ({ kind: 'session', key: `recent:${session.id}`, session, recent: true })) })
      if (recentSearches.length) result.push({ id: 'recent-searches', label: t('globalSearch.group.recentSearches'), rows: recentSearches.map(value => ({ kind: 'recent-search', key: `search:${value}`, query: value })) })
      return result
    }
    const sessionRows: Row[] = (page?.sessions || []).map(session => ({ kind: 'session', key: `session:${session.id}`, session, recent: false }))
    if (canShowMore) sessionRows.push({ kind: 'more-sessions', key: 'more-sessions' })
    const sessionGroup = simple
      ? { id: 'sessions', label: t('globalSearch.group.topics'), rows: sessionRows }
      : { id: 'sessions', label: t('globalSearch.group.sessions'), aside: page?.total ? t('globalSearch.matchCount', { count: page.total }) : undefined, rows: sessionRows }
    const messageRows: Row[] = []
    if (messagesCurrent && messages.status === 'done') {
      messageRows.push(...messages.hits.map(hit => ({ kind: 'message' as const, key: `hit:${hit.key}`, hit })))
      if (messages.hits.length && onOpenSearchTab && !simple) messageRows.push({ kind: 'search-tab', key: 'search-tab' })
    } else if (messagesCurrent && messages.status === 'error') messageRows.push({ kind: 'retry', key: 'retry' })
    else if (!messagesCurrent || messages.status !== 'loading') {
      if (messageScopeAllowed()) messageRows.push({ kind: 'search-messages', key: 'search-messages' })
      if (!simple && currentSession && messageScopeAllowed(currentSession.id)) messageRows.push({ kind: 'search-messages', key: 'search-in-session', sessionId: currentSession.id })
    }
    const messageGroup = { id: 'messages', label: simple ? t('globalSearch.group.conversations') : t('globalSearch.group.messages'), rows: messageRows }
    const pageGroup = pageMatches.length
      ? { id: 'pages', label: simple ? t('simple.settings.title') : t('globalSearch.group.pages'), rows: pageMatches.map(match => ({ kind: 'page' as const, key: `page:${match.entry.key}`, page: match.entry })) }
      : null
    // A page's exact name puts the pages first, so Enter opens it, unless a Session of the answer
    // has that exact name; other matching pages follow the groups Enter acts on without them.
    const lead = !!pageGroup && pagesLead(pageMatches, sessionsCurrent ? page?.sessions || [] : [], trimmed)
    // Simple mode searches conversations on Enter: that action comes first, topics below it.
    const ordered = simple ? [messageGroup, sessionGroup] : [sessionGroup, messageGroup]
    if (pageGroup && lead) ordered.unshift(pageGroup)
    else if (pageGroup) ordered.push(pageGroup)
    result.push(...ordered)
    return result
  }, [canShowMore, currentSession, messages, messagesCurrent, onOpenSearchTab, page, pageMatches, parsed, recent, recentSearches, referenceCurrent, searchState, sessionsCurrent, simple, t, trimmed])

  const rows = useMemo(() => groups.flatMap(group => group.rows), [groups])
  const rowsKey = rows.map(row => row.key).join('\n')
  const hitsKey = messagesCurrent && messages.status === 'done' ? messages.hits.map(hit => hit.key).join('\n') : ''
  // New text highlights the first row; arriving message results highlight their first hit,
  // which Sessions arriving later above them don't take away.
  useLayoutEffect(() => { setSelectedKey(null) }, [trimmed])
  useLayoutEffect(() => {
    const first = rows.find(row => row.kind === 'message')
    if (hitsKey && first) setSelectedKey(first.key)
  }, [hitsKey])
  const selectedIndex = selectedKey === null ? -1 : rows.findIndex(row => row.key === selectedKey)
  const active = rows.length ? Math.max(0, selectedIndex) : -1
  const select = (index: number) => setSelectedKey(rows[index]?.key ?? null)
  useLayoutEffect(() => {
    if (active < 0) return
    listRef.current?.querySelector(`[data-row-index="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active, rowsKey])

  const activate = (row: Row | undefined) => {
    if (!row) return
    switch (row.kind) {
      case 'reference': {
        const { target } = row
        if (target.kind === 'task') onOpenTask?.(target.task.id)
        else onOpenMessage?.(target.session.id, target.seq, target.kind === 'block' ? target.reference : undefined)
        return
      }
      case 'session': onOpenSession(row.session.id); return
      case 'more-sessions': loadMoreSessions(); return
      case 'recent-search': edit(row.query); pendingSearch.current = row.query.trim(); return
      case 'search-messages': runMessageSearch(row.sessionId); return
      case 'retry': runMessageSearch(messageScope); return
      case 'search-tab': onOpenSearchTab?.(trimmed, messageScope); return
      case 'page': onOpenedPage?.(); catalog?.open(row.page); return
      case 'message':
        if (simple) onOpenHit?.(row.hit)
        else if (row.hit.anchorSeq) onOpenMessage?.(row.hit.sessionId, row.hit.anchorSeq, row.hit.kind === 'block' && row.hit.blockId ? `B#${row.hit.blockId}` : undefined)
        else onOpenSearchTab?.(trimmed, messageScope)
    }
  }

  // Whether the group Enter acts on first has settled for the current text: the recent Sessions
  // for an empty box, a reference's check, otherwise the Sessions.
  const firstGroupSettled = () => {
    if (!trimmed) return recent.status === 'ready'
    // Simple mode's first row is the conversation search, there at once, unless a page's exact
    // name may put Settings first: that waits for the topics, as below.
    if (simple && messageScopeAllowed() && pageMatches[0]?.tier !== 3) return true
    if (parsed) {
      if (!referenceCurrent || referenceCurrent.status === 'checking') return false
      if (referenceCurrent.status === 'found') return true
    }
    return sessionsCurrent
  }
  // An Enter pressed before then acts on the first row once it has, unless the text changed.
  useEffect(() => {
    if (pendingEnter.current === null) return
    if (pendingEnter.current !== trimmed) { pendingEnter.current = null; return }
    if (!firstGroupSettled()) return
    pendingEnter.current = null
    activate(rows[0])
  })

  const edit = (value: string) => {
    pendingEnter.current = null
    setQuery(value)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const shortcut = workbenchShortcut(event.nativeEvent, shortcutPlatform())
    if (shortcut === 'open-search') { event.preventDefault(); if (!event.repeat) onClose(); return }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      pendingEnter.current = null
      if (!rows.length) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      select((active + step + rows.length) % rows.length)
      return
    }
    if (event.key === 'Tab') { event.preventDefault(); return }
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (event.repeat) return
    if (event.altKey) { pendingEnter.current = null; if (trimmed && onOpenSearchTab && !simple) onOpenSearchTab(trimmed, messagesCurrent ? messageScope : undefined); return }
    if (isMod(event, apple)) { pendingEnter.current = null; runMessageSearch(); return }
    // A row picked with the arrows (or the pointer) opens as it is; only the default first row
    // waits for its group to settle.
    if (selectedKey === null && !firstGroupSettled()) { pendingEnter.current = trimmed; return }
    activate(rows[active])
  }

  const messageNotice = (): ReactNode => {
    if (!trimmed) return null
    if (messagesCurrent && messages.status === 'loading') return <div role="status" className="flex items-center gap-2 px-3 py-2 text-sm text-fw-text-muted" data-global-search-searching><LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />{t('globalSearch.searching')}</div>
    if (messagesCurrent && messages.status === 'done' && !messages.hits.length) return <div role="status" className="px-3 py-2 text-sm text-fw-text-muted" data-global-search-no-messages>{t('globalSearch.noMessages')}</div>
    if (messagesCurrent && messages.status === 'error') return <div role="alert" className="px-3 py-2 text-sm text-fw-danger">{t('globalSearch.messagesFailed', { error: messages.error })}</div>
    if (searchState === 'off') return <div className="px-3 py-2 text-sm text-fw-text-muted" data-global-search-state="off">{t('globalSearch.unavailable.off')}</div>
    if (searchState === 'starting') return <div className="px-3 py-2 text-sm text-fw-text-muted" data-global-search-state="starting">{t('globalSearch.unavailable.starting')}</div>
    if (searchState === 'unavailable') return <div className="px-3 py-2 text-sm text-fw-text-muted" data-global-search-state="unavailable">{t('globalSearch.unavailable.down')}</div>
    return null
  }

  const referenceNotice = (): ReactNode => {
    if (!parsed || !referenceCurrent || referenceCurrent.status === 'found') return null
    const text = referenceCurrent.status === 'checking' ? t('globalSearch.referenceChecking', { reference: formatReference(parsed) })
      : referenceCurrent.status === 'missing' ? t(parsed.kind === 'task' ? 'globalSearch.referenceMissingTask' : parsed.kind === 'block' ? 'globalSearch.referenceMissingBlock' : 'globalSearch.referenceMissing')
      : referenceCurrent.status === 'no-session' ? t('globalSearch.referenceNoSession', { session: parsed.kind === 'task' ? '' : parsed.sessionId || '' })
      : t('globalSearch.referenceNeedsSession', { example: REFERENCE_EXAMPLE })
    return <div className="px-3 py-2 text-sm text-fw-text-muted" data-global-search-reference-state={referenceCurrent.status}>{text}</div>
  }

  const renderRow = (row: Row, index: number) => {
    const selected = index === active
    const base = `flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2 text-left text-sm ${selected ? 'bg-fw-accent-surface text-fw-text-strong' : 'text-fw-text hover:bg-fw-hover'}`
    const common = {
      id: `${listId}-row-${index}`, role: 'option', 'aria-selected': selected, 'data-row-index': index, 'data-global-search-row': row.kind,
      className: base, onMouseMove: () => { if (!selected) select(index) },
      onMouseDown: (event: { preventDefault: () => void }) => event.preventDefault(), onClick: () => activate(row),
    } as const
    switch (row.kind) {
      case 'reference': {
        const { target } = row
        if (target.kind === 'task') return <div key={row.key} {...common} data-task-id={target.task.id}>
          <ClipboardList className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 truncate font-medium">{target.task.title}</span>
            <span className="shrink-0 rounded bg-fw-surface-sunken px-1.5 text-xs text-fw-text-muted">{t('globalSearch.task')}</span>
            {target.task.status && <span className="shrink-0 text-xs text-fw-text-muted">{taskStatusLabel(target.task.status)}</span>}
          </span>
          <span className="shrink-0 font-mono text-xs text-fw-text-muted">{target.task.id}</span>
        </div>
        const { session } = target
        return <div key={row.key} {...common} data-session-id={session.id} data-anchor-seq={target.seq}>
          <CornerDownRight className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{t('globalSearch.reference', { reference: target.reference, session: sessionName(session) })}</span>
          {session.displayName && <span className="shrink-0 font-mono text-xs text-fw-text-muted">{session.id}</span>}
        </div>
      }
      case 'session': {
        const { session } = row
        // A topic: its name and last activity, nothing else.
        if (simple) return <div key={row.key} {...common} data-session-id={session.id}>
          <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate"><Marked text={sessionName(session)} query={trimmed} /></span>
          <span className="shrink-0 text-xs text-fw-text-muted">{formatRelativeTime(session.lastMessageTime)}</span>
        </div>
        const match = page?.matches[session.id]
        const parentName = session.parentSessionId ? page?.parentNames[session.parentSessionId] : null
        const agent = session.agent || 'main'
        const name = sessionName(session)
        const agentLabel = agentNames.get(agent) || agent
        // An unnamed Session shows its ID as its name: neither the Agent nor a matched field repeats it.
        const matchValue = match && match.field !== 'name' && match.field !== 'agent' && match.value && match.value !== name ? match.value : null
        const note = session.id === currentSession?.id ? t('globalSearch.currentSession')
          : matchValue ? null
          : parentName ? t('globalSearch.inParent', { parent: parentName }) : null
        return <div key={row.key} {...common} data-session-id={session.id}>
          <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 truncate font-medium"><Marked text={name} query={row.recent ? '' : trimmed} /></span>
            {agentLabel !== name && <span className="shrink-0 rounded bg-fw-surface-sunken px-1.5 text-xs text-fw-text-muted" data-global-search-agent={agent}><Marked text={agentLabel} query={match?.field === 'agent' ? trimmed : ''} /></span>}
            {matchValue && match && (
              <span className="min-w-0 truncate font-mono text-xs text-fw-text-muted" data-global-search-match-field={match.field}><Marked text={matchValue} query={trimmed} /></span>
            )}
            {note && <span className="min-w-0 shrink truncate text-xs text-fw-text-muted">{note}</span>}
            {session.archived && <span className="shrink-0 rounded border border-fw-border px-1 text-[11px] text-fw-text-muted">{t('globalSearch.archived')}</span>}
          </span>
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-fw-text-muted">
            {isSessionRuntimeActive(session) && <LoaderCircle className="h-3.5 w-3.5 animate-spin text-fw-special" aria-hidden="true" />}
            {formatRelativeTime(session.lastMessageTime)}
          </span>
        </div>
      }
      case 'more-sessions': {
        const remaining = Math.max(0, (page?.total || 0) - (page?.sessions.length || 0))
        return <div key={row.key} {...common}>
          <span className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="text-fw-accent">{loadingMore ? t('common.loading') : t('globalSearch.showMoreSessions', { count: Math.min(SESSION_MORE, SESSION_LIMIT_MAX - sessionLimit, remaining) })}</span>
        </div>
      }
      case 'recent-search':
        return <div key={row.key} {...common}>
          <History className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{row.query}</span>
        </div>
      case 'search-messages': {
        const scoped = !!row.sessionId
        return <div key={row.key} {...common} data-search-scope={scoped ? 'session' : 'all'}>
          <TextSearch className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{scoped
            ? t('globalSearch.searchInSession', { query: trimmed, session: currentSession?.name?.trim() || currentSession?.id || '' })
            : simple ? t('globalSearch.simple.searchConversations', { query: trimmed })
            : t('globalSearch.searchMessages', { query: trimmed })}</span>
          {!scoped && !simple && <span className="flex shrink-0 gap-1"><Kbd>{modKey}</Kbd><Kbd>↵</Kbd></span>}
        </div>
      }
      case 'page': {
        const entry = row.page
        const section = entry.kind === 'section' || entry.kind === 'anchor' ? entry.section : undefined
        const Icon = section ? SECTION_ICONS[section] : entry.kind === 'code' ? Code2 : Search
        return <div key={row.key} {...common} data-page-key={entry.key} data-page-section={section}>
          <Icon className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-medium"><Marked text={entry.label} query={trimmed} /></span>
          {entry.hint && <span className={`min-w-0 max-w-[55%] shrink truncate text-xs text-fw-text-muted ${entry.kind === 'code' ? 'font-mono' : ''}`}>{entry.hint}</span>}
        </div>
      }
      case 'retry':
        return <div key={row.key} {...common}>
          <TextSearch className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="text-fw-accent">{t('globalSearch.retry')}</span>
        </div>
      case 'search-tab':
        return <div key={row.key} {...common}>
          <span className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-fw-accent">{t('globalSearch.showAllResults')}</span>
          <span className="flex shrink-0 gap-1"><Kbd>{altKey}</Kbd><Kbd>↵</Kbd></span>
        </div>
      case 'message': {
        const { hit } = row
        if (simple) return <div key={row.key} {...common} data-session-id={hit.sessionId} data-anchor-seq={hit.anchorSeq}>
          {hit.sessionId === hit.topicId
            ? <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
            : <Layers className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate font-medium">{hit.sessionId === hit.topicId
                ? hit.topicName?.trim() || t('simple.header.untitled')
                : hit.displayName?.trim() || t('simple.background.untitled')}</span>
              <span className="shrink-0 text-xs text-fw-text-muted">
                {hit.sessionId !== hit.topicId && `· ${t('globalSearch.simple.inTopic', { topic: hit.topicName?.trim() || t('simple.header.untitled') })} `}
                {hit.anchorTime ? `· ${formatRelativeTime(hit.anchorTime)}` : ''}
              </span>
            </span>
            {hit.snippet?.text && <span className="mt-0.5 line-clamp-2 break-words text-[13px] text-fw-text">
              {hit.snippet.speaker === 'user'
                ? rich('globalSearch.you', { text: <Marked text={hit.snippet.text} query={messages.status === 'idle' ? '' : messages.query} /> })
                : <Marked text={hit.snippet.text} query={messages.status === 'idle' ? '' : messages.query} />}
            </span>}
          </span>
        </div>
        const block = hit.kind === 'block'
        const agent = hit.agent || hit.sessionId.split('/')[0]
        const time = hit.anchorTime ? formatRelativeTime(hit.anchorTime) : ''
        const reference = block && hit.blockId ? `B#${hit.blockId}` : hit.anchorSeq ? `msg#${hit.anchorSeq}` : ''
        const snippet = hit.snippet?.text || (hit.kind === 'unavailable' ? t('globalSearch.unavailableHit') : '')
        return <div key={row.key} {...common} data-session-id={hit.sessionId} data-anchor-seq={hit.anchorSeq}>
          {block ? <Layers className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" /> : <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="min-w-0 truncate font-medium">{hit.displayName?.trim() || hit.sessionId}</span>
              <span className="shrink-0 text-xs text-fw-text-muted">· {agentNames.get(agent) || agent}{time ? ` · ${time}` : ''}</span>
              {block && <span className="shrink-0 rounded bg-fw-surface-sunken px-1 text-[11px] text-fw-text-muted">CTX-BLOCK</span>}
              {hit.archived && <span className="shrink-0 rounded border border-fw-border px-1 text-[11px] text-fw-text-muted">{t('globalSearch.archived')}</span>}
              <span className="ml-auto shrink-0 font-mono text-xs text-fw-text-muted">{reference}</span>
            </span>
            {snippet && <span className="mt-0.5 line-clamp-2 break-words text-[13px] text-fw-text">
              {hit.snippet?.speaker === 'user'
                ? rich('globalSearch.you', { text: <Marked text={snippet} query={messages.status === 'idle' ? '' : messages.query} /> })
                : <Marked text={snippet} query={messages.status === 'idle' ? '' : messages.query} />}
            </span>}
          </span>
        </div>
      }
    }
  }

  let index = 0
  const emptyBox = !trimmed && !groups.some(group => group.rows.length)
  // With message search off or down, nothing offers the Messages shortcut.
  const messagesOff = searchState === 'off' || searchState === 'unavailable'
  const activeRow = rows[active]
  const enterLabel = !simple && (activeRow?.kind === 'message' || activeRow?.kind === 'reference' && activeRow.target.kind !== 'task') ? t('globalSearch.footer.goToMessage') : t('globalSearch.footer.open')
  const placeholder = simple ? t('globalSearch.simple.placeholder') : catalog ? t('globalSearch.placeholderPages') : t('globalSearch.placeholder')

  return createPortal(
    <div data-global-search-overlay className="fixed inset-0 z-50 bg-fw-overlay/30" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      {/* A press anywhere but the input leaves focus in it, so its keys keep working. */}
      <div role="dialog" aria-modal="true" aria-label={t('globalSearch.field')} data-global-search
        onMouseDown={event => { if (event.target !== inputRef.current) event.preventDefault() }}
        className="mx-auto mt-16 flex max-h-[calc(100vh-8rem)] w-[min(640px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface text-fw-text shadow-2xl dark:bg-fw-canvas">
        <div className="flex shrink-0 items-center gap-2.5 border-b border-fw-border px-4 py-3">
          <Search className="h-5 w-5 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <input ref={inputRef} value={query} onChange={event => edit(event.target.value)} onKeyDown={onKeyDown}
            role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-activedescendant={active >= 0 ? `${listId}-row-${active}` : undefined}
            aria-label={placeholder} placeholder={placeholder} spellCheck={false} autoComplete="off" data-bare-field data-global-search-input data-global-search-variant={variant}
            className="min-w-0 flex-1 bg-transparent text-base text-fw-text-strong outline-none placeholder:text-fw-text-muted" />
          <button type="button" onClick={onClose} aria-label={t('globalSearch.close')} title={t('globalSearch.close')} className="shrink-0 rounded"><Kbd>Esc</Kbd></button>
        </div>
        <div ref={listRef} id={listId} role="listbox" aria-label={t('globalSearch.field')} className="min-h-0 flex-1 overflow-y-auto p-1.5" data-global-search-list>
          {emptyBox && <p className="px-3 py-3 text-sm text-fw-text-muted" data-global-search-empty-hint>{simple ? t('globalSearch.simple.emptyHint') : messagesOff ? t('globalSearch.emptyHintNoMessages', { example: REFERENCE_EXAMPLE }) : t('globalSearch.emptyHint', { keys: `${modKey} ↵`, example: REFERENCE_EXAMPLE })}</p>}
          {groups.map(group => {
            const notice = group.id === 'messages' ? messageNotice() : group.id === 'goto' ? referenceNotice() : null
            // A reference typed into the box isn't looking for a Session: no "No matching sessions" then.
            const noSessions = group.id === 'sessions' && sessionsCurrent && !group.rows.length && !parsed
            const sessionsNotice = noSessions && sessions.error
              ? <div role="alert" className="px-3 py-2 text-sm text-fw-danger">{t('globalSearch.sessionsFailed', { error: sessions.error })}</div>
              : null
            const aside = noSessions && !sessions.error ? <span data-global-search-no-sessions>{simple ? t('globalSearch.simple.noTopics') : t('globalSearch.noSessions')}</span> : group.aside
            if (!group.rows.length && !notice && !sessionsNotice && !noSessions) return null
            const headingId = `${listId}-${group.id}`
            return <div key={group.id} role="group" aria-labelledby={headingId} className="py-1" data-global-search-group={group.id}>
              <div className="flex items-baseline justify-between px-3 pb-1 pt-1.5 text-xs font-semibold text-fw-text-muted">
                <span id={headingId}>{group.label}</span>
                {aside && <span className="font-normal">{aside}</span>}
              </div>
              {sessionsNotice}
              {group.rows.map(row => renderRow(row, index++))}
              {notice}
            </div>
          })}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-fw-border px-4 py-2 text-xs text-fw-text-muted" aria-hidden="true">
          <span className="flex items-center gap-1"><Kbd>↑</Kbd><Kbd>↓</Kbd>{t('globalSearch.footer.move')}</span>
          <span className="flex items-center gap-1"><Kbd>↵</Kbd>{enterLabel}</span>
          {!simple && !messagesOff && <span className="flex items-center gap-1" data-global-search-footer-messages><Kbd>{modKey}</Kbd><Kbd>↵</Kbd>{t('globalSearch.footer.searchMessages')}</span>}
          <span className="ml-auto flex items-center gap-1"><Kbd>Esc</Kbd>{t('globalSearch.footer.close')}</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
