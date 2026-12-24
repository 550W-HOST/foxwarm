// The Session panel: an optional right side bar for the context Session. Its sections show the
// requests waiting on the user across the Session's subtree, the Session's child Sessions, its
// Tasks and the files it changed or sent.
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { BookText, ChevronDown, ChevronRight, FileText, Maximize2, MessageCircleQuestion, PanelRight, Send, Server, X } from 'lucide-react'
import { QuestionDockView, type DockItem } from './QuestionCard'
import { topicDockItems } from './SimpleTopicPanel'
import { StateIcon, progressCardName } from './ProgressCards'
import { useSessionSubtree } from '../useSessionSubtree'
import { fetchTopicSubtree, loadCardMemory, progressState, storeCardMemory, type CardMemory, type ProgressState, type SubtreeSession, type TopicSubtree } from '../simpleTopic'
import { resolveDetailedRowStatus } from '../sessionListFields'
import { SESSION_PANEL_SHOWN, SESSION_PANEL_STEP, clampSessionPanelWidth, isActiveChild, sessionPanelChildRows, sessionPanelMode, useSessionPanelPreference, type SessionPanelSection } from '../sessionPanel'
import { requestSessionDock } from '../sessionDockRequests'
import { normalizeNodeId } from '../nodeTargets'
import { listenForFocusIntoFrame } from './menuPositioning'
import { TaskStatusBadge } from './StatusBadge'
import WaitReasonText from './WaitReasonText'
import { CodeFileLink, type OpenCodeFileHandler } from './CodeFileLink'
import { useCodeLinkMenu } from './CodeLinkMenu'
import { useLaterPages, type LaterPage } from '../sessionPanelPaging'
import { fetchSessionFilesPage, panelPath, useSessionFiles, useSessionTasks, type PanelFile, type PanelTask, type SessionFiles } from '../sessionPanelData'
import type { SendKeyMode } from '../chatPreferences'
import { formatAge } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { hasBrief, useBriefDocument, useBriefUnread, type BriefStamp } from '../sessionBrief'
import { BriefAge, BriefBody, type BriefActions } from './SessionBrief'

/** Closes a floating panel once it has opened a Chat, so the Chat isn't left underneath it. */
const AfterNavigateContext = createContext<() => void>(() => {})

const sessionName = (session: SubtreeSession | undefined, fallback: string) => session ? progressCardName(session, fallback) : fallback

function Section({ id, title, count, action, unread, children }: { unread?: boolean; id: SessionPanelSection; title: string; count: number | null; action?: ReactNode; children: ReactNode }) {
  const [preference, update] = useSessionPanelPreference()
  const { t } = useI18n()
  const collapsed = preference.collapsed[id] === true
  return (
    <section data-session-panel-section={id} className="border-b border-fw-border-muted py-1 last:border-b-0 dark:border-fw-border">
      <div className="flex h-8 items-center pr-2.5">
        <button type="button" aria-expanded={!collapsed}
          onClick={() => update(current => ({ collapsed: { ...current.collapsed, [id]: collapsed ? undefined : true } }))}
          className="flex h-full min-w-0 flex-1 items-center gap-1 pl-2.5 text-left text-[11px] font-semibold uppercase tracking-wide text-fw-text-muted hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
          {collapsed ? <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
          <span className="truncate">{title}</span>
          {collapsed && unread && <span className="h-2 w-2 rounded-full bg-fw-accent"><span className="sr-only">{t('sessionPanel.brief.unread')}</span></span>}
          {count !== null && <span className="ml-0.5 font-medium normal-case tracking-normal text-fw-text-subtle">{count}</span>}
        </button>
        {!collapsed && action}
      </div>
      {!collapsed && children}
    </section>
  )
}

const muted = (text: string) => <div className="px-4 py-1.5 text-xs text-fw-text-muted">{text}</div>

/**
 * The one control under a capped list: "Show all (n)" when the rest is already loaded, otherwise
 * "Show more", which adds a step and reads further pages as needed. `indent` lines it up with
 * the list's text.
 */
function MoreButton({ id, all, count, indent, busy, onClick }: { id: string; all: boolean; count: number; indent: number; busy?: boolean; onClick: () => void }) {
  const { t } = useI18n()
  return (
    <button type="button" data-session-panel-more={id} onClick={onClick} disabled={busy} aria-busy={busy || undefined} style={{ paddingLeft: indent }}
      className="mx-1.5 mt-0.5 rounded-md py-1 pr-3 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 disabled:opacity-60">
      {all ? t('sessionPanel.showAll', { count }) : t('sessionPanel.showMore')}
    </button>
  )
}

function TaskRows({ sessionId, state, busy, resolveSession, onOpen, onMore }: {
  sessionId: string
  state: ReturnType<typeof useSessionTasks>['state']
  busy: boolean
  resolveSession: (id: string) => { id: string; displayName?: string } | undefined
  onOpen: (task: PanelTask) => void
  /** Reads the next step of Tasks. */
  onMore: () => void
}) {
  const { t } = useI18n()
  const now = Date.now()
  if (!state) return muted(t('common.loading'))
  if (!state.tasks.length) return muted(state.failed ? t('sessionPanel.unavailable') : t('sessionPanel.noTasks'))
  const owner = (task: PanelTask) => {
    if (!task.ownerSessionId) return t('sessionPanel.task.unassigned')
    const session = resolveSession(task.ownerSessionId)
    if ((session?.id ?? task.ownerSessionId) === sessionId) return t('sessionPanel.task.ownedHere')
    return t('sessionPanel.task.owner', { name: session?.displayName || task.ownerSessionId })
  }
  return (
    <div className="pb-1">
      <ul className="m-0 list-none p-0">
        {state.tasks.map(task => (
          <li key={task.id}>
            <button type="button" data-session-panel-task={task.id} data-status={task.status} onClick={() => onOpen(task)}
              aria-label={t('sessionPanel.task.open', { title: task.title })} title={task.id}
              className="mx-1.5 flex w-[calc(100%-0.75rem)] min-w-0 flex-col rounded-lg px-2.5 py-1.5 text-left hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
              <span className="flex w-full min-w-0 items-center gap-1.5">
                <span className="shrink-0"><TaskStatusBadge status={task.status} /></span>
                <span className={`min-w-0 flex-1 truncate text-[13.5px] leading-5 ${task.status === 'completed' || task.status === 'cancelled' ? 'text-fw-text-muted' : 'text-fw-text-strong'}`}>{task.title}</span>
                {task.updatedAt ? <span className="shrink-0 pl-1 text-[11.5px] text-fw-text-subtle">{formatAge(task.updatedAt, now)}</span> : null}
              </span>
              <span className="w-full truncate text-xs leading-[17px] text-fw-text-muted">{owner(task)}</span>
            </button>
          </li>
        ))}
      </ul>
      {state.total > state.tasks.length && <MoreButton id="tasks" all={false} count={state.total} indent={10} busy={busy} onClick={onMore} />}
    </div>
  )
}

const fileKey = (file: PanelFile) => [file.nodeId, file.agent ?? '', file.located ? '' : '-', file.path].join('\n')

/**
 * One Files group: the first few files, then "Show all" when the first read holds the rest or
 * "Show more" in steps, reading the group's later files from the server.
 */
function FileGroup({ id, title, icon, files, total, render, loadPage }: {
  id: 'changed' | 'memory' | 'sent'
  title: string
  icon: ReactNode
  files: PanelFile[]
  total: number
  render: (file: PanelFile) => ReactNode
  /** The group's files after `offset`, and whether the server holds more after them. */
  loadPage: (offset: number) => Promise<LaterPage<PanelFile>>
}) {
  const [shown, setShown] = useState(SESSION_PANEL_SHOWN)
  const windowKey = useMemo(() => files.map(fileKey).sort().join('\0'), [files])
  const later = useLaterPages(windowKey, files.length, loadPage)
  const loaded = useMemo(() => {
    const seen = new Set(files.map(fileKey))
    return [...files, ...later.rows.filter(file => !seen.has(fileKey(file)))]
  }, [files, later.rows])
  if (!files.length) return null
  const visible = Math.min(shown, loaded.length)
  // Whether the server holds files beyond those read, from its own paging.
  const serverMore = later.hasMore ?? total > files.length
  const more = async () => {
    const target = visible + SESSION_PANEL_STEP
    // `rows` is every file read after the first read, the earlier pages included.
    if (loaded.length >= target || !serverMore || await later.loadMore(rows => files.length + rows.length >= target)) setShown(target)
  }
  return (
    <div data-session-panel-files={id} className="pb-1">
      <div className="flex items-center gap-1.5 px-4 pb-0.5 pt-1 text-[11.5px] font-medium text-fw-text-muted">{icon}{title}<span className="text-fw-text-subtle">{total}</span></div>
      <ul className="m-0 list-none p-0">{loaded.slice(0, visible).map(render)}</ul>
      {serverMore
        ? <MoreButton id={`files-${id}`} all={false} count={total} indent={30} busy={later.busy} onClick={() => { void more() }} />
        : loaded.length > visible && <MoreButton id={`files-${id}`} all count={loaded.length} indent={30} onClick={() => setShown(Infinity)} />}
    </div>
  )
}

const fileCount = (files: SessionFiles | null | undefined) => files ? files.changed.total + files.memory.total + files.sent.total : null

function FileRows({ sessionId, state, node, agent, tree, nameOf, onOpenCodeFile }: {
  sessionId: string
  state: ReturnType<typeof useSessionFiles>
  node: string
  agent: string | null | undefined
  tree: boolean
  nameOf: (id: string) => string
  onOpenCodeFile: OpenCodeFileHandler | undefined
}) {
  const { t } = useI18n()
  const { activate, element } = useCodeLinkMenu(onOpenCodeFile)
  const now = Date.now()
  if (!state) return muted(t('common.loading'))
  const files = state.files
  if (!files) return muted(t('sessionPanel.unavailable'))
  const empty = !files.changed.items.length && !files.memory.items.length && !files.sent.items.length
  const row = (file: PanelFile, key: string, label: ReactNode, meta: string, target: { nodeId: string; resolvedPath: string } | null, chip?: string | null) => {
    const body = (
      <>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-[13px] leading-5">
          {label}
          {chip && <span title={chip} className="inline-flex min-w-0 max-w-[7rem] shrink-[2] items-center gap-1 rounded-md border border-fw-border px-1 font-mono text-[10.5px] leading-[15px] text-fw-text dark:border-fw-border-strong"><span className="truncate">{chip}</span></span>}
          <span className="ml-auto shrink-0 pl-1 text-[11.5px] text-fw-text-subtle">{formatAge(file.lastAt, now)}</span>
        </span>
        <span className="block w-full truncate text-xs leading-[17px] text-fw-text-muted">{[meta, tree && file.sessionId !== sessionId ? nameOf(file.sessionId) : null].filter(Boolean).join(' · ')}</span>
      </>
    )
    const className = 'mx-1.5 block w-[calc(100%-0.75rem)] min-w-0 rounded-lg py-1 pl-[30px] pr-2.5 text-left !no-underline hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40'
    return (
      <li key={key} data-session-panel-file={target?.resolvedPath ?? file.path}>
        {target && activate
          ? <CodeFileLink label={target.resolvedPath} target={target} onActivate={activate} className={className}>{body}</CodeFileLink>
          : <div className={className}>{body}</div>}
      </li>
    )
  }
  const pathLabel = (path: string, sameNode: boolean, deleted?: boolean) => {
    const { folder, name } = panelPath(path, files.cwd, sameNode)
    return <span className={`min-w-0 truncate ${deleted ? 'line-through' : ''}`} title={path}><span className="text-fw-text-muted">{folder}</span><span className="text-fw-text-strong">{name}</span></span>
  }
  const otherNode = (nodeId: string) => normalizeNodeId(nodeId) !== node ? normalizeNodeId(nodeId) : null
  return (
    <div className="pb-1">
      {empty && muted(t('sessionPanel.noFiles'))}
      <FileGroup key={`changed\n${tree}`} id="changed" loadPage={offset => fetchSessionFilesPage(sessionId, tree, offset).then(page => ({ rows: page.changed.items, more: offset + page.changed.items.length < page.changed.total }))} title={t('sessionPanel.files.changed')} icon={<FileText className="h-3.5 w-3.5" aria-hidden="true" />} files={files.changed.items} total={files.changed.total}
        render={file => row(file, `${file.nodeId}\n${file.located ? '' : '\n'}${file.path}`, pathLabel(file.path, normalizeNodeId(file.nodeId) === normalizeNodeId(files.cwdNode)), t('sessionPanel.files.edits', { count: file.count }), file.located ? { nodeId: file.nodeId, resolvedPath: file.path } : null, otherNode(file.nodeId))} />
      <FileGroup key={`memory\n${tree}`} id="memory" loadPage={offset => fetchSessionFilesPage(sessionId, tree, offset).then(page => ({ rows: page.memory.items, more: offset + page.memory.items.length < page.memory.total }))} title={t('sessionPanel.files.memory')} icon={<BookText className="h-3.5 w-3.5" aria-hidden="true" />} files={files.memory.items} total={files.memory.total}
        render={file => row(file, `${file.agent}\n${file.path}`, <span className={`min-w-0 truncate text-fw-text-strong ${file.deleted ? 'line-through' : ''}`} title={file.fullPath || file.path}>{file.path}</span>,
          file.deleted ? t('sessionPanel.files.deleted') : t('sessionPanel.files.edits', { count: file.count }),
          file.fullPath && !file.deleted ? { nodeId: file.nodeId, resolvedPath: file.fullPath } : null, file.agent && file.agent !== agent ? file.agent : null)} />
      <FileGroup key={`sent\n${tree}`} id="sent" loadPage={offset => fetchSessionFilesPage(sessionId, tree, offset).then(page => ({ rows: page.sent.items, more: offset + page.sent.items.length < page.sent.total }))} title={t('sessionPanel.files.sent')} icon={<Send className="h-3.5 w-3.5" aria-hidden="true" />} files={files.sent.items} total={files.sent.total}
        render={file => row(file, file.path, <span className="min-w-0 truncate text-fw-text-strong" title={file.path}>{file.name || file.path}</span>,
          t('sessionPanel.files.sends', { count: file.count }), { nodeId: file.nodeId, resolvedPath: file.path })} />
      {!files.complete && <div className="px-4 pt-1 text-xs text-fw-text-subtle">{t('sessionPanel.files.indexing')}</div>}
      {element}
    </div>
  )
}

/** The status line of a child row: the Sidebar's Detailed row status, else the card state. */
function ChildStatus({ id, session, state, now }: { id: string; session: SubtreeSession; state: ProgressState; now: number }) {
  const { t } = useI18n()
  const status = resolveDetailedRowStatus(session, now)
  const tone = !status ? 'text-fw-text-muted'
    : status.tone === 'danger' ? 'text-fw-danger' : status.tone === 'warning' ? 'text-fw-warning' : 'text-fw-text-muted'
  const text = !status ? (state === 'stopped' ? t('sessionPanel.state.stopped') : state === 'done' ? t('sessionPanel.state.done') : '')
    : status.kind === 'excerpt' ? status.text
      : status.kind === 'runtime' ? [status.label, status.elapsed].filter(Boolean).join(' · ')
        : status.label
  if (!text) return null
  return <div id={id} data-session-panel-status className={`truncate text-xs leading-[17px] ${tone}`} title={status && 'title' in status && status.title ? status.title : text}>
    {status?.kind === 'runtime' && status.isWaitReason ? <WaitReasonText kind={status.summary} reason={status.label} /> : text}
  </div>
}

function ChildRow({ session, state, depth, rootNode, now, onOpen }: { session: SubtreeSession; state: ProgressState; depth: number; rootNode: string; now: number; onOpen: (session: SubtreeSession) => void }) {
  const { t } = useI18n()
  const name = sessionName(session, session.id)
  const node = session.currentNode ? normalizeNodeId(session.currentNode) : null
  // The button's name is the Session; its status line describes it.
  const statusId = useId()
  return (
    <li>
      <button type="button" data-session-panel-child={session.id} data-progress-state={state}
        aria-label={t('sessionPanel.open', { name })} aria-describedby={statusId} title={session.id}
        onClick={() => onOpen(session)}
        style={{ paddingLeft: 14 + Math.min(depth, 4) * 16 }}
        className="mx-1.5 flex w-[calc(100%-0.75rem)] min-w-0 items-start gap-2 rounded-lg py-1.5 pr-3 text-left hover:bg-fw-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
        <span className="flex h-5 w-4 shrink-0 items-center justify-center"><StateIcon state={state} /></span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5 text-[13.5px] leading-5 text-fw-text-strong">
            <span className="min-w-0 truncate">{name}</span>
            {node && node !== rootNode && <span data-session-panel-node={node} title={t('chat.header.node', { node })} className="inline-flex min-w-0 max-w-[8rem] shrink items-center gap-1 rounded-md border border-fw-border px-1 font-mono text-[10.5px] leading-[15px] text-fw-text dark:border-fw-border-strong"><Server className="h-3 w-3 shrink-0" aria-hidden="true" /><span className="truncate">{node}</span></span>}
            {session.lastMessageTime ? <span className="ml-auto shrink-0 pl-1.5 text-[11.5px] text-fw-text-subtle">{formatAge(session.lastMessageTime, now)}</span> : null}
          </span>
          <ChildStatus id={statusId} session={session} state={state} now={now} />
        </span>
      </button>
    </li>
  )
}

/**
 * Child sessions: the active ones (running, waiting or failed) first, a few by default, as a
 * tree; the finished ones (done or stopped) behind one control counting all of them, which lists
 * the newest few and pages through the server's later windows.
 */
function ChildRows({ subtree, onOpen }: { subtree: TopicSubtree; onOpen: (session: SubtreeSession) => void }) {
  const { t } = useI18n()
  const [preference, update] = useSessionPanelPreference()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const [allActive, setAllActive] = useState(false)
  const [finishedShown, setFinishedShown] = useState(SESSION_PANEL_SHOWN)
  // Windows read after the first one, which the subtree read keeps current.
  const windowKey = useMemo(() => subtree.sessions.map(session => session.id).sort().join('\n'), [subtree.sessions])
  const later = useLaterPages<SubtreeSession>(windowKey, subtree.sessions.length, offset =>
    fetchTopicSubtree(subtree.sessionId, undefined, offset).then(page => ({ rows: page.sessions, more: page.truncated })))
  const loaded = useMemo(() => {
    const seen = new Set(subtree.sessions.map(session => session.id))
    return [...subtree.sessions, ...later.rows.filter(session => !seen.has(session.id))]
  }, [subtree.sessions, later.rows])
  const { rows, active, finished } = useMemo(() => sessionPanelChildRows(subtree.sessionId, loaded, allActive ? Infinity : SESSION_PANEL_SHOWN), [subtree.sessionId, loaded, allActive])
  const rootNode = normalizeNodeId(subtree.root?.currentNode)
  // Every descendant is either active or finished; the active ones are recent, so in the first window.
  const finishedTotal = Math.max(finished.length, subtree.total - active)
  const visible = Math.min(finishedShown, finished.length)
  // Whether the server holds descendants beyond those read, from its own paging.
  const serverMore = later.hasMore ?? subtree.truncated
  if (!subtree.total && !subtree.sessions.length) return muted(t('sessionPanel.noChildren'))
  const more = async () => {
    const target = visible + SESSION_PANEL_STEP
    // `rows` is every descendant read after the first window, the earlier pages included.
    const finishedIn = (rows: readonly SubtreeSession[]) => rows.filter(session => !isActiveChild(progressState(session))).length
    const enough = (rows: SubtreeSession[]) => finishedIn(subtree.sessions) + finishedIn(rows) >= target
    if (finished.length >= target || !serverMore || await later.loadMore(enough)) setFinishedShown(target)
  }
  return (
    <div className="pb-1">
      <ul className="m-0 list-none p-0">
        {rows.map(row => <ChildRow key={row.session.id} {...row} rootNode={rootNode} now={now} onOpen={onOpen} />)}
      </ul>
      {active > SESSION_PANEL_SHOWN && !allActive && <MoreButton id="children-active" all count={active} indent={38} onClick={() => setAllActive(true)} />}
      {finishedTotal > 0 && (
        <button type="button" data-session-panel-finished aria-expanded={preference.showFinished}
          onClick={() => update(current => ({ showFinished: !current.showFinished }))}
          className="mx-1.5 mt-0.5 flex items-center gap-1 rounded-md py-1 pl-[14px] pr-3 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
          {preference.showFinished ? <ChevronDown className="h-3.5 w-4" aria-hidden="true" /> : <ChevronRight className="h-3.5 w-4" aria-hidden="true" />}
          {t('sessionPanel.finished', { count: finishedTotal })}
        </button>
      )}
      {preference.showFinished && finished.length > 0 && (
        <ul data-session-panel-finished-list className="m-0 list-none p-0">
          {finished.slice(0, visible).map(card => <ChildRow key={card.session.id} {...card} depth={0} rootNode={rootNode} now={now} onOpen={onOpen} />)}
        </ul>
      )}
      {preference.showFinished && (serverMore
        ? <MoreButton id="children-finished" all={false} count={finishedTotal} indent={38} busy={later.busy} onClick={() => { void more() }} />
        : finished.length > visible && <MoreButton id="children-finished" all count={finished.length} indent={38} onClick={() => setFinishedShown(Infinity)} />)}
    </div>
  )
}

function BriefSection({ id, stamp, open, ...actions }: BriefActions & { id: string; stamp: BriefStamp; open: () => void }) {
  const { t } = useI18n()
  const brief = useBriefDocument(id, stamp)
  const unread = useBriefUnread(id, brief)
  if (!brief || !hasBrief(brief)) return null
  return <Section id="brief" title={t('sessionPanel.brief')} count={null} unread={unread} action={<>
    <BriefAge time={brief.updatedAt} />
    <button type="button" data-brief-open-pane onClick={open} aria-label={t('sessionPanel.brief.openPane')} title={t('sessionPanel.brief.openPane')} className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-fw-sm text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"><Maximize2 size={14} /></button>
  </>}>
    <BriefBody id={id} brief={brief} compact {...actions} />
  </Section>
}

export interface SessionPanelProps {
  brief?: BriefStamp
  onOpenBrief: () => void
  onOpenCodeCommit: NonNullable<BriefActions['onOpenCodeCommit']>
  cwd?: string | null
  onOpenMessage: NonNullable<BriefActions['onOpenMessage']>
  /** The context Session the panel follows (its canonical ID). */
  sessionId: string
  title: string
  /** The Session's Node and Agent, for marking files elsewhere. */
  currentNode?: string | null
  agent?: string | null
  sendKeyMode: SendKeyMode
  onOpenSession: (sessionId: string) => void
  onOpenTask: (taskId: string) => void
  onOpenCodeFile?: OpenCodeFileHandler
  /** A Session by ID or alias: its canonical ID and name, for Task owners. */
  resolveSession: (id: string) => { id: string; displayName?: string } | undefined
  onClose: () => void
}

export default function SessionPanel({ sessionId, title, currentNode, agent, brief, cwd, onOpenMessage, onOpenBrief, onOpenCodeCommit, sendKeyMode, onOpenSession, onOpenTask, onOpenCodeFile, resolveSession, onClose }: SessionPanelProps) {
  const [preference, updatePreference] = useSessionPanelPreference()
  const { t } = useI18n()
  const { subtree, reload } = useSessionSubtree(sessionId)
  const afterNavigate = useContext(AfterNavigateContext)
  const [memory, setMemory] = useState<CardMemory>(() => loadCardMemory(sessionId))
  useEffect(() => setMemory(loadCardMemory(sessionId)), [sessionId])
  const sessions = subtree?.sessions
  const nameOf = useCallback((id: string) => sessionName(sessions?.find(session => session.id === id), id), [sessions])
  // The subtree's other Sessions; this Session's own requests stay in its Chat's dock.
  const items = useMemo<DockItem[]>(() => topicDockItems([], subtree, '', reload).map(item => {
    const group = subtree?.requests.find(entry => entry.sessionId === item.sessionId)
    return { ...item, ownerLabel: group?.displayName?.trim() || nameOf(item.sessionId) }
  }), [subtree, reload, nameOf])
  const own = subtree?.requests.find(group => group.sessionId === subtree.sessionId)
  const ownCount = (own?.questions.length ?? 0) + (own?.approvals.length ?? 0)
  const ownFirst = own?.approvals[0]?.id ?? own?.questions[0]?.id

  // The latest message time in the Files scope: Files read again when it moves.
  // What moves when a Session in the Files scope appends rows or starts or ends a turn. Model
  // and tool rows leave the last message time alone, so it counts messages instead.
  const filesChange = [subtree?.root, ...(preference.filesTree ? sessions ?? [] : [])]
    .map(session => session ? `${session.id}:${session.messageCount ?? 0}:${session.busy ? 1 : 0}:${session.lastMessageTime ?? 0}` : '')
    .join('\n')
  // Tasks read again when this Session's turn ends; Task changes elsewhere have no event.
  const rootBusy = subtree?.root?.busy === true
  const [turnsEnded, setTurnsEnded] = useState(0)
  const wasBusy = useRef(rootBusy)
  useEffect(() => {
    if (wasBusy.current && !rootBusy) setTurnsEnded(count => count + 1)
    wasBusy.current = rootBusy
  }, [rootBusy])
  // Each list shows a few items until its own control reveals more; the panel remounts per Session.
  const { state: tasks, busy: tasksBusy, loadMore: moreTasks } = useSessionTasks(sessionId, turnsEnded, SESSION_PANEL_SHOWN)
  const files = useSessionFiles(sessionId, preference.filesTree, filesChange)
  const openFile = useMemo<OpenCodeFileHandler | undefined>(() => onOpenCodeFile && ((path, lines, target) => { onOpenCodeFile(path, lines, target); afterNavigate() }), [onOpenCodeFile, afterNavigate])

  const openChild = (session: SubtreeSession) => {
    const next = { ...memory, opened: { ...memory.opened, [session.id]: session.lastMessageTime ?? Date.now() } }
    setMemory(next)
    storeCardMemory(sessionId, next)
    onOpenSession(session.id)
    afterNavigate()
  }

  return (
    <aside data-session-panel={sessionId} aria-label={t('sessionPanel.label', { name: title })} className="flex h-full min-h-0 w-full flex-col overflow-hidden rounded-[10px] border border-fw-border bg-fw-surface">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-fw-border pl-3.5 pr-2">
        <PanelRight className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" aria-hidden="true" />
        <span data-session-panel-title className="min-w-0 flex-1 truncate text-sm font-semibold text-fw-text-strong" title={sessionId}>{title}</span>
        <button type="button" onClick={onClose} title={t('sessionPanel.hide')} aria-label={t('sessionPanel.hide')}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40">
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1" data-session-panel-body>
        {(items.length > 0 || ownCount > 0) && (
          <Section id="requests" title={t('sessionPanel.requests')} count={items.length + ownCount}>
            <div className="px-2 pb-1">
              {ownCount > 0 && ownFirst && (
                <div data-session-panel-own-requests className="mb-1.5 flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-xs text-fw-text">
                  <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-fw-warning" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{t('sessionPanel.ownRequests', { count: ownCount })}</span>
                  <button type="button" onClick={() => { onOpenSession(sessionId); requestSessionDock(sessionId, ownFirst); afterNavigate() }}
                    className="shrink-0 rounded-md px-2 py-0.5 font-medium text-fw-accent hover:bg-fw-hover">{t('sessionPanel.showInDock')}</button>
                </div>
              )}
              {items.length > 0 && <QuestionDockView items={items} resetKey={sessionId} sendKeyMode={sendKeyMode} tabLimit={SESSION_PANEL_SHOWN} uncapped />}
            </div>
          </Section>
        )}
        {brief && <BriefSection id={sessionId} stamp={brief} open={() => { onOpenBrief(); afterNavigate() }} onOpenCodeCommit={async target => { await onOpenCodeCommit(target); afterNavigate() }} currentNode={currentNode} cwd={cwd} onOpenCodeFile={openFile}
          onOpenTask={id => { onOpenTask(id); afterNavigate() }} onOpenMessage={(id, seq, ref) => { onOpenMessage(id, seq, ref); afterNavigate() }} />}
        <Section id="children" title={t('sessionPanel.children')} count={subtree ? subtree.total : 0}>
          {subtree ? <ChildRows subtree={subtree} onOpen={openChild} /> : muted(t('common.loading'))}
        </Section>
        <Section id="tasks" title={t('sessionPanel.tasks')} count={tasks && !tasks.failed ? tasks.total : null}>
          <TaskRows sessionId={sessionId} state={tasks} busy={tasksBusy} resolveSession={resolveSession} onOpen={task => { onOpenTask(task.id); afterNavigate() }} onMore={() => { void moreTasks(SESSION_PANEL_STEP) }} />
        </Section>
        <Section id="files" title={t('sessionPanel.files')} count={fileCount(files?.files)}
          action={<label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11.5px] text-fw-text-muted hover:text-fw-text-strong">
            <input type="checkbox" data-session-panel-files-tree checked={preference.filesTree} onChange={event => updatePreference({ filesTree: event.target.checked })} className="h-3.5 w-3.5" />
            {t('sessionPanel.files.includeChildren')}
          </label>}>
          <FileRows sessionId={sessionId} state={files} node={normalizeNodeId(currentNode)} agent={agent} tree={preference.filesTree} nameOf={nameOf} onOpenCodeFile={openFile} />
        </Section>
      </div>
    </aside>
  )
}

type RowBox = { top: number; right: number; width: number; height: number }

/**
 * Places the panel at the right of the workbench row: docked beside the panes while they keep
 * enough width, otherwise floating over them (portaled above the workbench content layer). The
 * left edge resizes it; a floating panel closes on Escape or a press elsewhere in the app.
 */
export function SessionPanelFrame({ row, width, onWidthChange, onClose, children }: {
  row: HTMLElement | null
  width: number
  onWidthChange: (width: number) => void
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const [box, setBox] = useState<RowBox | null>(null)
  // While dragging, the width follows the pointer but the mode stays the one the drag started
  // in: switching would unmount the separator that holds the pointer capture.
  const [drag, setDrag] = useState<{ width: number; mode: 'docked' | 'overlay' } | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const current = drag?.width ?? width
  useLayoutEffect(() => {
    if (!row) return
    const measure = () => {
      const rect = row.getBoundingClientRect()
      setBox(previous => previous && previous.top === rect.top && previous.right === rect.right && previous.width === rect.width && previous.height === rect.height
        ? previous : { top: rect.top, right: rect.right, width: rect.width, height: rect.height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [row])
  const mode = drag?.mode ?? (box ? sessionPanelMode(box.width, current) : 'docked')
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (mode !== 'overlay') return
    const inside = (target: EventTarget | null) => target instanceof Node && !!panelRef.current?.contains(target)
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target || inside(target) || target.closest('[data-status-session-panel]')) return
      // Presses in the app and its content close it; menus and dialogs portaled elsewhere don't.
      if (target.closest('#root, [data-workbench-content-layer]')) closeRef.current()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && inside(document.activeElement)) closeRef.current()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    // Presses inside an iframe (Code) never reach this document; its taking focus stands in.
    const stopFrameFocus = listenForFocusIntoFrame(() => closeRef.current())
    return () => { stopFrameFocus(); document.removeEventListener('pointerdown', onPointerDown, true); document.removeEventListener('keydown', onKeyDown) }
  }, [mode])
  const afterNavigate = useCallback(() => { if (mode === 'overlay') closeRef.current() }, [mode])

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    const startWidth = current
    const startMode = mode
    let latest = startWidth
    handle.setPointerCapture(event.pointerId)
    setDrag({ width: startWidth, mode: startMode })
    const move = (next: PointerEvent) => { latest = clampSessionPanelWidth(startWidth + startX - next.clientX); setDrag({ width: latest, mode: startMode }) }
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
      handle.removeEventListener('lostpointercapture', end)
      setDrag(null)
      onWidthChange(latest)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
    handle.addEventListener('lostpointercapture', end)
  }
  const resizeByKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0
    if (!step) return
    event.preventDefault()
    onWidthChange(clampSessionPanelWidth(current + step))
  }
  const handle = (
    <div role="separator" aria-orientation="vertical" aria-label={t('sessionPanel.resize')} tabIndex={0}
      aria-valuenow={current} aria-valuemin={280} aria-valuemax={480}
      data-session-panel-resize onPointerDown={startResize} onKeyDown={resizeByKey}
      className="absolute inset-y-0 -left-1.5 z-10 w-1.5 cursor-col-resize rounded bg-transparent transition hover:bg-fw-accent/40 focus:outline-none focus-visible:bg-fw-accent/40" />
  )
  // Under a window frame the panel starts below the title row, level with the pane cards
  // (--foxwarm-session-panel-inset, 0 without a frame). A floating panel is a floating layer for
  // the frame: never a drag area, and it leaves the title row and the window controls uncovered.
  if (mode === 'overlay' && box) return createPortal(
    <div ref={panelRef} data-session-panel-frame="overlay" data-frame-no-drag className="fixed z-40 rounded-[10px] shadow-2xl"
      style={{ top: `calc(${box.top}px + var(--foxwarm-session-panel-inset, 0px))`, left: box.right - current, width: current, height: `calc(${box.height}px - var(--foxwarm-session-panel-inset, 0px))` }}>
      {handle}<AfterNavigateContext.Provider value={afterNavigate}>{children}</AfterNavigateContext.Provider>
    </div>, document.body)
  // Docked under a frame, its title-row segment is window chrome: a drag surface (bridging the
  // gutter to the pane's strip) that holds the window controls when they fall above the panel.
  return (
    <div ref={panelRef} data-session-panel-frame="docked" className="foxwarm-session-panel-docked relative flex h-full shrink-0 flex-col" style={{ width: current }}>
      <div data-session-panel-title-row data-frame-row="column" data-frame-drag aria-hidden="true" className="foxwarm-session-panel-title-row" />
      <div className="relative min-h-0 flex-1">
        {handle}<AfterNavigateContext.Provider value={afterNavigate}>{children}</AfterNavigateContext.Provider>
      </div>
    </div>
  )
}
