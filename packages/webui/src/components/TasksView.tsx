import { isMember, personalKey } from '../memberAccess'
import ContextMenu, {type ContextMenuEntry} from './ContextMenu'
import { createPortal } from 'react-dom'
import TaskCloseDialog, { type TaskCloseAction } from './TaskCloseDialog'
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ClipboardList, Copy, X, Plus, RefreshCw, List, Columns3, SlidersHorizontal, Search } from 'lucide-react'
import { makeApiUrl } from '../config'
import { ManagementSectionActions } from '../management/ManagementRuntime'
import SessionSelector from './SessionSelector'
import EmptyState from './EmptyState'
import Select from './Select'
import SegmentedControl from './SegmentedControl'
import { StatusBadge, TaskStatusBadge, taskStatusLabel } from './StatusBadge'
import { formatDateTime, t } from '../i18n'
import { useI18n } from '../i18n/react'
import './TasksView.css'
import { copyTextToClipboard } from '../clipboard'
import { listenForFocusIntoFrame } from './menuPositioning'
import { mergeWaitingTasks, taskNeedsAnswer, useTaskSessions } from '../taskSessions'
import { TaskDelivery, TaskQuestions, splitTaskResult, type TaskActions } from './TaskWork'

const STATUSES = ['open', 'active', 'completed', 'cancelled'] as const
type TaskStatus = typeof STATUSES[number]
const UNFINISHED: ReadonlySet<TaskStatus> = new Set(['open', 'active'])
const LIST_LIMIT = 50
const TASK_SCOPES = ['work', 'all', 'history'] as const
const TASK_SCOPE_LABELS = { work: 'tasks.scope.work', all: 'tasks.scope.all', history: 'tasks.scope.history' } as const
const TASK_SCOPE_STATUSES: Record<'work' | 'all' | 'history', readonly TaskStatus[]> = {
  work: ['open', 'active'],
  all: STATUSES,
  history: ['completed', 'cancelled'],
} as const
const AGENT_RELATIONS = ['ownerOrCreator', 'owner', 'creator'] as const
const AGENT_RELATION_LABELS = {
  ownerOrCreator: 'tasks.relation.ownerOrCreator',
  owner: 'tasks.relation.owner',
  creator: 'tasks.relation.creator',
} as const

type TaskSummary = {
  id: string
  title: string
  status: typeof STATUSES[number]
  parentTaskId: string | null
  ownerSessionId: string | null
  ownerAgent?: string | null
  createdByKind?: 'session' | 'user'
  createdBySessionId: string | null
  createdByAgent?: string | null
  updatedAt: number
}
type TaskAuthor = { authorKind: 'session' | 'user'; sessionId: string | null }
type TaskList = { tasks: TaskSummary[]; total: number; omitted: number }
type TaskDetails = {
  task: TaskSummary & { description: string | null; result: string | null }
  children: { id: string; title: string; status: typeof STATUSES[number]; ownerSessionId: string | null }[]
  childrenOmitted: number
  notes: (TaskAuthor & { text: string; createdAt: number })[]
  notesOmitted: number
}
type TaskWriteResult = { task: TaskSummary; warning?: string }
type TaskScope = typeof TASK_SCOPES[number]

const LAST_TASK_OWNER_KEY = personalKey('foxwarm_tasks_last_owner_v1')
const readLastTaskOwner = (): string | null => {
  try {
    const value = localStorage.getItem(LAST_TASK_OWNER_KEY)
    return value?.trim() || null
  } catch {
    return null
  }
}
const writeLastTaskOwner = (value: string | null) => {
  try {
    if (value) localStorage.setItem(LAST_TASK_OWNER_KEY, value)
    else localStorage.removeItem(LAST_TASK_OWNER_KEY)
  } catch {}
}

async function readTasks<T>(url: URL, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || t('tasks.error.load'))
  return data as T
}

async function writeTask<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(makeApiUrl(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || t('tasks.error.update'))
  return data as T
}

const formatTime = (value: number) => formatDateTime(value)
const buttonClass = 'task-button'
const SessionNames = createContext<Record<string, string>>({})
const relativeTime = (value: number) => {
  const minutes = Math.max(0, Math.floor((Date.now() - value) / 60000))
  if (minutes < 1) return t('tasks.justNow')
  if (minutes < 60) return t('format.relative.minutes', { count: minutes })
  if (minutes < 1440) return t('format.relative.hours', { count: Math.floor(minutes / 60) })
  if (minutes < 10080) return t('format.relative.days', { count: Math.floor(minutes / 1440) })
  return formatDateTime(value, { month: 'short', day: 'numeric' })
}
const compactSessionLabel = (sessionId: string, agent?: string | null) => {
  const parts = sessionId.split('/').filter(Boolean)
  const leaf = parts[parts.length - 1] || sessionId
  const prefix = agent || parts.slice(0, -1).join('/')
  return prefix && prefix !== leaf ? `${prefix}/${leaf}` : leaf
}

function SessionReference({ sessionId, agent, compact = true, onOpenSession }: { sessionId: string; agent?: string | null; compact?: boolean; onOpenSession?: (sessionId: string) => void }) {
  useI18n()
  const names = useContext(SessionNames)
  const label = compact ? names[sessionId] || compactSessionLabel(sessionId, agent) : sessionId
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle')
  const copyResetTimeoutRef = useRef<number | null>(null)

  useEffect(() => {
    setCopyState('idle')
    return () => {
      if (copyResetTimeoutRef.current !== null) window.clearTimeout(copyResetTimeoutRef.current)
    }
  }, [sessionId])

  const copySessionId = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault()
    event.stopPropagation()
    setCopyState('idle')
    try {
      await copyTextToClipboard(sessionId)
      setCopyState('copied')
      if (copyResetTimeoutRef.current !== null) window.clearTimeout(copyResetTimeoutRef.current)
      copyResetTimeoutRef.current = window.setTimeout(() => {
        setCopyState('idle')
        copyResetTimeoutRef.current = null
      }, 1500)
    } catch (error) {
      console.error('Failed to copy Session ID:', error)
      setCopyState('error')
      if (copyResetTimeoutRef.current !== null) window.clearTimeout(copyResetTimeoutRef.current)
      copyResetTimeoutRef.current = window.setTimeout(() => {
        setCopyState('idle')
        copyResetTimeoutRef.current = null
      }, 3000)
    }
  }

  const copyLabel = copyState === 'copied'
    ? t('tasks.session.copied', { session: sessionId })
    : copyState === 'error'
      ? t('tasks.session.copyFailedFor', { session: sessionId })
      : t('tasks.session.copy', { session: sessionId })

  return <span data-session-reference={sessionId} className="inline-flex min-w-0 max-w-full items-center gap-1 align-middle" title={sessionId}>
    {onOpenSession ? <button type="button" data-session-open={sessionId} className="min-w-0 truncate text-left text-fw-accent hover:underline" onClick={event => { event.stopPropagation(); onOpenSession(sessionId) }} aria-label={t('tasks.session.open', { session: sessionId })}>{label}</button> : <span className="min-w-0 truncate">{label}</span>}
    <button type="button" data-session-copy={sessionId} data-session-copy-state={copyState} className="task-session-copy shrink-0 rounded p-0.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-fw-focus-ring" data-tooltip aria-label={copyLabel} onClick={copySessionId}>
      {copyState === 'copied' ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
    </button>
    {copyState === 'error' && <span data-session-copy-error role="alert" className="shrink-0 text-xs text-fw-danger">{t('tasks.session.copyFailed')}</span>}
  </span>
}

/** A request to show one Task; the nonce repeats a request for the same Task. */
export interface TaskFocusRequest { taskId: string; nonce: number }

const NeedsAnswerBadge = () => <StatusBadge data-task-needs-answer tone="warning">{t('sessionPanel.requests')}</StatusBadge>

export default function TasksView({ phone, active, onOpenSession: navigateToSession, focus, actions }: {
  phone: boolean
  active: boolean
  onOpenSession?: (sessionId: string) => void
  focus?: TaskFocusRequest | null
  actions?: TaskActions
}) {
  useI18n()
  const rootRef = useRef<HTMLElement>(null)
  const filterRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLElement>(null)
  const [search, setSearch] = useState('')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [view, setView] = useState<'table' | 'board'>('table')
  const [scope, setScope] = useState<TaskScope>('work')
  const [answerOnly, setAnswerOnly] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [{ tasks, omitted: omittedByStatus }, setList] = useState<{ tasks: TaskSummary[]; omitted: Record<string, number> }>({ tasks: [], omitted: {} })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [details, setDetails] = useState<TaskDetails | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [detailsError, setDetailsError] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false)
  const [mobileViewAnchor, setMobileViewAnchor] = useState<HTMLElement | null>(null)
  const mobileSearchRef = useRef<HTMLInputElement>(null)
  const mobileViewRef = useRef<HTMLButtonElement>(null)

  const [createTitle, setCreateTitle] = useState('')
  const [createDescription, setCreateDescription] = useState('')
  const [createOwner, setCreateOwner] = useState<string | null>(() => readLastTaskOwner())
  const [createNotify, setCreateNotify] = useState(true)
  const [createSaving, setCreateSaving] = useState(false)
  const [createError, setCreateError] = useState('')
  const [taskWarning, setTaskWarning] = useState('')
  const [closing, setClosing] = useState<{ task: TaskDetails['task']; action: TaskCloseAction } | null>(null)
  const [comment, setComment] = useState('')
  const [commentNotify, setCommentNotify] = useState(true)
  const [commentSaving, setCommentSaving] = useState(false)
  const [commentError, setCommentError] = useState('')
  const [ownerDraft, setOwnerDraft] = useState<string | null>(null)
  const [ownerNotify, setOwnerNotify] = useState(true)
  const [ownerSaving, setOwnerSaving] = useState(false)
  const [ownerError, setOwnerError] = useState('')
  const [agentFilter, setAgentFilter] = useState('')
  const [agentRelation, setAgentRelation] = useState<typeof AGENT_RELATIONS[number]>('ownerOrCreator')
  const [isNarrow, setIsNarrow] = useState(() => typeof window !== 'undefined' && window.innerWidth < 1024)
  // A narrow detail sheet must not remain portaled over the destination Chat.
  const onOpenSession = navigateToSession ? (sessionId: string) => { if (isNarrow) setSelectedId(null); navigateToSession(sessionId) } : undefined
  const commentRequest = useRef(0)

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    // Below this width the details open over the list instead of beside it.
    const observer = new ResizeObserver(([entry]) => { if (entry.contentRect.width) setIsNarrow(entry.contentRect.width < 760) })
    observer.observe(root)
    return () => observer.disconnect()
  }, [])

  // The details' Task may be outside the loaded windows.
  const shownTask = details?.task
  const known = useMemo(() => shownTask ? [...tasks, shownTask] : tasks, [tasks, shownTask])
  const taskSessions = useTaskSessions(known.flatMap(task => [task.ownerSessionId, task.createdBySessionId]).filter((id): id is string => !!id),
    known.flatMap(task => task.ownerSessionId && (task.status === 'open' || task.status === 'active') ? [task.ownerSessionId] : []))
  const sessionNames = useMemo(() => Object.fromEntries(Object.entries(taskSessions).flatMap(([id, session]) => session.name ? [[id, session.name]] : [])), [taskSessions])

  useEffect(() => {
    if (!filtersOpen) return
    const closeOutside = (event: PointerEvent) => {
      if (!filterRef.current?.contains(event.target as Node)) setFiltersOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    const stopFrameFocus = listenForFocusIntoFrame(() => setFiltersOpen(false))
    return () => { stopFrameFocus(); document.removeEventListener('pointerdown', closeOutside) }
  }, [filtersOpen])

  // A linked Task opens in All, so its row is in the list whatever its status.
  useEffect(() => {
    if (!focus) return
    setScope('all')
    setSelectedId(focus.taskId)
  }, [focus])

  useEffect(() => {
    if (!active || !selectedId || !isNarrow) return
    const pane = detailRef.current
    pane?.querySelector<HTMLButtonElement>('[data-task-details-close]')?.focus({ preventScroll: true })
    const trapFocus = (event: KeyboardEvent) => {
      // A modal dialog over the panel keeps focus itself.
      if (event.key !== 'Tab' || !pane || document.querySelector('dialog[open]')) return
      const items = [...pane.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter(item => item.getClientRects().length > 0)
      const first = items[0], last = items[items.length - 1]
      if (event.shiftKey && (document.activeElement === first || !pane.contains(document.activeElement))) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    document.addEventListener('keydown', trapFocus)
    return () => document.removeEventListener('keydown', trapFocus)
  }, [active, selectedId, isNarrow])

  const scopedStatuses = TASK_SCOPE_STATUSES[scope]
  const scopedTasks = useMemo(() => tasks.filter(task => scopedStatuses.includes(task.status)), [scopedStatuses, tasks])
  const scopedOmitted = useMemo(() => scopedStatuses.reduce((total, status) => total + (omittedByStatus[status] || 0), 0), [omittedByStatus, scopedStatuses])
  const agentOptions = useMemo(() => [...new Set(scopedTasks.flatMap(task => [task.ownerAgent, task.createdByAgent]
    .filter((agent): agent is string => !!agent)))].sort((a, b) => a.localeCompare(b)), [scopedTasks])
  const waitingIds = useMemo(() => new Set(scopedTasks.filter(task => taskNeedsAnswer(task, taskSessions)).map(task => task.id)), [scopedTasks, taskSessions])
  // The filter ends with the last Task it finds, whose button would be gone.
  const answering = answerOnly && waitingIds.size > 0
  useEffect(() => { if (answerOnly && !loading && !waitingIds.size) setAnswerOnly(false) }, [answerOnly, loading, waitingIds])
  const visibleTasks = useMemo(() => scopedTasks.filter(task => {
    if (answering && !waitingIds.has(task.id)) return false
    const agentMatches = !agentFilter || (agentRelation === 'owner' ? task.ownerAgent === agentFilter
      : agentRelation === 'creator' ? task.createdByAgent === agentFilter
      : task.ownerAgent === agentFilter || task.createdByAgent === agentFilter)
    const query = search.trim().toLocaleLowerCase()
    return agentMatches && (!query || [task.title, task.ownerSessionId, task.createdBySessionId, sessionNames[task.ownerSessionId || '']].some(text => text?.toLocaleLowerCase().includes(query)))
  }).sort((a, b) => Number(waitingIds.has(b.id)) - Number(waitingIds.has(a.id))), [agentFilter, agentRelation, answering, scopedTasks, search, sessionNames, waitingIds])

  const filteredOut = scopedTasks.length - visibleTasks.length

  const waitingSessions = actions?.waitingSessions ?? ''
  const waitingRead = useRef(waitingSessions)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    // The API's unfiltered list includes only unfinished tasks. Read each
    // status explicitly so both views also include bounded terminal tasks.
    waitingRead.current = waitingSessions
    const waiting = readTasks<Pick<TaskList, 'tasks'>>(makeApiUrl('/tasks/waiting'), controller.signal)
    void Promise.all(STATUSES.map(status => {
      const url = makeApiUrl('/tasks')
      url.searchParams.set('status', status)
      url.searchParams.set('limit', String(LIST_LIMIT))
      return readTasks<TaskList>(url, controller.signal)
    })).then(async windows => {
      const list = mergeWaitingTasks({ tasks: windows.flatMap(window => window.tasks), omitted: Object.fromEntries(STATUSES.map((status, index) => [status, windows[index].omitted])) }, (await waiting).tasks)
      if (controller.signal.aborted) return
      setList(list)
      window.dispatchEvent(new CustomEvent('foxwarm-task-counts', { detail: { open: windows[0].total, active: windows[1].total } }))
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : t('tasks.error.load'))
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [refresh])

  // A question may come from the owner of a Task that isn't loaded.
  useEffect(() => {
    if (loading || waitingSessions === waitingRead.current) return
    waitingRead.current = waitingSessions
    const controller = new AbortController()
    void readTasks<Pick<TaskList, 'tasks'>>(makeApiUrl('/tasks/waiting'), controller.signal).then(waiting => {
      if (!controller.signal.aborted) setList(current => mergeWaitingTasks(current, waiting.tasks))
    }).catch(() => { /* The next change or refresh reads them. */ })
    return () => controller.abort()
  }, [waitingSessions, loading])

  // The list isn't told of changes made elsewhere; what the details read is shown in its row too.
  const showDetails = (next: TaskDetails) => {
    setDetails(next)
    setList(current => ({ ...current, tasks: current.tasks.map(task => task.id !== next.task.id ? task
      : Object.fromEntries(Object.keys(task).map(key => [key, next.task[key as keyof TaskSummary] ?? null])) as TaskSummary) }))
  }

  useEffect(() => {
    if (!selectedId) return
    const controller = new AbortController()
    setDetails(null)
    setDetailsLoading(true)
    setDetailsError('')
    void readTasks<TaskDetails>(makeApiUrl(`/tasks/${encodeURIComponent(selectedId)}`), controller.signal).then(next => {
      if (!controller.signal.aborted) showDetails(next)
    }).catch(cause => {
      if (!controller.signal.aborted) setDetailsError(cause instanceof Error ? cause.message : t('tasks.error.loadDetails'))
    }).finally(() => {
      if (!controller.signal.aborted) setDetailsLoading(false)
    })
    return () => controller.abort()
  }, [selectedId, refresh])

  // Questions follow the owner the details were read with, so that owner is confirmed whenever they
  // change and before an answer is sent.
  const selectedNow = useRef(selectedId)
  selectedNow.current = selectedId
  const confirmOwner = async (shown: TaskSummary) => {
    const next = await readTasks<TaskDetails>(makeApiUrl(`/tasks/${encodeURIComponent(shown.id)}`), new AbortController().signal)
    if (selectedNow.current === shown.id) showDetails(next)
    return next.task.ownerSessionId === shown.ownerSessionId && UNFINISHED.has(next.task.status)
  }
  const ownerQuestions = shownTask?.ownerSessionId && UNFINISHED.has(shownTask.status) ? taskSessions[shownTask.ownerSessionId]?.questions : undefined
  const asked = shownTask && ownerQuestions !== undefined ? `${shownTask.id}\n${shownTask.ownerSessionId}\n${ownerQuestions?.revision ?? ''}\n${ownerQuestions?.open ?? 0}` : ''
  const confirmedFor = useRef('')
  useEffect(() => {
    if (!asked || !shownTask) return
    const [task, ownerId] = asked.split('\n')
    const changed = confirmedFor.current.startsWith(`${task}\n${ownerId}\n`) && confirmedFor.current !== asked
    confirmedFor.current = asked
    if (changed) void confirmOwner(shownTask).catch(() => { /* Confirmed again before an answer is sent. */ })
  }, [asked])
  const beforeAnswer = async (shown: TaskSummary) => {
    setTaskWarning('')
    if (await confirmOwner(shown)) return
    setTaskWarning(t('tasks.error.ownerChanged'))
    throw new Error(t('tasks.error.ownerChanged'))
  }

  useEffect(() => {
    setOwnerDraft(details?.task.ownerSessionId || null)
    setOwnerError('')
  }, [details?.task.id, details?.task.ownerSessionId])

  useEffect(() => {
    commentRequest.current += 1
    setComment('')
    setCommentError('')
    setCommentSaving(false)
  }, [selectedId])

  const submitCreate = async (event: React.FormEvent) => {
    event.preventDefault()
    setCreateError('')
    if (!createTitle.trim()) {
      setCreateError(t('tasks.error.title'))
      return
    }
    setCreateSaving(true)
    try {
      const result = await writeTask<TaskWriteResult>('/tasks', {
        title: createTitle.trim(),
        ...(createDescription ? { description: createDescription } : {}),
        ...(createOwner ? { ownerSessionId: createOwner } : {}),
        notifySession: createNotify,
      })
      writeLastTaskOwner(result.task.ownerSessionId || null)
      setTaskWarning(result.warning || '')
      setCreateOpen(false)
      setCreateTitle('')
      setCreateDescription('')
      setCreateOwner(result.task.ownerSessionId || null)
      setSelectedId(result.task.id)
      setRefresh(value => value + 1)
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : t('tasks.error.create'))
    } finally {
      setCreateSaving(false)
    }
  }

  const submitComment = async (event: React.FormEvent) => {
    event.preventDefault()
    const taskId = selectedId
    const text = comment.trim()
    if (!taskId || !text) return
    const requestId = ++commentRequest.current
    setCommentSaving(true)
    setCommentError('')
    try {
      const result = await writeTask<TaskWriteResult>(`/tasks/${encodeURIComponent(taskId)}/comments`, { note: text, notifySession: commentNotify })
      if (commentRequest.current !== requestId) return
      setComment('')
      setTaskWarning(result.warning || '')
      setRefresh(value => value + 1)
    } catch (cause) {
      if (commentRequest.current === requestId) setCommentError(cause instanceof Error ? cause.message : t('tasks.error.comment'))
    } finally {
      if (commentRequest.current === requestId) setCommentSaving(false)
    }
  }

  const submitOwner = async () => {
    const taskId = selectedId
    if (!taskId) return
    setOwnerSaving(true)
    setOwnerError('')
    try {
      const result = await writeTask<TaskWriteResult>(`/tasks/${encodeURIComponent(taskId)}/assign`, { ownerSessionId: ownerDraft, notifySession: ownerNotify })
      writeLastTaskOwner(result.task.ownerSessionId || null)
      setTaskWarning(result.warning || '')
      setRefresh(value => value + 1)
    } catch (cause) {
      setOwnerError(cause instanceof Error ? cause.message : t('tasks.error.owner'))
    } finally {
      setOwnerSaving(false)
    }
  }

  const submitClose = async (task: TaskDetails['task'], action: TaskCloseAction, text: string) => {
    const result = await writeTask<TaskWriteResult>(`/tasks/${encodeURIComponent(task.id)}/${action}`, text ? { [action === 'complete' ? 'result' : 'reason']: text } : {})
    setTaskWarning(result.warning || '')
    setRefresh(value => value + 1)
  }

  const openCreate = () => { setCreateError(''); setTaskWarning(''); setCreateOwner(readLastTaskOwner()); setCreateOpen(true) }
  const mobileActions = <>
    <button type="button" className="mobile-header-circle" aria-label={t('tasks.search')} data-filtered={!!search || undefined} aria-expanded={mobileSearchOpen} onClick={() => {setMobileSearchOpen(value => !value); requestAnimationFrame(() => mobileSearchRef.current?.focus({preventScroll:true}))}}><Search size={20} /></button>
    <button ref={mobileViewRef} type="button" className="mobile-header-circle" aria-label={t('tasks.displayOptions')} aria-haspopup="menu" aria-expanded={!!mobileViewAnchor} onClick={() => setMobileViewAnchor(mobileViewRef.current)}><SlidersHorizontal size={20} /></button>
    <button type="button" className="mobile-header-circle" aria-label={t('tasks.new')} onClick={openCreate}><Plus size={20} /></button>
  </>
  const desktopActions = <>
    <button type="button" className="task-button task-icon-button" data-tooltip aria-label={t('tasks.refresh')} disabled={loading || (detailsLoading && !!selectedId)} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} className={loading ? 'animate-spin' : ''} /></button>
    <button type="button" data-task-new aria-label={t('tasks.new')} data-tooltip className="task-button task-primary bg-fw-accent" onClick={openCreate}><Plus size={15} /><span className="management-action-label">{t('tasks.new')}</span></button>
  </>

  const finished = shownTask?.status === 'completed' || shownTask?.status === 'cancelled'
  const owner = shownTask?.ownerSessionId ? taskSessions[shownTask.ownerSessionId] : undefined
  const needsAnswer = !!shownTask && taskNeedsAnswer(shownTask, taskSessions)
  const result = useMemo(() => splitTaskResult(shownTask?.result ?? null), [shownTask?.result])
  const openChildren = finished ? details!.children.filter(child => child.status === 'open' || child.status === 'active') : []
  const otherChildren = details?.children.filter(child => !openChildren.includes(child)) ?? []
  const childList = (children: TaskDetails['children']) => <ul className="space-y-2">{children.map(child => <li key={child.id}><button type="button" onClick={() => setSelectedId(child.id)} className="break-words text-left text-sm text-fw-accent hover:underline">{child.title}</button><span className="ml-2 text-xs text-fw-text-muted">{taskStatusLabel(child.status)}</span></li>)}</ul>

  const detailPanel = selectedId && (
    <aside ref={detailRef} data-task-details data-task-narrow={isNarrow || undefined} data-frame-layer={isNarrow || undefined} {...(isNarrow ? { role: 'dialog', 'aria-modal': 'true' } : {})} aria-label={t('tasks.details.title')} aria-busy={detailsLoading} className="tasks-detail-panel text-fw-text">
      <div className="tasks-detail-head mb-4 flex items-center justify-between gap-2" data-frame-row={isNarrow ? 'column' : undefined} data-frame-drag={isNarrow ? '' : undefined}><h3 className="text-sm font-semibold">{t('tasks.details.title')}</h3><button type="button" className={buttonClass} data-task-details-close aria-label={t('tasks.details.close')} data-tooltip onClick={() => setSelectedId(null)}><X className="h-4 w-4" /></button></div>
      {taskWarning && <p role="alert" data-task-warning="detail" className="mb-4 rounded border border-fw-danger/40 bg-fw-danger/10 p-2 text-xs text-fw-danger lg:hidden">{taskWarning}</p>}
      {detailsLoading ? <p role="status" className="text-sm text-fw-text-muted">{t('tasks.details.loading')}</p>
        : detailsError ? <p role="alert" className="text-sm text-fw-danger">{detailsError}</p>
        : details && <>
          <span className="flex flex-wrap items-center gap-2"><TaskStatusBadge status={details.task.status} />{needsAnswer && <NeedsAnswerBadge />}</span><h4 className="tasks-detail-title">{details.task.title}</h4>
          <p className="mb-4 break-all text-xs text-fw-text-muted">{details.task.id}</p>
          {owner && !finished && <TaskQuestions key={owner.id} session={owner} beforeAnswer={() => beforeAnswer(details.task)} isMobile={phone} sendKeyMode={actions?.sendKeyMode} />}
          {!finished && <div className="mb-4 flex flex-wrap gap-2">
            <button type="button" data-task-complete className="fw-button min-h-11 md:min-h-0" onClick={() => setClosing({ task: details.task, action: 'complete' })}>{t('tasks.complete.open')}</button>
            <button type="button" data-task-cancel className="fw-button min-h-11 md:min-h-0" onClick={() => setClosing({ task: details.task, action: 'cancel' })}>{t('tasks.cancel.open')}</button>
          </div>}
          <dl className="space-y-3 text-sm">
            {[
              ...(finished && result.text ? [[t('tasks.field.result'), result.text]] : []),
              ...(details.task.description ? [[t('tasks.field.description'), details.task.description]] : []),
              ...(details.task.parentTaskId ? [[t('tasks.field.parent'), details.task.parentTaskId]] : []),
              [t(details.task.status === 'completed' ? 'tasks.field.doneBy' : 'tasks.field.owner'), details.task.ownerSessionId ? <SessionReference sessionId={details.task.ownerSessionId} agent={details.task.ownerAgent} compact={details.task.status === 'completed'} onOpenSession={onOpenSession} /> : t('tasks.unassigned')],
              [t('tasks.field.createdBy'), details.task.createdByKind === 'user' ? t('tasks.user') : details.task.createdBySessionId ? <SessionReference sessionId={details.task.createdBySessionId} agent={details.task.createdByAgent} compact={false} onOpenSession={onOpenSession} /> : t('tasks.unknown')],
              [t('tasks.field.updated'), formatTime(details.task.updatedAt)],
              ].map(([label, value]) => <div key={String(label)}><dt className="mb-1 text-xs text-fw-text-muted">{label}</dt><dd className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{value}</dd></div>)}
          </dl>
          {!finished && <section className="tasks-detail-section">
            <h4 className="mb-2 text-sm font-semibold">{t('tasks.field.owner')}</h4>
            <SessionSelector value={ownerDraft} onChange={setOwnerDraft} allowUnassigned={!isMember() || !!details.task.createdBySessionId} disabled={ownerSaving} placeholder={t('tasks.chooseOwner')} />
            <label className="mt-3 flex items-center gap-2 text-xs text-fw-text-muted"><input type="checkbox" checked={ownerNotify} onChange={event => setOwnerNotify(event.target.checked)} disabled={ownerSaving} /> {t('tasks.owner.notify')}</label>
            {ownerError && <p role="alert" className="mt-2 text-xs text-fw-danger">{ownerError}</p>}
            <button type="button" data-task-owner-save className={`${buttonClass} mt-3`} onClick={() => void submitOwner()} disabled={ownerSaving || ownerDraft === details.task.ownerSessionId}>{ownerSaving ? t('tasks.saving') : t('tasks.owner.save')}</button>
          </section>}
          {finished && openChildren.length > 0 && <section data-task-open-children className="mt-5"><h4 className="mb-2 text-sm font-semibold">{t('tasks.children.unfinished')}</h4>{childList(openChildren)}</section>}
          {details.task.status === 'completed' && <TaskDelivery taskId={details.task.id} commits={result.commits} isMobile={phone} {...actions} />}
          {(!finished || otherChildren.length > 0 || details.childrenOmitted > 0) && <h4 className="mb-2 mt-5 text-sm font-semibold">{t('tasks.children.title')}</h4>}
          {otherChildren.length > 0 ? childList(otherChildren) : !finished && <p className="text-xs text-fw-text-muted">{t('tasks.children.none')}</p>}
          {details.childrenOmitted > 0 && <p className="mt-2 text-xs text-fw-text-muted">{t('tasks.children.more', { count: details.childrenOmitted })}</p>}
          <h4 className="mb-2 mt-5 text-sm font-semibold">{t('tasks.notes.title')}</h4>
          {details.notes.length === 0 ? <p className="text-xs text-fw-text-muted">{t('tasks.notes.none')}</p> : <ul className="space-y-3">{details.notes.map((note, index) => <li key={index} className="tasks-note">
            <p className="whitespace-pre-wrap break-words text-sm [overflow-wrap:anywhere]">{note.text}</p>
            <p className="mt-2 break-all text-xs text-fw-text-muted">{note.authorKind === 'user' ? t('tasks.user') : note.sessionId || t('tasks.unknown')} · {formatTime(note.createdAt)}</p>
          </li>)}</ul>}
          {details.notesOmitted > 0 && <p className="mt-2 text-xs text-fw-text-muted">{t('tasks.notes.more', { count: details.notesOmitted })}</p>}
          <form onSubmit={submitComment} className="tasks-detail-section">
            <h4 className="mb-2 text-sm font-semibold">{t('tasks.comment.title')}</h4>
            <textarea value={comment} onChange={event => setComment(event.target.value)} maxLength={2000} rows={4} placeholder={t('tasks.comment.placeholder')} className="w-full rounded border border-fw-border bg-fw-canvas p-2 text-sm text-fw-text outline-none" disabled={commentSaving} />
            <label className="mt-2 flex items-center gap-2 text-xs text-fw-text-muted"><input type="checkbox" checked={commentNotify} onChange={event => setCommentNotify(event.target.checked)} disabled={commentSaving} /> {t('tasks.comment.notify')}</label>
            {commentError && <p role="alert" className="mt-2 text-xs text-fw-danger">{commentError}</p>}
            <button type="submit" className={`${buttonClass} mt-3`} disabled={commentSaving || !comment.trim()}>{commentSaving ? t('tasks.saving') : t('tasks.comment.add')}</button>
          </form>
        </>}
    </aside>
  )

  return <SessionNames.Provider value={sessionNames}><section ref={rootRef} onKeyDown={event => {
    if (event.key !== 'Escape') return
    if (createOpen) { if (!createSaving) setCreateOpen(false) }
    else if (filtersOpen) { setFiltersOpen(false); filterRef.current?.querySelector('button')?.focus() }
    else if (selectedId) {
      const id = selectedId
      setSelectedId(null)
      rootRef.current?.querySelector<HTMLButtonElement>(`[data-task-row="${CSS.escape(id)}"] .tasks-title-button`)?.focus({ preventScroll: true })
      rootRef.current?.querySelector<HTMLElement>(`[data-task-card="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
    }
  }} data-tasks-view data-task-narrow={isNarrow || undefined} aria-busy={loading} className="tasks-workbench flex h-full min-h-0 min-w-0 flex-col bg-fw-canvas text-fw-text">
    {phone ? <>
      <ManagementSectionActions>{mobileActions}</ManagementSectionActions>
      {(mobileSearchOpen || taskWarning) && <div className="shrink-0 space-y-2 px-4 pb-2">
        {mobileSearchOpen && <input ref={mobileSearchRef} aria-label={t('tasks.filter')} value={search} onChange={event => setSearch(event.target.value)} placeholder={t('tasks.search')} className="mobile-header-search w-full" />}
        {taskWarning && <p role="alert" className="text-xs text-fw-danger">{taskWarning}</p>}
      </div>}
    </> : (
    <header className="tasks-header">
      <ManagementSectionActions>{desktopActions}</ManagementSectionActions>
      <div className="tasks-toolbar-region foxwarm-content-gutter">
        <div className="tasks-toolbar foxwarm-content-column">
          <div className="tasks-scope-tabs" data-task-scopes>
            <SegmentedControl label={t('tasks.scopeLabel')} attribute="data-task-scope" value={scope} onChange={setScope}
              options={TASK_SCOPES.map(nextScope => ({ value: nextScope, label: t(TASK_SCOPE_LABELS[nextScope]) }))} />
          </div>
          <div className="tasks-toolbar-actions" data-task-filters>
            <label className="tasks-search"><Search size={14} aria-hidden="true" /><input aria-label={t('tasks.search')} placeholder={t('tasks.search')} value={search} onChange={event => setSearch(event.target.value)} /></label>
            <Select variant="toolbar" aria-label={t('tasks.agent')} data-task-agent-filter value={agentFilter} onChange={setAgentFilter} className="tasks-agent-select" options={[{ value: '', label: t('tasks.allAgents') }, ...agentOptions.map(agent => ({ value: agent, label: agent }))]} />
            <div ref={filterRef} className="tasks-filter-control">
              <button type="button" className="task-button task-icon-button" aria-label={t('tasks.relationFilter')} data-tooltip aria-haspopup="dialog" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(value => !value)}><SlidersHorizontal size={15} /></button>
              {filtersOpen && <div className="tasks-filter-popover"><label htmlFor="task-agent-relation">{t('tasks.relation')}</label><Select id="task-agent-relation" data-task-agent-relation value={agentRelation} onChange={value => setAgentRelation(value as typeof AGENT_RELATIONS[number])} className="w-full rounded border border-fw-border bg-fw-canvas px-2 py-1.5 text-xs text-fw-text-strong outline-none focus:border-fw-accent-border" options={AGENT_RELATIONS.map(relation => ({ value: relation, label: t(AGENT_RELATION_LABELS[relation]) }))} /></div>}
            </div>
            <div role="group" aria-label={t('tasks.view')} className="tasks-view-toggle">
              {(['table', 'board'] as const).map(mode => <button key={mode} type="button" aria-label={mode === 'table' ? t('tasks.view.table') : t('tasks.view.board')} data-tooltip aria-pressed={view === mode} onClick={() => setView(mode)}>{mode === 'table' ? <List size={16} /> : <Columns3 size={16} />}</button>)}
            </div>
          </div>
        </div>
        {taskWarning && <p role="alert" data-task-warning="header" className="tasks-header-warning">{taskWarning}</p>}
      </div>
    </header>
    )}
    <ContextMenu open={active && !!mobileViewAnchor} anchor={mobileViewAnchor} preferredPlacement="bottom-end" onClose={() => {setMobileViewAnchor(null);mobileViewRef.current?.focus({preventScroll:true})}} entries={[
      {key:'head-scope',type:'header',label:t('tasks.title')},
      ...TASK_SCOPES.map(value => ({key:`scope-${value}`,label:t(TASK_SCOPE_LABELS[value]),checked:scope===value,selection:'radio' as const,onSelect:()=>setScope(value)})),
      {key:'head-view',type:'header',label:t('tasks.viewHeader')},
      ...(['table','board'] as const).map(value => ({key:value,label:value==='table'?t('tasks.view.table'):t('tasks.view.board'),checked:view===value,selection:'radio' as const,onSelect:()=>setView(value)})),
      {key:'head-agent',type:'header',label:t('tasks.agent')},
      ...['',...agentOptions].map(value => ({key:`agent-${value}`,label:value?value:t('tasks.allAgents'),checked:agentFilter===value,selection:'radio' as const,onSelect:()=>setAgentFilter(value)})),
      {key:'head-relation',type:'header',label:t('tasks.relation')},
      ...AGENT_RELATIONS.map(value => ({key:`relation-${value}`,label:t(AGENT_RELATION_LABELS[value]),checked:agentRelation===value,selection:'radio' as const,onSelect:()=>setAgentRelation(value)})),
      {key:'sep-refresh',type:'separator'},
      {key:'refresh',label:t('tasks.refresh'),disabled:loading,onSelect:()=>setRefresh(value=>value+1)},
    ] satisfies ContextMenuEntry[]} />
    <div className="tasks-body">
      <div className="tasks-main foxwarm-content-gutter">
        <div className="tasks-content foxwarm-content-column">
        {loading ? <div role="status" className="tasks-empty"><RefreshCw size={22} className="animate-spin" /><p>{t('tasks.loading')}</p></div>
          : error ? <p role="alert" className="tasks-error">{error}</p>
          : <>
            <div className="tasks-list-summary" data-task-summary>
              <strong>{t('tasks.count', { count: visibleTasks.length })}</strong>
              <span className="sr-only">{t('tasks.loadedScope', { scope: t(TASK_SCOPE_LABELS[scope]) })}</span>
              <span className="tasks-status-counts" data-task-status-counts>{waitingIds.size > 0 && <button type="button" data-task-answer-filter aria-pressed={answering} onClick={() => setAnswerOnly(!answering)} className="tasks-answer-filter"><span className="tasks-count-dot" />{t('sessionPanel.requests')} {waitingIds.size}</button>}{scopedStatuses.map(status => <span key={status}><span className="tasks-count-dot" data-status={status} />{taskStatusLabel(status)} {scopedTasks.filter(task => task.status === status).length}</span>)}</span>
            </div>
            {(filteredOut > 0 || scopedOmitted > 0) && <p className="tasks-secondary-summary" data-task-secondary-summary>{filteredOut > 0 && scopedOmitted > 0 ? t('common.sentences', { first: t('tasks.hiddenByFilters', { count: filteredOut }), second: t('tasks.notLoaded', { count: scopedOmitted }) }) : filteredOut > 0 ? t('tasks.hiddenByFilters', { count: filteredOut }) : t('tasks.notLoaded', { count: scopedOmitted })}</p>}
            {view === 'table' ? visibleTasks.length === 0 ? <div data-tasks-empty>{filteredOut > 0 || agentFilter || search ? <EmptyState variant="filtered" title={t('tasks.noMatches')} /> : <EmptyState icon={<ClipboardList />} title={t('tasks.empty')} description={t('tasks.emptyHint')} />}</div> : <div className="tasks-table-shell">
              <table className="tasks-table">
                <thead><tr><th scope="col">{t('tasks.column.task')}</th><th scope="col">{t('tasks.column.status')}</th><th scope="col">{t('tasks.field.owner')}</th><th scope="col">{t('tasks.field.updated')}</th></tr></thead>
                <tbody>{visibleTasks.map(task => <tr key={task.id} data-task-row={task.id} data-selected={selectedId === task.id || undefined}>
                  <td className="tasks-title-cell"><button type="button" onClick={() => setSelectedId(task.id)} className="tasks-title-button" title={task.title}><span>{task.title}</span></button>{waitingIds.has(task.id) && <NeedsAnswerBadge />}</td>
                  <td className="tasks-status-cell"><TaskStatusBadge status={task.status} /></td>
                  <td className="tasks-owner-cell">{task.ownerSessionId ? <><SessionReference sessionId={task.ownerSessionId} agent={task.ownerAgent} onOpenSession={onOpenSession} /><span className="tasks-owner-agent">{task.ownerAgent}</span></> : <span className="text-fw-text-muted">{t('tasks.unassigned')}</span>}</td>
                  <td className="tasks-updated-cell"><time title={formatTime(task.updatedAt)} dateTime={new Date(task.updatedAt).toISOString()}>{relativeTime(task.updatedAt)}</time></td>
                </tr>)}</tbody>
              </table>
            </div> : <div data-task-board data-task-board-scope={scope} className="tasks-board" style={{ gridTemplateColumns: `repeat(${scopedStatuses.length}, minmax(240px, 1fr))` }}>
              {scopedStatuses.map(status => {
                const column = visibleTasks.filter(task => task.status === status)
                return <section key={status} data-task-column={status} aria-label={taskStatusLabel(status)} className="tasks-board-column">
                  <h3><TaskStatusBadge status={status} /><span>{column.length}</span></h3>
                  {column.length === 0 ? <p className="tasks-board-empty">{t('tasks.board.empty')}</p> : <div className="tasks-board-cards">{column.map(task => <div key={task.id} data-task-card={task.id} data-selected={selectedId === task.id || undefined} role="button" tabIndex={0} onClick={() => setSelectedId(task.id)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSelectedId(task.id) } }} className="tasks-board-card">
                    <span className="tasks-card-title" title={task.title}>{task.title}</span>{waitingIds.has(task.id) && <NeedsAnswerBadge />}
                    <span className="tasks-card-owner">{task.ownerSessionId ? <SessionReference sessionId={task.ownerSessionId} agent={task.ownerAgent} onOpenSession={onOpenSession} /> : t('tasks.unassigned')}</span>
                    <time title={formatTime(task.updatedAt)} dateTime={new Date(task.updatedAt).toISOString()}>{relativeTime(task.updatedAt)}</time>
                  </div>)}</div>}
                </section>
              })}
            </div>}
          </>}
        </div>
      </div>
      {active && (isNarrow ? createPortal(detailPanel, document.body) : detailPanel)}
    </div>
    {active && createOpen && createPortal(<div className="fixed inset-0 z-40 flex items-center justify-center bg-fw-overlay/40 p-4" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !createSaving) setCreateOpen(false) }}>
      <form role="dialog" aria-modal="true" aria-labelledby="new-task-title" onSubmit={submitCreate} className="max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto rounded-xl border border-fw-border bg-fw-surface p-5 text-fw-text shadow-xl">
        <div className="mb-4 flex items-center justify-between gap-3"><h3 id="new-task-title" className="text-lg font-semibold">{t('tasks.new')}</h3><button type="button" className={buttonClass} onClick={() => setCreateOpen(false)} disabled={createSaving} aria-label={t('tasks.create.closeLabel')}>{t('tasks.create.close')}</button></div>
        <label className="block text-sm font-medium">{t('tasks.create.title')}<input value={createTitle} onChange={event => setCreateTitle(event.target.value)} maxLength={200} autoFocus className="mt-1 w-full rounded border border-fw-border bg-fw-canvas p-2 text-sm" disabled={createSaving} /></label>
        <label className="mt-3 block text-sm font-medium">{t('tasks.field.description')}<textarea value={createDescription} onChange={event => setCreateDescription(event.target.value)} maxLength={20000} rows={5} className="mt-1 w-full rounded border border-fw-border bg-fw-canvas p-2 text-sm" disabled={createSaving} /></label>
        <label className="mt-3 block text-sm font-medium">{t('tasks.create.owner')}<div className="mt-2"><SessionSelector value={createOwner} onChange={setCreateOwner} allowUnassigned={!isMember()} disabled={createSaving} placeholder={t('tasks.chooseOwner')} /></div></label>
        <label className="mt-3 flex items-center gap-2 text-xs text-fw-text-muted"><input type="checkbox" checked={createNotify} onChange={event => setCreateNotify(event.target.checked)} disabled={createSaving} /> {t('tasks.create.notify')}</label>
        {createError && <p role="alert" className="mt-3 text-sm text-fw-danger">{createError}</p>}
        <div className="mt-5 flex justify-end gap-2"><button type="button" className={buttonClass} onClick={() => setCreateOpen(false)} disabled={createSaving}>{t('common.cancel')}</button><button type="submit" className={`${buttonClass} bg-fw-accent-surface text-fw-accent`} disabled={createSaving || isMember() && !createOwner}>{createSaving ? t('tasks.create.creating') : t('tasks.create.submit')}</button></div>
      </form>
    </div>, document.body)}
  </section>
    {/* Outside the section, so its Escape closes only this dialog. */}
    {active && closing && <TaskCloseDialog action={closing.action} title={closing.task.title} hasOwner={!!closing.task.ownerSessionId}
      onSubmit={text => submitClose(closing.task, closing.action, text)} onClose={() => setClosing(null)} />}
  </SessionNames.Provider>
}
