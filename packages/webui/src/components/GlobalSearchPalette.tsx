import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CornerDownRight, History, Layers, LoaderCircle, MessageSquareText, Search, TextSearch } from 'lucide-react'
import type { Session } from './SessionListCore'
import { agentDisplayNames, type AgentSummary } from '../agentCreation'
import { isSessionRuntimeActive } from '../sessionRuntimeState'
import { formatRelativeTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { shortcutPlatform, workbenchShortcut } from '../workbenchShortcuts'
import {
  forgetRecentSessions, formatReferenceRange, markTerms, messageExists, parseMessageReference, readMessageSearchState,
  readRecentSearches, readRecentSessions, readSessionsById, recordRecentSearch, searchMessages, searchSessions,
  type MessageHit, type MessageSearchState, type SessionSearchPage,
} from '../globalSearch'

const SESSION_PAGE = 6
const SESSION_MORE = 20
const MESSAGE_LIMIT = 6
const RECENT_SHOWN = 5
const DEBOUNCE_MS = 120
const REFERENCE_EXAMPLE = 'sessionId=main/fix-ci msg#14'

export interface GlobalSearchPaletteProps {
  /** Text typed into the sidebar field before the palette opened. */
  initialQuery?: string
  /** The focused Chat's Session: the default for a bare `msg#` reference and the scoped search. */
  currentSession?: { id: string; name?: string } | null
  agents?: readonly AgentSummary[]
  onClose: () => void
  onOpenSession: (sessionId: string) => void
  onOpenMessage: (sessionId: string, seq: number) => void
  /** The Search tab with this query submitted, scoped to one Session when given. */
  onOpenSearchTab: (query: string, sessionId?: string) => void
}

type SessionsState = { query: string; page: SessionSearchPage | null; error: string; loadingMore: boolean }
type MessagesState =
  | { status: 'idle' }
  | { status: 'loading' | 'done' | 'error'; query: string; sessionId?: string; hits: MessageHit[]; error: string }
type ReferenceState = { key: string; status: 'checking' | 'found' | 'missing' | 'no-session' | 'needs-session'; session: Session | null }

type Row =
  | { kind: 'reference'; key: string; sessionId: string; seq: number }
  | { kind: 'session'; key: string; session: Session; recent: boolean }
  | { kind: 'more-sessions'; key: string }
  | { kind: 'recent-search'; key: string; query: string }
  | { kind: 'search-messages'; key: string; sessionId?: string }
  | { kind: 'message'; key: string; hit: MessageHit }
  | { kind: 'search-tab'; key: string }
  | { kind: 'retry'; key: string }

const isMod = (event: KeyboardEvent, apple: boolean) => apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
const sessionName = (session: Session) => session.displayName?.trim() || session.id

function Marked({ text, query }: { text: string; query: string }) {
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
export default function GlobalSearchPalette({ initialQuery = '', currentSession, agents, onClose, onOpenSession, onOpenMessage, onOpenSearchTab }: GlobalSearchPaletteProps) {
  const { t, rich } = useI18n()
  const apple = shortcutPlatform().apple
  const modKey = apple ? '⌘' : 'Ctrl'
  const altKey = apple ? '⌥' : 'Alt'
  const listId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const [query, setQuery] = useState(initialQuery)
  const trimmed = query.trim()
  const [sessions, setSessions] = useState<SessionsState>({ query: '', page: null, error: '', loadingMore: false })
  const [messages, setMessages] = useState<MessagesState>({ status: 'idle' })
  const [searchState, setSearchState] = useState<MessageSearchState>('unknown')
  const [recent, setRecent] = useState<Session[]>([])
  const [recentSearches] = useState(() => readRecentSearches())
  const [reference, setReference] = useState<ReferenceState | null>(null)
  const [highlight, setHighlight] = useState(0)
  const messageRequest = useRef<AbortController | null>(null)
  const pendingEnter = useRef(false)
  const agentNames = useMemo(() => agentDisplayNames(agents), [agents])
  const parsed = useMemo(() => parseMessageReference(trimmed), [trimmed])

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true })
    const length = inputRef.current?.value.length || 0
    inputRef.current?.setSelectionRange(length, length)
    const controller = new AbortController()
    void readMessageSearchState(controller.signal).then(setSearchState, () => {})
    return () => { controller.abort(); messageRequest.current?.abort() }
  }, [])

  // Recent Sessions for the empty box: browser-local IDs, resolved by ID; gone ones are dropped.
  useEffect(() => {
    const ids = readRecentSessions().filter(id => id !== currentSession?.id).slice(0, RECENT_SHOWN + 3)
    if (!ids.length) return
    const controller = new AbortController()
    void readSessionsById(ids, controller.signal).then(found => {
      forgetRecentSessions(ids.filter((_, index) => !found[index]))
      setRecent(found.filter((session): session is Session => !!session && session.id !== currentSession?.id).slice(0, RECENT_SHOWN))
    }, () => {})
    return () => controller.abort()
  }, [currentSession?.id])

  // Sessions as you type; the latest query wins and an edit drops message results.
  useEffect(() => {
    messageRequest.current?.abort()
    setMessages({ status: 'idle' })
    if (!trimmed) { setSessions({ query: '', page: null, error: '', loadingMore: false }); return }
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void searchSessions(trimmed, SESSION_PAGE, 0, controller.signal).then(
        page => setSessions({ query: trimmed, page, error: '', loadingMore: false }),
        cause => { if (!controller.signal.aborted) setSessions({ query: trimmed, page: null, error: errorText(cause), loadingMore: false }) },
      )
    }, DEBOUNCE_MS)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [trimmed])

  // A reference resolves its Session (the current one for a bare `msg#`) and checks the message.
  const referenceKey = parsed ? `${parsed.sessionId ?? ''} ${formatReferenceRange(parsed)}` : ''
  useEffect(() => {
    if (!parsed) { setReference(null); return }
    const key = referenceKey
    const sessionId = parsed.sessionId ?? currentSession?.id
    if (!sessionId) { setReference({ key, status: 'needs-session', session: null }); return }
    setReference({ key, status: 'checking', session: null })
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void (async () => {
        const [session] = await readSessionsById([sessionId], controller.signal)
        if (!session) { setReference({ key, status: 'no-session', session: null }); return }
        const exists = await messageExists(session.id, parsed, controller.signal)
        setReference({ key, status: exists ? 'found' : 'missing', session })
      })().catch(() => { if (!controller.signal.aborted) setReference({ key, status: 'missing', session: null }) })
    }, DEBOUNCE_MS)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [referenceKey, currentSession?.id])

  const runMessageSearch = useCallback((sessionId?: string, value = trimmed) => {
    if (!value) return
    const ready = searchState === 'ready' || searchState === 'unknown' || searchState === 'starting' && !!sessionId
    if (!ready) return
    messageRequest.current?.abort()
    const controller = new AbortController()
    messageRequest.current = controller
    recordRecentSearch(value)
    setMessages({ status: 'loading', query: value, sessionId, hits: [], error: '' })
    void searchMessages(value, { sessionId, limit: MESSAGE_LIMIT }, controller.signal).then(
      hits => { if (!controller.signal.aborted) setMessages({ status: 'done', query: value, sessionId, hits, error: '' }) },
      cause => { if (!controller.signal.aborted) setMessages({ status: 'error', query: value, sessionId, hits: [], error: errorText(cause) }) },
    )
  }, [searchState, trimmed])

  const loadMoreSessions = useCallback(() => {
    const page = sessions.page
    if (!page || sessions.loadingMore || sessions.query !== trimmed) return
    setSessions(current => ({ ...current, loadingMore: true }))
    const controller = new AbortController()
    void searchSessions(trimmed, SESSION_MORE, page.sessions.length, controller.signal).then(next => setSessions(current => current.query !== trimmed || !current.page ? current : {
      ...current, loadingMore: false,
      page: { ...next, sessions: [...current.page.sessions, ...next.sessions], matches: { ...current.page.matches, ...next.matches }, parentNames: { ...current.page.parentNames, ...next.parentNames } },
    }), () => setSessions(current => ({ ...current, loadingMore: false })))
  }, [sessions, trimmed])

  const sessionsCurrent = !!trimmed && sessions.query === trimmed
  const page = sessionsCurrent ? sessions.page : null
  const messagesCurrent = messages.status !== 'idle' && messages.query === trimmed
  const messageScopeAllowed = (sessionId?: string) => searchState === 'ready' || searchState === 'unknown' || searchState === 'starting' && !!sessionId
  const referenceCurrent = reference && reference.key === referenceKey ? reference : null
  const messageScope = messages.status === 'idle' ? undefined : messages.sessionId

  // Selectable rows in display order, grouped below.
  const groups = useMemo(() => {
    const result: Array<{ id: string; label: string; aside?: string; rows: Row[]; notice?: ReactNode }> = []
    if (parsed) {
      const sessionId = referenceCurrent?.session?.id || parsed.sessionId || currentSession?.id || ''
      result.push({ id: 'goto', label: t('globalSearch.group.goTo'), rows: referenceCurrent?.status === 'found' ? [{ kind: 'reference', key: 'reference', sessionId, seq: parsed.start }] : [] })
    }
    if (!trimmed) {
      if (recent.length) result.push({ id: 'recent', label: t('globalSearch.group.recent'), rows: recent.map(session => ({ kind: 'session', key: `recent:${session.id}`, session, recent: true })) })
      if (recentSearches.length) result.push({ id: 'recent-searches', label: t('globalSearch.group.recentSearches'), rows: recentSearches.map(value => ({ kind: 'recent-search', key: `search:${value}`, query: value })) })
      return result
    }
    const sessionRows: Row[] = (page?.sessions || []).map(session => ({ kind: 'session', key: `session:${session.id}`, session, recent: false }))
    if (page?.hasMore) sessionRows.push({ kind: 'more-sessions', key: 'more-sessions' })
    result.push({ id: 'sessions', label: t('globalSearch.group.sessions'), aside: page?.total ? t('globalSearch.matchCount', { count: page.total }) : undefined, rows: sessionRows })
    const messageRows: Row[] = []
    if (messagesCurrent && messages.status === 'done') {
      messageRows.push(...messages.hits.map(hit => ({ kind: 'message' as const, key: `hit:${hit.key}`, hit })))
      if (messages.hits.length) messageRows.push({ kind: 'search-tab', key: 'search-tab' })
    } else if (messagesCurrent && messages.status === 'error') messageRows.push({ kind: 'retry', key: 'retry' })
    else if (!messagesCurrent || messages.status !== 'loading') {
      if (messageScopeAllowed()) messageRows.push({ kind: 'search-messages', key: 'search-messages' })
      if (currentSession && messageScopeAllowed(currentSession.id)) messageRows.push({ kind: 'search-messages', key: 'search-in-session', sessionId: currentSession.id })
    }
    result.push({ id: 'messages', label: t('globalSearch.group.messages'), rows: messageRows })
    return result
  }, [currentSession, messages, messagesCurrent, page, parsed, recent, recentSearches, referenceCurrent, searchState, t, trimmed])

  const rows = useMemo(() => groups.flatMap(group => group.rows), [groups])
  const rowsKey = rows.map(row => row.key).join('\n')
  const hitsKey = messagesCurrent && messages.status === 'done' ? messages.hits.map(hit => hit.key).join('\n') : ''
  // A new list highlights its first row; arriving message results highlight the first hit.
  useLayoutEffect(() => { setHighlight(0) }, [trimmed, page])
  useLayoutEffect(() => {
    if (!hitsKey) return
    const index = rows.findIndex(row => row.kind === 'message')
    if (index >= 0) setHighlight(index)
  }, [hitsKey])
  const active = rows.length ? Math.min(highlight, rows.length - 1) : -1
  useLayoutEffect(() => {
    if (active < 0) return
    listRef.current?.querySelector(`[data-row-index="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [active, rowsKey])

  const activate = (row: Row | undefined) => {
    if (!row) return
    switch (row.kind) {
      case 'reference': onOpenMessage(row.sessionId, row.seq); return
      case 'session': onOpenSession(row.session.id); return
      case 'more-sessions': loadMoreSessions(); return
      case 'recent-search': setQuery(row.query); window.setTimeout(() => runMessageSearch(undefined, row.query), 0); return
      case 'search-messages': runMessageSearch(row.sessionId); return
      case 'retry': runMessageSearch(messageScope); return
      case 'search-tab': onOpenSearchTab(trimmed, messageScope); return
      case 'message':
        if (row.hit.anchorSeq) onOpenMessage(row.hit.sessionId, row.hit.anchorSeq)
        else onOpenSearchTab(trimmed, messageScope)
    }
  }

  // Enter before the Sessions for the typed text arrive waits for them, so it opens the top match.
  useEffect(() => {
    if (!pendingEnter.current || !trimmed || sessions.query !== trimmed) return
    pendingEnter.current = false
    activate(rows[0])
  })

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const shortcut = workbenchShortcut(event.nativeEvent, shortcutPlatform())
    if (shortcut === 'open-search') { event.preventDefault(); if (!event.repeat) onClose(); return }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!rows.length) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setHighlight((active + step + rows.length) % rows.length)
      return
    }
    if (event.key === 'Tab') { event.preventDefault(); return }
    if (event.key !== 'Enter') return
    event.preventDefault()
    if (event.altKey) { if (trimmed) onOpenSearchTab(trimmed, messagesCurrent ? messageScope : undefined); return }
    if (isMod(event, apple)) { runMessageSearch(); return }
    if (trimmed && sessions.query !== trimmed && !parsed) { pendingEnter.current = true; return }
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
    const range = formatReferenceRange(parsed)
    const text = referenceCurrent.status === 'checking' ? t('globalSearch.referenceChecking', { range })
      : referenceCurrent.status === 'missing' ? t('globalSearch.referenceMissing')
      : referenceCurrent.status === 'no-session' ? t('globalSearch.referenceNoSession', { session: parsed.sessionId || '' })
      : t('globalSearch.referenceNeedsSession', { example: REFERENCE_EXAMPLE })
    return <div className="px-3 py-2 text-sm text-fw-text-muted" data-global-search-reference-state={referenceCurrent.status}>{text}</div>
  }

  const renderRow = (row: Row, index: number) => {
    const selected = index === active
    const base = `flex w-full min-w-0 cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2 text-left text-sm ${selected ? 'bg-fw-accent-surface text-fw-text-strong' : 'text-fw-text hover:bg-fw-hover'}`
    const common = {
      id: `${listId}-row-${index}`, role: 'option', 'aria-selected': selected, 'data-row-index': index, 'data-global-search-row': row.kind,
      className: base, onMouseMove: () => { if (!selected) setHighlight(index) },
      onMouseDown: (event: { preventDefault: () => void }) => event.preventDefault(), onClick: () => activate(row),
    } as const
    switch (row.kind) {
      case 'reference': {
        const session = referenceCurrent?.session
        return <div key={row.key} {...common} data-session-id={row.sessionId}>
          <CornerDownRight className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{t('globalSearch.reference', { range: parsed ? formatReferenceRange(parsed) : '', session: session ? sessionName(session) : row.sessionId })}</span>
          {session && session.displayName && <span className="shrink-0 font-mono text-xs text-fw-text-muted">{session.id}</span>}
        </div>
      }
      case 'session': {
        const { session } = row
        const match = page?.matches[session.id]
        const parentName = session.parentSessionId ? page?.parentNames[session.parentSessionId] : null
        const agent = session.agent || 'main'
        const note = session.id === currentSession?.id ? t('globalSearch.currentSession')
          : match && match.field !== 'name' && match.field !== 'agent' ? null
          : parentName ? t('globalSearch.inParent', { parent: parentName }) : null
        return <div key={row.key} {...common} data-session-id={session.id}>
          <MessageSquareText className="mt-0.5 h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 truncate font-medium"><Marked text={sessionName(session)} query={row.recent ? '' : trimmed} /></span>
            <span className="shrink-0 rounded bg-fw-surface-sunken px-1.5 text-xs text-fw-text-muted"><Marked text={agentNames.get(agent) || agent} query={match?.field === 'agent' ? trimmed : ''} /></span>
            {match && match.field !== 'name' && match.field !== 'agent' && match.value && (
              <span className="min-w-0 truncate font-mono text-xs text-fw-text-muted" data-global-search-match-field={match.field}><Marked text={match.value} query={trimmed} /></span>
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
          <span className="text-fw-accent">{sessions.loadingMore ? t('common.loading') : t('globalSearch.showMoreSessions', { count: Math.min(SESSION_MORE, remaining) })}</span>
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
            : t('globalSearch.searchMessages', { query: trimmed })}</span>
          {!scoped && <span className="flex shrink-0 gap-1"><Kbd>{modKey}</Kbd><Kbd>↵</Kbd></span>}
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
  const activeRow = rows[active]
  const enterLabel = activeRow?.kind === 'message' || activeRow?.kind === 'reference' ? t('globalSearch.footer.goToMessage') : t('globalSearch.footer.open')

  return createPortal(
    <div data-global-search-overlay className="fixed inset-0 z-50 bg-fw-overlay/30" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div role="dialog" aria-modal="true" aria-label={t('globalSearch.field')} data-global-search
        className="mx-auto mt-16 flex max-h-[calc(100vh-8rem)] w-[min(640px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-fw-border bg-fw-surface text-fw-text shadow-2xl dark:bg-fw-canvas">
        <div className="flex shrink-0 items-center gap-2.5 border-b border-fw-border px-4 py-3">
          <Search className="h-5 w-5 shrink-0 text-fw-text-muted" aria-hidden="true" />
          <input ref={inputRef} value={query} onChange={event => setQuery(event.target.value)} onKeyDown={onKeyDown}
            role="combobox" aria-expanded="true" aria-controls={listId} aria-autocomplete="list" aria-activedescendant={active >= 0 ? `${listId}-row-${active}` : undefined}
            aria-label={t('globalSearch.placeholder')} placeholder={t('globalSearch.placeholder')} spellCheck={false} autoComplete="off" data-global-search-input
            className="min-w-0 flex-1 bg-transparent text-base text-fw-text-strong outline-none placeholder:text-fw-text-muted" />
          <button type="button" onClick={onClose} aria-label={t('globalSearch.close')} title={t('globalSearch.close')} className="shrink-0 rounded"><Kbd>Esc</Kbd></button>
        </div>
        <div ref={listRef} id={listId} role="listbox" aria-label={t('globalSearch.field')} className="min-h-0 flex-1 overflow-y-auto p-1.5" data-global-search-list>
          {emptyBox && <p className="px-3 py-3 text-sm text-fw-text-muted" data-global-search-empty-hint>{t('globalSearch.emptyHint', { keys: `${modKey} ↵`, example: REFERENCE_EXAMPLE })}</p>}
          {groups.map(group => {
            const notice = group.id === 'messages' ? messageNotice() : group.id === 'goto' ? referenceNotice() : null
            // A reference typed into the box isn't looking for a Session: no "No matching sessions" then.
            const noSessions = group.id === 'sessions' && sessionsCurrent && !group.rows.length && !parsed
            const sessionsNotice = noSessions && sessions.error
              ? <div role="alert" className="px-3 py-2 text-sm text-fw-danger">{t('globalSearch.sessionsFailed', { error: sessions.error })}</div>
              : null
            const aside = noSessions && !sessions.error ? <span data-global-search-no-sessions>{t('globalSearch.noSessions')}</span> : group.aside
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
          <span className="flex items-center gap-1"><Kbd>{modKey}</Kbd><Kbd>↵</Kbd>{t('globalSearch.footer.searchMessages')}</span>
          <span className="ml-auto flex items-center gap-1"><Kbd>Esc</Kbd>{t('globalSearch.footer.close')}</span>
        </div>
      </div>
    </div>,
    document.body,
  )
}
