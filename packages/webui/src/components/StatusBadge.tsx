import type { ComponentPropsWithoutRef } from 'react'
import type { WebUiNodeTarget } from '../nodeTargets'
import { useI18n } from '../i18n/react'
import { t, type PlainMessageKey } from '../i18n'

type BadgeTone = 'muted' | 'accent' | 'success' | 'warning'

export function StatusBadge({ children, tone = 'muted', className = '', ...props }: ComponentPropsWithoutRef<'span'> & { tone?: BadgeTone }) {
  return <span {...props} className={`status-badge ${className}`} data-tone={tone}><span aria-hidden="true" />{children}</span>
}

const TASK_STATUS_LABELS: Readonly<Record<string, PlainMessageKey>> = { open: 'tasks.status.open', active: 'tasks.status.active', completed: 'tasks.status.completed', cancelled: 'tasks.status.cancelled' }

/** A Task status in words; an unknown status shows as stored. Callers subscribe with `useI18n`. */
export const taskStatusLabel = (status: string) => TASK_STATUS_LABELS[status] ? t(TASK_STATUS_LABELS[status]) : status

export function TaskStatusBadge({ status }: { status: string }) {
  useI18n()
  const tone = status === 'active' ? 'accent' : status === 'completed' ? 'success' : 'muted'
  return <StatusBadge className="task-status" data-status={status} tone={tone}>{taskStatusLabel(status)}</StatusBadge>
}

export function NodeStatusBadge({ online }: { online: boolean }) {
  const { t } = useI18n()
  return <StatusBadge data-status={online ? 'online' : 'offline'} tone={online ? 'accent' : 'muted'}>{online ? t('common.online') : t('common.offline')}</StatusBadge>
}

/**
 * A Node's state: connectivity always, with a Provider's unavailability and a required upgrade as
 * separate warnings beside it. A Node missing from the directory is only `Unavailable`, or `Loading…`
 * while the directory hasn't loaded yet.
 */
export function NodeTargetStatus({ node }: { node: WebUiNodeTarget }) {
  const { t } = useI18n()
  if (node.pending) return <StatusBadge tone="muted" data-status="loading">{t('common.loading')}</StatusBadge>
  if (node.unavailable) return <StatusBadge tone="warning" title={t('nodes.status.notInDirectory')}>{t('common.unavailable')}</StatusBadge>
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <NodeStatusBadge online={node.online} />
      {node.availability === 'error' || node.availability === 'unavailable' ? <StatusBadge tone="warning">{t('common.unavailable')}</StatusBadge> : null}
      {node.protocolStatus === 'upgrade-required' ? <StatusBadge tone="warning">{t('nodes.status.upgradeRequired')}</StatusBadge> : null}
    </span>
  )
}
