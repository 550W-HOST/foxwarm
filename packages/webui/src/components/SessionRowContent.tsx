import { Fragment, type ReactNode } from 'react'
import { Archive, GitBranch, MessageCircleQuestion, Server, ShieldAlert } from 'lucide-react'
import type { Session } from './SessionListCore'
import RuntimeBusySpinner from './RuntimeBusySpinner'
import { getSessionRuntimeActivity, getSessionRuntimeStateName, getSessionRuntimeSummary, getSessionRuntimeTone } from '../sessionRuntimeState'
import { getResolvedSessionNodeId } from '../sessionNode'
import { getSessionQuestionAttention, questionAttentionLabel } from '../sessionQuestions'
import { formatActivityTime as activityTime } from '../activityTime'
import { formatUsdCost, formatUsdCostCompact } from '../usageCost'
import {
  DEFAULT_SESSION_LIST_DETAILED_FIELDS,
  SESSION_LIST_DETAILED_FIELDS,
  formatRunningCommandsLabel,
  getDetailedRowModelKey,
  resolveDetailedRowStatus,
  type SessionListDetailedField,
  type SessionListDetailedFields,
} from '../sessionListFields'

const getToneClass = (tone: 'accent' | 'special' | 'warning' | 'danger' | 'muted'): string =>
  tone === 'muted' ? 'text-fw-text-muted' : `text-fw-${tone}`

const getRuntimeBadgeTone = (session: Session): string => getToneClass(getSessionRuntimeTone(session))

const RuntimeActivityIndicator = ({ state }: { state: string }) => state === 'waiting'
  ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fw-warning dark:bg-fw-warning" />
  : state === 'llm-failed'
    ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fw-danger" />
    : <RuntimeBusySpinner />

export interface SessionRowContentProps {
  session: Session
  title: string
  compact: boolean
  /** The Agent tag the row names, or null. */
  agentTag: string | null
  paddingLeft: string
  displayId: string
  /** Real row only: the compact row's disclosure or its placeholder. */
  leading?: ReactNode
  /** Real row only: the child-sessions disclosure of the detailed row. */
  disclosure?: ReactNode
  /** Browser-local field selection for Detailed rows. */
  detailedFields?: SessionListDetailedFields
  /** Reference timestamp for relative activity and running duration formatting. */
  now?: number
  /** Known child count for non-interactive drag-preview rendering. */
  childTotal?: number | null
  /** Disclosure expansion state for non-interactive drag-preview rendering. */
  isExpanded?: boolean
  unread?: boolean
  descendantBusyCount?: number
  mobileList?: boolean
  /** The drag overlay: the same content without the test and automation hooks of a real row. */
  preview?: boolean
}

/**
 * The title, Agent tag and status markers of a Session row, shared by the sidebar row and its drag
 * overlay. Menus, disclosure, hover actions and selection stay with the real row.
 */
export default function SessionRowContent({
  session,
  title,
  compact,
  agentTag,
  paddingLeft,
  displayId,
  leading,
  disclosure,
  detailedFields = DEFAULT_SESSION_LIST_DETAILED_FIELDS,
  now,
  childTotal,
  isExpanded = false,
  unread = false,
  descendantBusyCount = 0,
  mobileList = false,
  preview = false,
}: SessionRowContentProps) {
  const hook = (name: string, value: string | true = true) => preview ? {} : { [name]: value }
  const runtimeStateName = getSessionRuntimeStateName(session)
  const showRuntimeBadge = session.runtimeState ? runtimeStateName !== 'idle' || !!session.runtimeState.compaction : !!session.busy
  const resolvedNodeId = getResolvedSessionNodeId(session)
  // The owner's live activity names what the Session is doing; the runtime summary keeps the
  // operation, tool and Node, and is the only text for states with their own labels.
  const runtimeSummary = getSessionRuntimeSummary(session)
  const runtimeActivity = getSessionRuntimeActivity(session)
  const runtimeNote = session.runtimeState?.note ? ` · ${session.runtimeState.note}` : ''

  // The title truncates first; the tag keeps up to 45% of the row so the Agent stays readable.
  const agentTagBadge = agentTag && (
    <span
      {...hook('data-session-agent-tag', agentTag)}
      title={`Agent: ${agentTag}`}
      className="max-w-[45%] shrink-0 truncate rounded bg-fw-neutral-surface px-1.5 py-0.5 text-[10px] font-normal leading-none text-fw-text-muted"
    >
      {agentTag}
    </span>
  )

  const questionAttention = getSessionQuestionAttention(session)
  const questionLabel = questionAttentionLabel(questionAttention, session.questions?.open, session.questions?.approvals)
  const questionBadge = questionAttention && (
    <span role="img" aria-label={questionLabel} title={questionLabel} {...hook('data-session-question', questionAttention)}
      className={`inline-flex shrink-0 items-center justify-center ${questionAttention === 'waiting' ? 'h-5 w-5 rounded-full bg-fw-warning-surface text-fw-warning ring-1 ring-fw-warning-border dark:bg-fw-warning-surface-strong/30' : 'h-3.5 w-3.5 text-fw-accent'}`}>
      {(session.questions?.approvals ?? 0) > 0
        ? <ShieldAlert className="h-3.5 w-3.5" strokeWidth={2.25} aria-hidden="true" />
        : <MessageCircleQuestion className="h-3.5 w-3.5" strokeWidth={questionAttention === 'waiting' ? 2.25 : 1.75} aria-hidden="true" />}
    </span>
  )

  const nodeBadge = resolvedNodeId !== 'master' && (
    <span
      role="img"
      aria-label={`Node: ${resolvedNodeId}`}
      title={`Node: ${resolvedNodeId}`}
      {...hook('data-session-node', resolvedNodeId)}
      className="inline-flex shrink-0 items-center justify-center text-fw-text-muted opacity-60"
    >
      <Server className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
    </span>
  )

  if (compact) {
    return (
      <div className="flex flex-1 min-w-0 items-center gap-1.5 py-1 pr-2 min-h-10" style={{ paddingLeft }}>
        {leading}
        <span className={"min-w-0 flex-1 truncate text-sm font-medium text-fw-text-strong"} title={`${title} · ${session.id}`} {...hook('data-session-title')}>
          {title}{session.runtime === 'claude-code' && <span className="ml-1 text-xs font-normal text-fw-text-muted">Claude Code</span>}
          {mobileList && activityTime(session.lastMessageTime) && <span className="mt-0.5 block truncate text-xs font-normal text-fw-text-muted">{session.agent ? `${session.agent} · ` : ''}{activityTime(session.lastMessageTime)}</span>}
        </span>
        {agentTagBadge}
        {questionBadge}
        {session.archived && <Archive className="h-3 w-3 shrink-0 text-fw-text-muted" aria-label="Archived session" />}
        {unread && (
          <span className="h-2 w-2 shrink-0 rounded-full bg-fw-accent" role="img" aria-label="Unread idle completion" title="Unread idle completion" />
        )}
        {nodeBadge}
        {descendantBusyCount > 0 && (
          <span role="img" aria-label="Active descendant sessions" title={`${descendantBusyCount} active descendant ${descendantBusyCount === 1 ? 'session' : 'sessions'}`} className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-fw-accent" {...hook('data-descendant-activity')}>
            <GitBranch className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
          </span>
        )}
        {showRuntimeBadge && (
          <span
            role="img"
            aria-label={`Status: ${runtimeSummary}${runtimeActivity ? ` · ${runtimeActivity}` : ''}`}
            title={`${runtimeSummary}${runtimeActivity ? ` · ${runtimeActivity}` : ''}${runtimeNote}`}
            {...hook('data-session-status', runtimeStateName)}
            className={`session-compact-status ${getRuntimeBadgeTone(session)}`}
          >
            <RuntimeActivityIndicator state={runtimeStateName} />
          </span>
        )}
      </div>
    )
  }

  const lastActivityLabel = activityTime(session.lastMessageTime)
  const detailedStatus = resolveDetailedRowStatus(session, now)
  const modelKey = getDetailedRowModelKey(session)
  const cwd = session.cwd?.trim() || null
  const cost = typeof session.tokenUsage?.cost === 'number' ? session.tokenUsage.cost : null
  const runningCommandsLabel = formatRunningCommandsLabel(session.runningExecs)

  const childrenPreview = preview && typeof childTotal === 'number' && childTotal > 0 ? (
    <span>
      <svg className="mr-0.5 inline-block h-3.5 w-3.5 align-[-0.1875em]" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        {isExpanded
          ? <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
          : <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />}
      </svg>
      <span>{childTotal} {childTotal === 1 ? 'child' : 'children'}</span>
      {descendantBusyCount > 0 && (
        <>
          <span className="mx-1 opacity-60">·</span>
          <span className="text-fw-accent dark:text-fw-accent">{descendantBusyCount} active</span>
        </>
      )}
    </span>
  ) : null

  const fieldItems: Array<{ key: SessionListDetailedField; node: ReactNode }> = []
  for (const field of SESSION_LIST_DETAILED_FIELDS) {
    if (!detailedFields[field]) continue
    if (field === 'model' && modelKey) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'model')} title={`Model: ${modelKey}`}>{modelKey}</span>,
      })
    } else if (field === 'node' && (session.currentNode !== null || session.runtimeState?.tool?.executionNode)) {
      fieldItems.push({
        key: field,
        node: (
          <span
            {...hook('data-session-field', 'node')}
            {...hook('data-session-node', resolvedNodeId)}
            aria-label={`Node: ${resolvedNodeId}`}
            title={`Node: ${resolvedNodeId}`}
          >
            {resolvedNodeId}
          </span>
        ),
      })
    } else if (field === 'cwd' && cwd) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'cwd')} className="font-mono" title={`Working directory: ${cwd}`}>{cwd}</span>,
      })
    } else if (field === 'cost' && cost !== null) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'cost')} className="tabular-nums" title={`Estimated cost: ${formatUsdCost(cost)}`}>{formatUsdCostCompact(cost)}</span>,
      })
    } else if (field === 'runningExecs' && runningCommandsLabel) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'runningExecs')}>{runningCommandsLabel}</span>,
      })
    } else if (field === 'children') {
      const childControl = preview ? childrenPreview : disclosure
      if (childControl) {
        fieldItems.push({
          key: field,
          node: <span {...hook('data-session-field', 'children')}>{childControl}</span>,
        })
      }
    } else if (field === 'sessionId') {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'sessionId')} className="font-mono" title={`Session ID: ${session.id}`}>{session.id}</span>,
      })
    }
  }

  return (
    <div className="flex flex-1 min-w-0 items-start py-3 pr-2" style={{ paddingLeft }}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-fw-text-strong">
          <span className="min-w-0 flex-1 truncate" title={`${title} · ${displayId}`} {...hook('data-session-title')}>
            {title}{session.runtime === 'claude-code' && <span className="ml-1 text-xs font-normal text-fw-text-muted">Claude Code</span>}
            {unread && (
              <span className="ml-1.5 inline-flex items-center align-middle">
                <span className="h-2 w-2 rounded-full bg-fw-accent" aria-hidden="true" />
                <span className="sr-only">Unread idle completion</span>
              </span>
            )}
            {session.archived && (
              <span className="ml-2 text-xs text-fw-text-muted">[Archived]</span>
            )}
          </span>
          {questionBadge}
          {agentTagBadge}
          {lastActivityLabel && (
            <span
              {...hook('data-session-activity-time')}
              className="shrink-0 text-[11px] font-normal tabular-nums text-fw-text-muted"
              title={new Date(session.lastMessageTime).toLocaleString()}
            >
              {lastActivityLabel}
            </span>
          )}
        </div>
        {detailedStatus && (
          <div
            {...hook('data-session-status-line', detailedStatus.kind)}
            className="mt-0.5 flex min-w-0 items-center gap-1 text-xs leading-4"
          >
            {detailedStatus.kind === 'question-waiting' && (
              <span
                className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-fw-warning"
                title={detailedStatus.title}
                {...hook('data-session-runtime-summary')}
              >
                <RuntimeActivityIndicator state="waiting" />
                <span className="min-w-0 truncate">{detailedStatus.label}</span>
              </span>
            )}
            {detailedStatus.kind === 'llm-failed' && (
              <span
                className="inline-flex min-w-0 max-w-full items-center gap-1.5 text-fw-danger"
                title={detailedStatus.title}
                {...hook('data-session-runtime-summary')}
              >
                <RuntimeActivityIndicator state="llm-failed" />
                <span className="min-w-0 truncate">{detailedStatus.label}</span>
              </span>
            )}
            {detailedStatus.kind === 'runtime' && (
              <>
                <span
                  className={`inline-flex min-w-0 items-center gap-1 ${getToneClass(detailedStatus.tone)}`}
                  title={detailedStatus.title}
                  {...hook('data-session-runtime-summary')}
                >
                  <RuntimeActivityIndicator state={detailedStatus.state} />
                  <span className="min-w-0 truncate" {...(detailedStatus.isActivity ? hook('data-session-activity') : {})}>
                    {detailedStatus.label}
                  </span>
                </span>
                {detailedStatus.elapsed && (
                  <>
                    <span aria-hidden="true" className="shrink-0 text-fw-text-muted opacity-60">·</span>
                    <span className="shrink-0 tabular-nums text-fw-text-muted" {...hook('data-session-elapsed')}>
                      {detailedStatus.elapsed}
                    </span>
                  </>
                )}
                {detailedStatus.queued > 0 && (
                  <>
                    <span aria-hidden="true" className="shrink-0 text-fw-text-muted opacity-60">·</span>
                    <span className="shrink-0 text-fw-text-muted" {...hook('data-session-queued')}>
                      {detailedStatus.queued} queued
                    </span>
                  </>
                )}
              </>
            )}
            {detailedStatus.kind === 'queued' && (
              <span className="min-w-0 truncate text-fw-warning" {...hook('data-session-queued')}>
                {detailedStatus.label}
              </span>
            )}
            {detailedStatus.kind === 'excerpt' && (
              <span
                className="min-w-0 truncate text-fw-text-muted"
                title={detailedStatus.text}
                {...hook('data-session-reply-excerpt')}
              >
                {detailedStatus.text}
              </span>
            )}
          </div>
        )}
        {fieldItems.length > 0 && (
          <div
            {...hook('data-session-fields')}
            className="mt-0.5 min-w-0 truncate text-xs leading-5 text-fw-text-muted"
          >
            {fieldItems.map((item, index) => (
              <Fragment key={item.key}>
                {index > 0 && <span aria-hidden="true" className="mx-1 opacity-60">·</span>}
                {item.node}
              </Fragment>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
