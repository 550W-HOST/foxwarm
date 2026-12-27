import { createPortal } from 'react-dom'
import { useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import type { WebUiNodeTarget } from '../nodeTargets'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import { useBackdropDismiss } from './backdropDismiss'

type Removal = { nodes: string[]; canDelete: boolean }
const buttonClass = 'rounded-lg border border-fw-border px-3 py-2 text-sm hover:bg-fw-hover disabled:opacity-50'

/** Deleting an approved Node, with its child Nodes when there are any. Reconnecting is New nodes' reconnect mode. */
export default function NodeActionsModal({ node, onClose, onNodesChanged }: {
  node: WebUiNodeTarget
  onClose: () => void
  onNodesChanged: () => Promise<void>
}) {
  useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const mounted = useRef(false)
  const requests = useRef(new Set<AbortController>())
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [removal, setRemoval] = useState<Removal | null>(null)
  const [cascade, setCascade] = useState(false)
  const backdrop = useBackdropDismiss(onClose)
  const endpoint = `${API_BASE_PATH}/nodes/${encodeURIComponent(node.id)}`
  const request = useCallback(async (suffix: string, method: string) => {
    const controller = new AbortController()
    requests.current.add(controller)
    try {
      const response = await fetch(endpoint + suffix, { method, cache: 'no-store', signal: controller.signal })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || t('nodeSetup.error.request'))
      return result
    } finally { requests.current.delete(controller) }
  }, [endpoint])

  useEffect(() => {
    mounted.current = true
    const previousFocus = document.activeElement
    dialog.current?.showModal()
    void request('/removal', 'GET')
      .then(result => { if (mounted.current) setRemoval(result) })
      .catch(failure => { if (mounted.current) setError(failure.message) })
      .finally(() => { if (mounted.current) setBusy(false) })
    return () => {
      mounted.current = false
      requests.current.forEach(controller => controller.abort())
      requests.current.clear()
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    }
  }, [request])

  const remove = async () => {
    setBusy(true); setError('')
    try {
      await request(cascade ? '?cascade=true' : '', 'DELETE')
      await onNodesChanged()
      if (mounted.current) onClose()
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.actions.error.delete')) }
    finally { if (mounted.current) setBusy(false) }
  }

  return createPortal(<dialog ref={dialog} data-node-actions aria-labelledby="node-actions-title"
    onCancel={event => { event.preventDefault(); onClose() }}
    {...backdrop}
    className="m-auto max-h-[92vh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-2xl border border-fw-border bg-fw-surface p-5 text-fw-text shadow-xl backdrop:bg-black/50">
    <div className="mb-4 flex items-start justify-between gap-3">
      <div className="min-w-0"><h2 id="node-actions-title" className="text-lg font-semibold text-fw-text-strong">{t('nodeSetup.actions.delete')}</h2><p className="break-all font-mono text-sm text-fw-text-muted">{node.id}</p></div>
      <button type="button" aria-label={t('nodeSetup.actions.close')} data-tooltip onClick={onClose} className="rounded p-1 hover:bg-fw-hover"><X size={20} /></button>
    </div>
    {error ? <p role="alert" className="mb-3 text-sm text-fw-danger">{error}</p> : null}
    {busy ? <p role="status" className="mb-3 text-sm text-fw-text-muted">{t('nodeSetup.loading')}</p> : null}
    <div className="space-y-4">
      <p className="text-sm">{t('nodeSetup.actions.deleteIntro')}</p>
      {removal && removal.nodes.length > 1 ? <>
        <p className="text-sm">{t('nodeSetup.actions.children')}</p>
        <ul className="max-h-48 overflow-y-auto break-all font-mono text-xs">{removal.nodes.slice(1).map(id => <li key={id}>{id}</li>)}</ul>
        {removal.canDelete ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={cascade} onChange={event => setCascade(event.target.checked)} />{t('nodeSetup.actions.cascade')}</label> : null}
      </> : null}
      {removal && !removal.canDelete ? <p className="text-sm text-fw-warning">{t('nodeSetup.actions.managed')}</p> : null}
      <div className="flex justify-end gap-2"><button className={buttonClass} onClick={onClose}>{t('nodeSetup.actions.cancel')}</button><button className={`${buttonClass} text-fw-danger`} disabled={busy || !removal?.canDelete || (removal.nodes.length > 1 && !cascade)} onClick={() => void remove()}>{t('nodeSetup.actions.delete')}</button></div>
    </div>
  </dialog>, document.body)
}
