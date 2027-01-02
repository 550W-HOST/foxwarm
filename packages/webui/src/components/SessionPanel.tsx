// The Session panel: an optional column inside a Session's Chat tab, below the header and beside
// the conversation. Its sections show the requests waiting on the user across the Session's
// subtree, its brief, its child Sessions, its Tasks and the files it changed or sent.
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { BookText, ChevronDown, ChevronRight, FileText, Maximize2, MessageCircleQuestion, RefreshCw, Send, Server } from 'lucide-react'
import { useApprovalDock } from './ApprovalRuleForm'
import { QuestionDockView, type DockItem } from './QuestionCard'
import { topicDockItems } from './SimpleTopicPanel'
import { StateIcon, progressCardName } from './ProgressCards'
import { useSessionSubtree } from '../useSessionSubtree'
import { fetchTopicSubtree, loadCardMemory, progressState, storeCardMemory, type CardMemory, type ProgressState, type SubtreeSession, type TopicSubtree } from '../simpleTopic'
import { resolveDetailedRowStatus } from '../sessionListFields'
import { isSectionCollapsed, SESSION_PANEL_SHOWN, SESSION_PANEL_STEP, isActiveChild, sessionPanelChildRows, useSessionPanelPreference, type SessionPanelSection } from '../sessionPanel'
import { sessionPanelMemory, type SessionPanelMemory } from '../sessionPanelMemory'
import { requestSessionDock } from '../sessionDockRequests'
import { normalizeNodeId, type WebUiNodeTarget } from '../nodeTargets'
import { StatusBadge, TaskStatusBadge } from './StatusBadge'
import WaitReasonText from './WaitReasonText'
import { CodeFileLink, type OpenCodeFileHandler } from './CodeFileLink'
import { NodePagePorts } from './NodePagePorts'
import { useNodePorts } from '../useNodePorts'
import { usePreviewNode } from '../useNodeDirectory'
import { linkedFile, useCodeLinkMenu } from './CodeLinkMenu'
import type { NodeFileRef } from '../nodeFiles'
import { useLaterPages } from '../sessionPanelPaging'
import { FILES_MAX, panelPath, useSessionFiles, useSessionTasks, type PanelFile, type PanelFileGroup, type PanelFileGroupName, type PanelTask } from '../sessionPanelData'
import type { SendKeyMode } from '../chatPreferences'
import { formatAge } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { hasBrief, useBriefDocument, useBriefUnread, type BriefStamp } from '../sessionBrief'
import { BriefAge, BriefBody, type BriefActions } from './SessionBrief'

/** How many items the list `id` shows, kept while the page is open. */
function useShown(memory: SessionPanelMemory, id: string): [number, (shown: number) => void] {
  const [shown, setShown] = useState(memory.shown[id] ?? SESSION_PANEL_SHOWN)
  return [shown, value => { memory.shown[id] = value; setShown(value) }]
}

const sessionName = (session: SubtreeSession | undefined, fallback: string) => session ? progressCardName(session, fallback) : fallback

function Section({ id, title, count, action, unread, children }: { unread?: boolean; id: SessionPanelSection; title: string; count: number | null; action?: ReactNode; children: ReactNode }) {
  const [preference, update] = useSessionPanelPreference()
  const { t } = useI18n()
  const collapsed = isSectionCollapsed(preference, id)
  return (
    <section data-session-panel-section={id} className="border-b border-fw-border-muted py-1 last:border-b-0 dark:border-fw-border">
      <div className="flex h-8 items-center pr-2.5">
        <button type="button" aria-expanded={!collapsed}
          onClick={() => update(current => ({ collapsed: { ...current.collapsed, [id]: !collapsed } }))}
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
function MoreButton({ id, all, count, indent, busy, onClick }: { id: string; all: boolean; count?: number; indent: number; busy?: boolean; onClick: () => void }) {
  const { t } = useI18n()
  return (
    <button type="button" data-session-panel-more={id} onClick={onClick} disabled={busy} aria-busy={busy || undefined} style={{ paddingLeft: indent }}
      className="mx-1.5 mt-0.5 rounded-md py-1 pr-3 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring/40 disabled:opacity-60">
      {all ? t('sessionPanel.showAll', { count: count ?? 0 }) : t('sessionPanel.showMore')}
    </button>
  )
}

function TaskRows({ sessionId, state, busy, waiting, resolveSession, onOpen, onMore }: {
  sessionId: string
  state: ReturnType<typeof useSessionTasks>['state']
  busy: boolean
  /** Sessions with a question or approval for the user. */
  waiting: ReadonlySet<string>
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
                {task.ownerSessionId && (task.status === 'open' || task.status === 'active') && waiting.has(resolveSession(task.ownerSessionId)?.id ?? task.ownerSessionId) && <StatusBadge data-task-needs-answer tone="warning">{t('sessionPanel.requests')}</StatusBadge>}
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

/** One Files group: its newest files, and "Show more" while the server may hold others. */
function FileGroup({ id, title, icon, group, busy, onMore, render }: {
  id: PanelFileGroupName
  title: string
  icon: ReactNode
  group: PanelFileGroup
  busy: boolean
  onMore: (id: PanelFileGroupName) => void
  render: (file: PanelFile) => ReactNode
}) {
  if (!group.items.length && !group.more) return null
  return (
    <div data-session-panel-files={id} className="pb-1">
      <div className="flex items-center gap-1.5 px-4 pb-0.5 pt-1 text-[11.5px] font-medium text-fw-text-muted">{icon}{title}</div>
      <ul className="m-0 list-none p-0">{group.items.map(render)}</ul>
      {group.more && group.items.length < FILES_MAX && <MoreButton id={`files-${id}`} all={false} indent={30} busy={busy} onClick={() => onMore(id)} />}
    </div>
  )
}

function FileRows({ sessionId, state, onMore, node, agent, tree, nameOf, onOpenCodeFile, onViewFile }: {
  sessionId: string
  state: ReturnType<typeof useSessionFiles>['state']
  onMore: (id: PanelFileGroupName) => void
  node: string
  agent: string | null | undefined
  tree: boolean
  nameOf: (id: string) => string
  onOpenCodeFile: OpenCodeFileHandler | undefined
  /** Shows a file at once, without the menu. */
  onViewFile?: (file: NodeFileRef) => void
}) {
  const { t } = useI18n()
  const menu = useCodeLinkMenu(onOpenCodeFile)
  const element = menu.element
  const activate: typeof menu.activate = onViewFile ? anchor => { const file = linkedFile(anchor); if (file) onViewFile(file) } : menu.activate
  const now = Date.now()
  if (!state) return muted(t('common.loading'))
  const files = state.files
  if (!files) return muted(t('sessionPanel.unavailable'))
  const empty = [files.changed, files.memory, files.sent].every(group => !group.items.length && !group.more)
  const row = (file: PanelFile, key: string, label: ReactNode, meta: string | null, target: { nodeId: string; resolvedPath: string } | null, chip?: string | null) => {
    const child = tree && file.sessionId !== sessionId ? nameOf(file.sessionId) : null
    const body = (
      <>
        <span className="flex w-full min-w-0 items-center gap-1.5 text-[13px] leading-5">
          {label}
          {chip && <span title={chip} className="inline-flex min-w-0 max-w-[7rem] shrink-[2] items-center gap-1 rounded-md border border-fw-border px-1 font-mono text-[10.5px] leading-[15px] text-fw-text dark:border-fw-border-strong"><span className="truncate">{chip}</span></span>}
          <span className="ml-auto shrink-0 pl-1 text-[11.5px] text-fw-text-subtle">{formatAge(file.lastAt, now)}</span>
        </span>
        {(meta || child) && <span className="block w-full truncate text-xs leading-[17px] text-fw-text-muted">{[meta, child].filter(Boolean).join(' · ')}</span>}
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
    return <span data-session-panel-path className={`min-w-0 truncate ${deleted ? 'line-through' : ''}`} title={path}><span className="text-fw-text-muted">{folder}</span><span className="text-fw-text-strong">{name}</span></span>
  }
  const otherNode = (nodeId: string) => normalizeNodeId(nodeId) !== node ? normalizeNodeId(nodeId) : null
  return (
    <div className="pb-1">
      {empty && muted(t('sessionPanel.noFiles'))}
      <FileGroup id="changed" busy={state.busy.changed} onMore={onMore} title={t('sessionPanel.files.changed')} icon={<FileText className="h-3.5 w-3.5" aria-hidden="true" />} group={files.changed}
        render={file => row(file, `${file.nodeId}\n${file.located ? '' : '\n'}${file.path}`, pathLabel(file.path, normalizeNodeId(file.nodeId) === normalizeNodeId(files.cwdNode)), null, file.located ? { nodeId: file.nodeId, resolvedPath: file.path } : null, otherNode(file.nodeId))} />
      <FileGroup id="memory" busy={state.busy.memory} onMore={onMore} title={t('sessionPanel.files.memory')} icon={<BookText className="h-3.5 w-3.5" aria-hidden="true" />} group={files.memory}
        render={file => row(file, `${file.agent}\n${file.path}`, <span className={`min-w-0 truncate text-fw-text-strong ${file.deleted ? 'line-through' : ''}`} title={file.fullPath || file.path}>{file.path}</span>,
          file.deleted ? t('sessionPanel.files.deleted') : null,
          file.fullPath && !file.deleted ? { nodeId: file.nodeId, resolvedPath: file.fullPath } : null, file.agent && file.agent !== agent ? file.agent : null)} />
      <FileGroup id="sent" busy={state.busy.sent} onMore={onMore} title={t('sessionPanel.files.sent')} icon={<Send className="h-3.5 w-3.5" aria-hidden="true" />} group={files.sent}
        render={file => row(file, file.path, <span className="min-w-0 truncate text-fw-text-strong" title={file.path}>{file.name || file.path}</span>,
          null, { nodeId: file.nodeId, resolvedPath: file.path })} />
      {!files.complete && <div className="px-4 pt-1 text-xs text-fw-text-subtle">{t('sessionPanel.files.indexing')}</div>}
      {element}
    </div>
  )
}

/** The status line of a child row: the Sidebar's Detailed row status, else the card state. */
function ChildStatus({ id, session, state, now }: { id: string; session: SubtreeSession; state: ProgressState; now: number }) {
  const { t } = useI18n()
  // A finished row's wait is one too old to count: the row reads like any idle Session's.
  const runtime = session.runtimeState
  const shown = runtime?.state === 'waiting' && (state === 'done' || state === 'stopped')
    ? { ...session, runtimeState: { ...runtime, state: 'idle' as const, waiting: undefined } } : session
  const status = resolveDetailedRowStatus(shown, now)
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
function ChildRows({ subtree, memory, onOpen }: { subtree: TopicSubtree; memory: SessionPanelMemory; onOpen: (session: SubtreeSession) => void }) {
  const { t } = useI18n()
  const [preference, update] = useSessionPanelPreference()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const [activeShown, setActiveShown] = useShown(memory, 'children-active')
  const [finishedShown, setFinishedShown] = useShown(memory, 'children-finished')
  // Pages read after the first one, which the subtree read keeps current.
  const windowKey = useMemo(() => subtree.sessions.slice(0, subtree.listed).map(session => session.id).sort().join('\n'), [subtree.sessions, subtree.listed])
  const later = useLaterPages<SubtreeSession>(memory.later, 'children', windowKey, subtree.listed, offset =>
    fetchTopicSubtree(subtree.sessionId, undefined, offset).then(page => ({ rows: page.sessions, more: page.truncated })))
  const loaded = useMemo(() => {
    const seen = new Set(subtree.sessions.map(session => session.id))
    return [...subtree.sessions, ...later.rows.filter(session => !seen.has(session.id))]
  }, [subtree.sessions, later.rows])
  const { rows, active, finished } = useMemo(() => sessionPanelChildRows(subtree.sessionId, loaded, activeShown), [subtree.sessionId, loaded, activeShown])
  const rootNode = normalizeNodeId(subtree.root?.currentNode)
  // Every descendant is either active or finished, and the subtree read returns the active ones.
  const finishedTotal = Math.max(finished.length, subtree.total - Math.max(active, subtree.activeTotal))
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
      {active > activeShown && <MoreButton id="children-active" all count={active} indent={38} onClick={() => setActiveShown(Infinity)} />}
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

function BriefSection({ id, stamp, memory, open, ...actions }: BriefActions & { id: string; stamp: BriefStamp; memory: SessionPanelMemory; open: () => void }) {
  const { t } = useI18n()
  const brief = useBriefDocument(id, stamp, false, memory)
  const unread = useBriefUnread(id, brief)
  if (!brief || !hasBrief(brief)) return null
  return <Section id="brief" title={t('sessionPanel.brief')} count={null} unread={unread} action={<>
    <BriefAge time={brief.updatedAt} />
    <button type="button" data-brief-open-pane onClick={open} aria-label={t('sessionPanel.brief.openPane')} data-tooltip className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-fw-sm text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"><Maximize2 size={14} /></button>
  </>}>
    <BriefBody id={id} brief={brief} compact {...actions} />
  </Section>
}

function PreviewSection({ node, revision, memory }: { node: WebUiNodeTarget; revision: number; memory: SessionPanelMemory }) {
  const { t } = useI18n()
  const [preference] = useSessionPanelPreference()
  const ports = useNodePorts(node.id, {
    enabled: !isSectionCollapsed(preference, 'previews'), revision,
    initial: memory.ports?.node === node.id ? memory.ports.data : null,
    onData: data => { memory.ports = { node: node.id, data } },
  })
  return <Section id="previews" title={t('previews.webPages')} count={null} action={<>
    <span className="inline-flex min-w-0 max-w-[9rem] items-center gap-1 text-fw-small text-fw-text-muted" title={node.displayName}><Server size={12} aria-hidden="true" className="shrink-0" /><span className="truncate">{node.displayName}</span></span>
    <button type="button" onClick={() => void ports.reload()} disabled={ports.loading} aria-label={t('previews.refresh')} data-tooltip={t('common.refresh')} className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-fw-sm text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"><RefreshCw size={13} aria-hidden="true" className={ports.loading ? 'animate-spin' : ''} /></button>
  </>}>
    <NodePagePorts ports={ports} />
  </Section>
}

export interface SessionPanelProps {
  /** The Session's brief, null for none; undefined until its Chat knows. */
  brief?: BriefStamp | null
  /** The Chat's own ways to open a brief, Task, message or file. */
  actions: BriefActions & { openPane: () => void }
  cwd?: string | null
  /** The Chat's Session (its canonical ID). */
  sessionId: string
  title: string
  /** The Session's Node and Agent, for marking files elsewhere. */
  currentNode?: string | null
  agent?: string | null
  sendKeyMode: SendKeyMode
  onOpenSession: (sessionId: string) => void
  /** A Session by ID or alias: its canonical ID and name, for Task owners. */
  resolveSession: (id: string) => { id: string; displayName?: string } | undefined
  /** A section to scroll to; a new object asks again. */
  reveal?: { section: SessionPanelSection }
  /** Something of this Chat's own conversation is being shown: a floating panel uncovers it. */
  onRevealChat: () => void
  /** The phone's sheet: child Sessions, Tasks and files only, a file opening at once. */
  phone?: { subtree: ReturnType<typeof useSessionSubtree>; onViewFile: (file: NodeFileRef) => void; onOpenTask: (taskId: string) => void }
}

function SessionPanel({ sessionId, title, currentNode, agent, brief: currentBrief, cwd, actions, sendKeyMode, onOpenSession, resolveSession, reveal, onRevealChat, phone }: SessionPanelProps) {
  const [preference, updatePreference] = useSessionPanelPreference()
  const { t } = useI18n()
  // Lists, brief and scroll position as this page last showed them, while they are read again.
  const [remembered] = useState(() => sessionPanelMemory(sessionId))
  const ownSubtree = useSessionSubtree(phone ? null : sessionId, phone ? undefined : remembered)
  const { subtree, reload } = phone?.subtree ?? ownSubtree
  const brief = currentBrief === undefined ? remembered.briefStamp : currentBrief
  useEffect(() => { remembered.briefStamp = brief ?? undefined }, [remembered, brief])
  const bodyRef = useRef<HTMLDivElement>(null)
  // In the phone's sheet the sheet's content scrolls. Lists that are read again may be shorter at
  // first, so the position waits for them, until the user scrolls.
  const inSheet = !!phone
  useLayoutEffect(() => {
    const body = bodyRef.current, scroller = inSheet ? body?.closest<HTMLElement>('[data-bottom-sheet-content]') : null
    if (!body || !scroller) return
    let wanted = remembered.scrollTop
    const restore = () => {
      if (!wanted) return
      scroller.scrollTop = wanted
      if (scroller.scrollTop >= wanted - 1) wanted = 0
    }
    const record = () => { if (!wanted) remembered.scrollTop = scroller.scrollTop }
    const release = () => { wanted = 0 }
    restore()
    const grown = new ResizeObserver(restore)
    grown.observe(body)
    scroller.addEventListener('scroll', record)
    scroller.addEventListener('pointerdown', release)
    scroller.addEventListener('wheel', release, { passive: true })
    return () => {
      grown.disconnect()
      scroller.removeEventListener('scroll', record)
      scroller.removeEventListener('pointerdown', release)
      scroller.removeEventListener('wheel', release)
    }
  }, [inSheet, remembered])
  useLayoutEffect(() => {
    const top = remembered.scrollTop
    if (!top || inSheet) return
    const restore = () => { if (bodyRef.current) bodyRef.current.scrollTop = top }
    restore()
    // Sections that measure themselves (a clipped brief) have settled by the first frame.
    const frame = window.requestAnimationFrame(restore)
    return () => window.cancelAnimationFrame(frame)
  }, [inSheet, remembered])
  // After the scroll position above is back, and once more when the lists above it have loaded.
  const revealed = useRef<typeof reveal>()
  const loaded = !!subtree
  useEffect(() => {
    if (!reveal || revealed.current === reveal) return
    if (loaded) revealed.current = reveal
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current, section = body?.querySelector(`[data-session-panel-section="${reveal.section}"]`)
      if (body && section) body.scrollTop += section.getBoundingClientRect().top - body.getBoundingClientRect().top
    })
    return () => window.cancelAnimationFrame(frame)
  }, [reveal, loaded])
  const { onOpenTask, onOpenMessage, onOpenCodeFile, onOpenCodeCommit } = actions
  const [memory, setMemory] = useState<CardMemory>(() => loadCardMemory(sessionId))
  useEffect(() => setMemory(loadCardMemory(sessionId)), [sessionId])
  const sessions = subtree?.sessions
  const nameOf = useCallback((id: string) => sessionName(sessions?.find(session => session.id === id), id), [sessions])
  // The subtree's other Sessions; this Session's own requests stay in its Chat's dock.
  const feedback = useApprovalDock(sessionId, 'panel')
  const [ruleOpen, setRuleOpen] = useState(false)
  const items = useMemo<DockItem[]>(() => topicDockItems([], subtree, '', reload).map(item => {
    const group = subtree?.requests.find(entry => entry.sessionId === item.sessionId)
    return { ...item, ownerLabel: group?.displayName?.trim() || nameOf(item.sessionId) }
  }), [subtree, reload, nameOf])
  const own = subtree?.requests.find(group => group.sessionId === subtree.sessionId)
  const ownCount = (own?.questions.length ?? 0) + (own?.approvals.length ?? 0)
  const waiting = useMemo(() => new Set(subtree?.requests.filter(group => group.questions.length + group.approvals.length > 0).map(group => group.sessionId)), [subtree])
  const ownFirst = own?.approvals[0]?.id ?? own?.questions[0]?.id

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
  // Each list shows a few items until its own control reveals more, kept per Session.
  const { state: tasks, busy: tasksBusy, loadMore: moreTasks } = useSessionTasks(sessionId, turnsEnded, SESSION_PANEL_SHOWN, remembered)
  const { state: files, more: moreFiles } = useSessionFiles(sessionId, preference.filesTree, filesChange, remembered)

  // The Session's Node is unknown until its brief is; a Session without a recorded Node runs on master.
  const previewNode = usePreviewNode(phone ? null : currentBrief === undefined ? remembered.ports?.node : currentNode === undefined ? 'master' : currentNode)

  const openChild = (session: SubtreeSession) => {
    const next = { ...memory, opened: { ...memory.opened, [session.id]: session.lastMessageTime ?? Date.now() } }
    setMemory(next)
    storeCardMemory(sessionId, next)
    onOpenSession(session.id)
  }

  const noFiles = files?.files && [files.files.changed, files.files.memory, files.files.sent].every(group => !group.items.length && !group.more)
  if (phone && subtree && !subtree.total && tasks && !tasks.failed && !tasks.total && noFiles && !preference.filesTree) {
    return <p data-session-panel={sessionId} data-session-panel-empty className="px-5 py-8 text-center text-fw-ui text-fw-text-muted">{t('sessionPanel.empty')}</p>
  }

  return (
    <aside data-session-panel={sessionId} aria-label={t('sessionPanel.label', { name: title })} tabIndex={-1} className="h-full min-h-0 w-full bg-fw-surface focus:outline-none">
      <div ref={bodyRef} className={`py-1 ${phone ? '' : 'h-full overflow-y-auto overscroll-contain'}`} data-session-panel-body onScroll={phone ? undefined : event => { remembered.scrollTop = event.currentTarget.scrollTop }}>
        {feedback.notice}
        {!phone && (items.length > 0 || ownCount > 0 || ruleOpen) && (
          <Section id="requests" title={t('sessionPanel.requests')} count={items.length + ownCount}>
            <div className="px-2 pb-1">
              {ownCount > 0 && ownFirst && (
                <div data-session-panel-own-requests className="mb-1.5 flex min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-xs text-fw-text">
                  <MessageCircleQuestion className="h-3.5 w-3.5 shrink-0 text-fw-warning" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{t('sessionPanel.ownRequests', { count: ownCount })}</span>
                  <button type="button" onClick={() => { requestSessionDock(sessionId, ownFirst); onRevealChat() }}
                    className="shrink-0 rounded-md px-2 py-0.5 font-medium text-fw-accent hover:bg-fw-hover">{t('sessionPanel.showInDock')}</button>
                </div>
              )}
              <QuestionDockView approvalDock={feedback} onRuleOpenChange={setRuleOpen} items={items} resetKey={sessionId} sendKeyMode={sendKeyMode} tabLimit={SESSION_PANEL_SHOWN} uncapped />
            </div>
          </Section>
        )}
        {brief && !phone && <BriefSection id={sessionId} stamp={brief} memory={remembered} open={actions.openPane} currentNode={currentNode} cwd={cwd} onOpenCodeCommit={onOpenCodeCommit} onOpenCodeFile={onOpenCodeFile} onOpenTask={onOpenTask}
          onOpenMessage={onOpenMessage && ((id, seq, ref) => { onOpenMessage(id, seq, ref); if (id === sessionId) onRevealChat() })} />}
        <Section id="children" title={t('sessionPanel.children')} count={subtree ? subtree.total : 0}>
          {subtree ? <ChildRows subtree={subtree} memory={remembered} onOpen={openChild} /> : muted(t('common.loading'))}
        </Section>
        <Section id="tasks" title={t('sessionPanel.tasks')} count={tasks && !tasks.failed ? tasks.total : null}>
          <TaskRows sessionId={sessionId} state={tasks} busy={tasksBusy} waiting={waiting} resolveSession={resolveSession} onOpen={task => (phone?.onOpenTask ?? onOpenTask)?.(task.id)} onMore={() => { void moreTasks(SESSION_PANEL_STEP) }} />
        </Section>
        <Section id="files" title={t('sessionPanel.files')} count={null}
          action={<label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11.5px] text-fw-text-muted hover:text-fw-text-strong">
            <input type="checkbox" data-session-panel-files-tree checked={preference.filesTree} onChange={event => updatePreference({ filesTree: event.target.checked })} className="h-3.5 w-3.5" />
            {t('sessionPanel.files.includeChildren')}
          </label>}>
          <FileRows sessionId={sessionId} state={files} onMore={moreFiles} node={normalizeNodeId(currentNode)} agent={agent} tree={preference.filesTree} nameOf={nameOf} onOpenCodeFile={onOpenCodeFile} onViewFile={phone?.onViewFile} />
        </Section>
        {previewNode && <PreviewSection key={previewNode.id} node={previewNode} revision={turnsEnded} memory={remembered} />}
      </div>
    </aside>
  )
}

export default memo(SessionPanel)
