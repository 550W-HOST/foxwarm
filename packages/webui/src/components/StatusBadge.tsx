import type { ComponentPropsWithoutRef } from 'react'
import type { WebUiNodeTarget } from '../nodeTargets'

type BadgeTone = 'muted' | 'accent' | 'success' | 'warning'

export function StatusBadge({ children, tone = 'muted', className = '', ...props }: ComponentPropsWithoutRef<'span'> & { tone?: BadgeTone }) {
  return <span {...props} className={`status-badge ${className}`} data-tone={tone}><span aria-hidden="true" />{children}</span>
}

export const TASK_STATUS_LABELS: Record<string, string> = { open: 'Open', active: 'Active', completed: 'Completed', cancelled: 'Cancelled' }

export function TaskStatusBadge({ status }: { status: string }) {
  const tone = status === 'active' ? 'accent' : status === 'completed' ? 'success' : 'muted'
  return <StatusBadge className="task-status" data-status={status} tone={tone}>{TASK_STATUS_LABELS[status] || status}</StatusBadge>
}

export function NodeStatusBadge({ online }: { online: boolean }) {
  return <StatusBadge data-status={online ? 'online' : 'offline'} tone={online ? 'accent' : 'muted'}>{online ? 'Online' : 'Offline'}</StatusBadge>
}

/**
 * A Node's state: connectivity always, with a Provider's unavailability and a required upgrade as
 * separate warnings beside it. A Node missing from the directory is only `Unavailable`.
 */
export function NodeTargetStatus({ node }: { node: WebUiNodeTarget }) {
  if (node.unavailable) return <StatusBadge tone="warning" title="Not in the node directory.">Unavailable</StatusBadge>
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <NodeStatusBadge online={node.online} />
      {node.availability === 'error' || node.availability === 'unavailable' ? <StatusBadge tone="warning">Unavailable</StatusBadge> : null}
      {node.protocolStatus === 'upgrade-required' ? <StatusBadge tone="warning">Upgrade required</StatusBadge> : null}
    </span>
  )
}
