import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { formatDateTime, t } from '../i18n'
import { useI18n } from '../i18n/react'
import type { useNodePendingApprovals } from './NodeOnboardingModal'

export type PendingRequest = { id: string; requestedName: string; nodeType: string; requestedAt: number; connected: boolean }

/** How many requests the Nodes menu lists before Show all. */
export const MENU_PENDING_LIMIT = 3

/**
 * Pending Node approvals with an Approve button on each request: the New nodes dialog's section
 * (`dialog`, with request IDs and paging) and the top of the Nodes menu (`menu`, compact, the
 * first few with Show all). Approval reports its result in place and refreshes the requests and
 * the Node directory.
 */
export default function NodePendingList({ pending, onNodesChanged, variant, title, onShowAll }: {
  pending: ReturnType<typeof useNodePendingApprovals>
  onNodesChanged: () => Promise<void>
  variant: 'dialog' | 'menu'
  /** Dialog only: names the section as a step of the chosen method. */
  title?: string
  /** Menu only: opens the complete list. */
  onShowAll?: () => void
}) {
  useI18n()
  const [approving, setApproving] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const requests = useRef(new Set<AbortController>())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    const active = requests.current
    return () => { mounted.current = false; active.forEach(controller => controller.abort()); active.clear() }
  }, [])

  const approve = async (request: PendingRequest) => {
    setApproving(request.id); setError(''); setNotice('')
    const controller = new AbortController(); requests.current.add(controller)
    try {
      const response = await fetch(`${API_BASE_PATH}/nodes/onboarding/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pendingId: request.id }), signal: controller.signal, cache: 'no-store' })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload.error || t('nodeSetup.error.approve'))
      if (mounted.current) setNotice(payload.deliveredLive ? t('nodeSetup.pending.approved', { node: payload.nodeId }) : t('nodeSetup.pending.approvedRestart', { node: payload.nodeId }))
      await Promise.all([pending.refresh(), onNodesChanged()])
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted) { setError(failure instanceof Error ? failure.message : t('nodeSetup.error.approve')); await pending.refresh() }
    } finally { requests.current.delete(controller); if (mounted.current) setApproving(null) }
  }

  const failure = error || pending.error
  const approveButton = (request: PendingRequest, size: string) => (
    <button type="button" data-node-pending-approve={request.id} disabled={!!approving} onClick={() => void approve(request)} className={`shrink-0 rounded-lg bg-fw-accent font-medium text-fw-accent-text disabled:opacity-50 ${size}`}>
      {approving === request.id ? t('nodeSetup.pending.approving') : t('nodeSetup.pending.approve')}
    </button>
  )
  const status = (request: PendingRequest) => `${request.nodeType} · ${request.connected ? t('nodeSetup.pending.connected') : t('nodeSetup.pending.offline')} · ${formatDateTime(request.requestedAt)}`

  if (variant === 'menu') {
    const items = pending.items.slice(0, MENU_PENDING_LIMIT)
    return (
      <div data-nodes-pending={pending.total} className="shrink-0 border-b border-fw-border px-2 py-2">
        <div className="flex items-center gap-2 px-1 text-xs font-medium text-fw-text-muted">
          {pending.total > 0 ? <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-fw-warning" /> : null}
          <span className="min-w-0 flex-1">{pending.total ? t('nodeSetup.pending.titleCount', { count: pending.total }) : t('nodeSetup.pending.title')}</span>
          {pending.total > items.length && onShowAll ? <button type="button" data-nodes-pending-all onClick={onShowAll} className="shrink-0 font-medium text-fw-accent hover:underline">{t('nodeSetup.pending.showAll', { count: pending.total })}</button> : null}
        </div>
        {items.length ? <ul className="mt-1.5 space-y-1.5">
          {items.map(request => (
            <li key={request.id} data-node-pending-request={request.id} className="flex items-center gap-2 rounded-lg border border-fw-border px-2.5 py-1.5">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-fw-text-strong" title={request.requestedName || request.nodeType}>{request.requestedName || request.nodeType}</p>
                <p className="truncate text-xs text-fw-text-muted">{status(request)}</p>
              </div>
              {approveButton(request, 'px-2.5 py-1 text-xs')}
            </li>
          ))}
        </ul> : null}
        {failure ? <p role="alert" className="mt-1.5 px-1 text-xs text-fw-danger">{failure}</p> : null}
        {notice ? <p role="status" className="mt-1.5 px-1 text-xs font-medium text-fw-accent">{notice}</p> : null}
        {items.length ? <p className="mt-1.5 px-1 text-xs text-fw-text-muted">{t('nodeSetup.pending.hint')}</p> : null}
      </div>
    )
  }

  return (
    <div className="mt-5 border-t border-fw-border pt-4">
      <div className="flex items-center justify-between"><h3 className="text-sm font-semibold text-fw-text-strong">{title ?? (pending.total ? t('nodeSetup.pending.titleCount', { count: pending.total }) : t('nodeSetup.pending.title'))}</h3><button type="button" onClick={() => { setError(''); setNotice(''); void pending.refresh() }} aria-label={t('nodeSetup.pending.refresh')} data-tooltip className="rounded-lg p-2 hover:bg-fw-hover"><RefreshCw className="h-4 w-4" /></button></div>
      <p className="mt-1 text-xs text-fw-text-muted">{t('nodeSetup.pending.hint')}</p>
      {failure ? <p role="alert" className="mt-2 text-sm text-fw-danger">{failure}</p> : null}
      {notice ? <p role="status" className="mt-2 text-sm text-fw-accent">{notice}</p> : null}
      <div className="mt-3 space-y-2">{pending.items.map(request => <div key={request.id} data-node-pending-request={request.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-fw-border p-3"><div className="min-w-0"><p className="text-sm font-medium">{request.requestedName || request.nodeType}</p><p className="text-xs text-fw-text-muted">{status(request)}</p><p className="break-all font-mono text-xs text-fw-text-muted">{request.id}</p></div>{approveButton(request, 'px-3 py-1.5 text-sm')}</div>)}</div>
      {!pending.items.length && !pending.total && !pending.error ? <p className="mt-3 text-sm text-fw-text-muted">{t('nodeSetup.pending.none')}</p> : null}
      {pending.offset || pending.nextOffset !== null ? <div className="mt-3 flex items-center justify-between text-xs"><button type="button" disabled={!pending.offset} onClick={() => pending.setOffset(Math.max(0, pending.offset - 50))}>{t('nodeSetup.pending.previous')}</button><span>{t('nodeSetup.pending.count', { count: pending.total })}</span><button type="button" disabled={pending.nextOffset === null} onClick={() => pending.setOffset(pending.nextOffset || 0)}>{t('nodeSetup.pending.next')}</button></div> : null}
    </div>
  )
}
