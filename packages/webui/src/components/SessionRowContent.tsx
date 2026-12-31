import { externalRuntimeLabel } from '../agentCreation'
import { Fragment, type ReactNode } from 'react'
import { Archive, GitBranch, MessageCircleQuestion, Server, ShieldAlert } from 'lucide-react'
import type { Session } from './SessionListCore'
import RuntimeBusySpinner from './RuntimeBusySpinner'
import WaitReasonText from './WaitReasonText'
import { getSessionRuntimeActivity, getSessionRuntimeStateName, getSessionRuntimeSummary, getSessionRuntimeTone, getSessionWaitReason } from '../sessionRuntimeState'
import { getSessionPlacementNodeId, getToolPlacementNodeId } from '../sessionNode'
import { useMasterNodeOffered } from '../masterNode'
import { getSessionQuestionAttention, questionAttentionLabel } from '../sessionQuestions'
import { formatDateTime, formatRelativeTime } from '../i18n'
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
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'

const getToneClass = (tone: 'accent' | 'special' | 'warning' | 'danger' | 'muted'): string =>
  tone === 'muted' ? 'text-fw-text-muted' : `text-fw-${tone}`

const getRuntimeBadgeTone = (session: Session): string => getToneClass(getSessionRuntimeTone(session))

const RuntimeActivityIndicator = ({ state }: { state: string }) => state === 'waiting'
  ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fw-warning dark:bg-fw-warning" />
  : state === 'llm-failed'
    ? <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-fw-danger" />
    : <RuntimeBusySpinner />

const ChildrenChevron = ({ expanded }: { expanded: boolean }) => (
  <svg className="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    {expanded
      ? <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
      : <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />}
  </svg>
)

type ChildrenPlacement = 'fields' | 'status' | 'title'

/**
 * The Detailed row's children disclosure: the chevron, followed by `N children · K active` when the
 * Children field is on. The chevron direction alone shows expansion; keyboard focus draws an inset
 * ring so the truncating line can't clip it.
 */
function DetailedChildrenToggle({ total, expanded, activeCount, labelled, placement, onToggle, preview }: {
  total: number
  expanded: boolean
  activeCount: number
  labelled: boolean
  placement: ChildrenPlacement
  onToggle?: () => void
  preview: boolean
}) {
  const { t } = useI18n()
  const action = expanded ? t('sessionRow.hideChildren') : t('sessionRow.showChildren', { count: total })
  const title = activeCount > 0 ? `${action} · ${t('sessionList.children.active', { count: activeCount })}` : action
  const content = (
    <>
      <ChildrenChevron expanded={expanded} />
      {labelled && (
        <span className="min-w-0 truncate">
          {t('sessionList.children.count', { count: total })}
          {activeCount > 0 && (
            <>
              <span aria-hidden="true" className="mx-1 opacity-60">·</span>
              <span className="text-fw-accent dark:text-fw-accent">{t('sessionList.children.active', { count: activeCount })}</span>
            </>
          )}
        </span>
      )}
    </>
  )
  // The title-line slot centres a wider target on the 16px column; inline placements pull the
  // control's padding into the line's start so the chevron lines up with the title.
  const shape = placement === 'title'
    ? 'h-5 w-5 justify-center'
    : labelled ? '-ml-1 max-w-full gap-0.5 pl-0.5 pr-1 align-top' : `-ml-1 px-0.5 align-top ${placement === 'fields' ? 'mr-0.5' : ''}`
  const className = `session-children-toggle inline-flex shrink-0 items-center rounded text-fw-text-muted ${shape}`
  if (preview || !onToggle) {
    return <span className={className}>{content}</span>
  }
  return (
    <button
      type="button"
      data-session-children={placement}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      // Inherit the line's type: some themes size buttons separately.
      style={{ fontSize: 'inherit', lineHeight: 'inherit' }}
      className={`${className} text-left hover:bg-fw-text-strong/10 hover:text-fw-text-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring`}
      {...tooltip({ name: title, describe: true })}
      aria-label={labelled ? undefined : action}
      aria-expanded={expanded}
    >
      {content}
    </button>
  )
}

export interface SessionRowAgentTag {
  id: string
  /** The Agent's display name, else its ID. */
  label: string
}

export interface SessionRowContentProps {
  session: Session
  title: string
  compact: boolean
  /** The Agent the row's tag names (its ID and shown name), or null. */
  agentTag: SessionRowAgentTag | null
  /** Mobile list: the shown name of the row's Agent. */
  agentName?: string
  paddingLeft: string
  displayId: string
  /** Real row only: the compact row's disclosure or its placeholder. */
  leading?: ReactNode
  /** Real row only: expands or collapses the Detailed row's children. */
  onToggleChildren?: () => void
  /** Detailed rows: the list can show trees, so rows without children keep the title-line chevron slot when that is where chevrons go. */
  disclosureColumn?: boolean
  /** Browser-local field selection for Detailed rows. */
  detailedFields?: SessionListDetailedFields
  /** Reference timestamp for relative activity and running duration formatting. */
  now?: number
  /** Known child count when the row can expand its children; null or absent when it cannot. */
  childTotal?: number | null
  /** Whether the row's children are expanded. */
  isExpanded?: boolean
  /** A result the user hasn't seen, shown when nothing more pressing is. */
  newResult?: boolean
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
  agentName,
  paddingLeft,
  displayId,
  leading,
  onToggleChildren,
  disclosureColumn = false,
  detailedFields = DEFAULT_SESSION_LIST_DETAILED_FIELDS,
  now,
  childTotal,
  isExpanded = false,
  newResult = false,
  descendantBusyCount = 0,
  mobileList = false,
  preview = false,
}: SessionRowContentProps) {
  const { t } = useI18n()
  const hook = (name: string, value: string | true = true) => preview ? {} : { [name]: value }
  const runtimeStateName = getSessionRuntimeStateName(session)
  const showRuntimeBadge = session.runtimeState ? runtimeStateName !== 'idle' || !!session.runtimeState.compaction : !!session.busy
  const masterOffered = useMasterNodeOffered()
  const resolvedNodeId = getSessionPlacementNodeId(session, masterOffered)
  // The owner's live activity names what the Session is doing, and a wait's stated reason what it
  // waits for; the runtime summary keeps the operation, tool, Node or wait kind, and is the only
  // text for states with their own labels.
  const runtimeSummary = getSessionRuntimeSummary(session)
  const runtimeCaption = getSessionRuntimeActivity(session) ?? getSessionWaitReason(session)
  const runtimeNote = session.runtimeState?.note ? ` · ${session.runtimeState.note}` : ''

  // The title truncates first; the tag keeps up to 45% of the row so the Agent stays readable.
  const agentTagBadge = agentTag && (
    <span
      {...hook('data-session-agent-tag', agentTag.id)}
      title={agentTag.label === agentTag.id ? t('common.agentLabel', { agent: agentTag.id }) : t('common.agentNamedLabel', { name: agentTag.label, agent: agentTag.id })}
      className="max-w-[45%] shrink-0 truncate rounded bg-fw-neutral-surface px-1.5 py-0.5 text-[10px] font-normal leading-none text-fw-text-muted"
    >
      {agentTag.label}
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

  // A question or approval waiting for the user already says that the Session waits.
  const showCompactStatus = showRuntimeBadge && questionAttention !== 'waiting'

  const nodeBadge = resolvedNodeId && resolvedNodeId !== 'master' && (
    <span
      role="img"
      aria-label={t('common.nodeLabel', { node: resolvedNodeId })}
      title={t('common.nodeLabel', { node: resolvedNodeId })}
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
          {title}{externalRuntimeLabel(session) && <span className="ml-1 text-xs font-normal text-fw-text-muted">{externalRuntimeLabel(session)}</span>}
          {mobileList && formatRelativeTime(session.lastMessageTime) && <span className="mt-0.5 block truncate text-xs font-normal text-fw-text-muted">{newResult && <span className="font-medium text-fw-accent">{t('sessionRow.newResult')} · </span>}{session.agent && (agentName || session.agent) !== title ? `${agentName || session.agent} · ` : ''}{formatRelativeTime(session.lastMessageTime)}</span>}
        </span>
        {agentTagBadge}
        {questionBadge}
        {session.archived && <Archive className="h-3 w-3 shrink-0 text-fw-text-muted" aria-label={t('sessionRow.archived')} />}
        {newResult && (
          <span className="h-2 w-2 shrink-0 rounded-full bg-fw-accent" role="img" aria-label={t('sessionRow.newResult')} title={t('sessionRow.newResult')} />
        )}
        {nodeBadge}
        {descendantBusyCount > 0 && (
          <span role="img" aria-label={t('sessionRow.activeDescendants')} title={t('sessionRow.activeDescendantCount', { count: descendantBusyCount })} className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-fw-accent" {...hook('data-descendant-activity')}>
            <GitBranch className="h-3.5 w-3.5" strokeWidth={1.5} aria-hidden="true" />
          </span>
        )}
        {showCompactStatus && (
          <span
            role="img"
            aria-label={t('sessionRow.status', { status: `${runtimeSummary}${runtimeCaption ? ` · ${runtimeCaption}` : ''}` })}
            title={`${runtimeSummary}${runtimeCaption ? ` · ${runtimeCaption}` : ''}${runtimeNote}`}
            {...hook('data-session-status', runtimeStateName)}
            className={`session-compact-status ${getRuntimeBadgeTone(session)}`}
          >
            <RuntimeActivityIndicator state={runtimeStateName} />
          </span>
        )}
      </div>
    )
  }

  const lastActivityLabel = formatRelativeTime(session.lastMessageTime)
  const detailedStatus = resolveDetailedRowStatus(session, now)
  const modelKey = getDetailedRowModelKey(session)
  const cwd = session.cwd?.trim() || null
  const cost = typeof session.tokenUsage?.cost === 'number' ? session.tokenUsage.cost : null
  const runningCommandsLabel = formatRunningCommandsLabel(session.runningExecs)

  const fieldItems: Array<{ key: SessionListDetailedField; node: ReactNode }> = []
  for (const field of SESSION_LIST_DETAILED_FIELDS) {
    if (!detailedFields[field] || field === 'children') continue
    if (field === 'model' && modelKey) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'model')} title={t('sessionRow.model', { model: modelKey })}>{modelKey}</span>,
      })
    } else if (field === 'node' && resolvedNodeId && (session.currentNode !== null || getToolPlacementNodeId(session, masterOffered))) {
      fieldItems.push({
        key: field,
        node: (
          <span
            {...hook('data-session-field', 'node')}
            {...hook('data-session-node', resolvedNodeId)}
            aria-label={t('common.nodeLabel', { node: resolvedNodeId })}
            title={t('common.nodeLabel', { node: resolvedNodeId })}
          >
            {resolvedNodeId}
          </span>
        ),
      })
    } else if (field === 'cwd' && cwd) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'cwd')} className="font-mono" title={t('sessionRow.cwd', { cwd })}>{cwd}</span>,
      })
    } else if (field === 'cost' && cost !== null) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'cost')} className="tabular-nums" title={t('sessionRow.cost', { cost: formatUsdCost(cost) })}>{formatUsdCostCompact(cost)}</span>,
      })
    } else if (field === 'runningExecs' && runningCommandsLabel) {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'runningExecs')}>{runningCommandsLabel}</span>,
      })
    } else if (field === 'sessionId') {
      fieldItems.push({
        key: field,
        node: <span {...hook('data-session-field', 'sessionId')} className="font-mono" title={t('sessionRow.sessionId', { id: session.id })}>{session.id}</span>,
      })
    }
  }

  // The children control leads the Field line, otherwise the Status line, otherwise the title line.
  const hasChildren = typeof childTotal === 'number' && childTotal > 0
  const showStatusLine = detailedFields.status && !!detailedStatus
  const showFieldLine = fieldItems.length > 0 || (hasChildren && detailedFields.children)
  const childrenPlacement: ChildrenPlacement | null = !hasChildren ? null : showFieldLine ? 'fields' : showStatusLine ? 'status' : 'title'
  const childrenToggle = (placement: ChildrenPlacement) => childrenPlacement === placement && hasChildren && (
    <DetailedChildrenToggle
      total={childTotal}
      expanded={isExpanded}
      activeCount={descendantBusyCount}
      labelled={placement === 'fields' && detailedFields.children}
      placement={placement}
      onToggle={onToggleChildren}
      preview={preview}
    />
  )
  // When neither the Status line nor any field can show, chevrons sit on the title line and rows
  // without children keep the slot, so titles stay aligned.
  const titleSlot = childrenPlacement === 'title'
    || (disclosureColumn && !detailedFields.status && !SESSION_LIST_DETAILED_FIELDS.some(field => detailedFields[field]))
  // Without the Status line, the title line keeps the runtime indicator of Normal rows.
  const titleRuntimeIndicator = !detailedFields.status && showCompactStatus && (
    <span
      role="img"
      aria-label={t('sessionRow.status', { status: `${runtimeSummary}${runtimeCaption ? ` · ${runtimeCaption}` : ''}` })}
      title={`${runtimeSummary}${runtimeCaption ? ` · ${runtimeCaption}` : ''}${runtimeNote}`}
      {...hook('data-session-status', runtimeStateName)}
      className={`session-compact-status ${getRuntimeBadgeTone(session)}`}
    >
      <RuntimeActivityIndicator state={runtimeStateName} />
    </span>
  )

  return (
    <div className="session-row-detailed flex flex-1 min-w-0 items-start py-1.5 pr-2" style={{ paddingLeft }}>
      <div className="min-w-0 flex-1">
        <div className="flex h-[18px] min-w-0 items-center gap-1.5 text-sm font-medium leading-[18px] text-fw-text-strong">
          {titleSlot && (
            <span className="inline-flex w-4 shrink-0 items-center justify-center">{childrenToggle('title')}</span>
          )}
          <span className="min-w-0 flex-1 truncate" title={`${title} · ${displayId}`} {...hook('data-session-title')}>
            {title}{externalRuntimeLabel(session) && <span className="ml-1 text-xs font-normal text-fw-text-muted">{externalRuntimeLabel(session)}</span>}
            {newResult && (
              <span className="ml-1.5 inline-flex items-center align-middle">
                <span className="h-2 w-2 rounded-full bg-fw-accent" aria-hidden="true" />
                <span className="sr-only">{t('sessionRow.newResult')}</span>
              </span>
            )}
            {session.archived && (
              <span className="ml-2 text-xs text-fw-text-muted">{t('sessionRow.archivedTag')}</span>
            )}
          </span>
          {questionBadge}
          {agentTagBadge}
          {titleRuntimeIndicator}
          {lastActivityLabel && (
            <span
              {...hook('data-session-activity-time')}
              className="shrink-0 text-[11px] font-normal tabular-nums text-fw-text-muted"
              title={formatDateTime(session.lastMessageTime)}
            >
              {lastActivityLabel}
            </span>
          )}
        </div>
        {showStatusLine && detailedStatus && (
          <div
            {...hook('data-session-status-line', detailedStatus.kind)}
            className="flex min-w-0 items-center gap-1 text-xs leading-[15px]"
          >
            {childrenToggle('status')}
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
                  {detailedStatus.isWaitReason
                    ? <WaitReasonText kind={detailedStatus.summary} reason={detailedStatus.label} className="min-w-0 truncate" {...hook('data-session-wait-reason')} />
                    : <span className="min-w-0 truncate" {...(detailedStatus.isActivity ? hook('data-session-activity') : {})}>
                      {detailedStatus.label}
                    </span>}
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
                      {t('sessionRow.queued', { count: detailedStatus.queued })}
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
                {newResult && <span className="font-medium text-fw-accent">{t('sessionRow.newResult')} · </span>}{detailedStatus.text}
              </span>
            )}
          </div>
        )}
        {showFieldLine && (
          <div
            {...hook('data-session-fields')}
            // The negative margin and matching padding keep the leading control's hover and focus
            // background inside the truncating line's clip box.
            className="-ml-1 min-w-0 truncate pl-1 text-xs leading-[15px] text-fw-text-muted"
          >
            {hasChildren && (
              detailedFields.children
                ? <span {...hook('data-session-field', 'children')}>{childrenToggle('fields')}</span>
                : childrenToggle('fields')
            )}
            {fieldItems.map((item, index) => (
              <Fragment key={item.key}>
                {(index > 0 || (hasChildren && detailedFields.children)) && <span aria-hidden="true" className="mx-1 opacity-60">·</span>}
                {item.node}
              </Fragment>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
