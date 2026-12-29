// System › Nodes › Ports: a Node's listening ports, manual port entry and the Node's previews.
// Opening a preview opens its window synchronously in the click handler, then sends it to a grant.
import { createPortal } from 'react-dom'
import { onDialogCancel } from './backdropDismiss'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ExternalLink, RefreshCw, Trash2, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n'
import type { WebUiNodeTarget } from '../nodeTargets'
import {
  deleteNodePreview, fetchNodePorts, isValidPort, openNodePreview, openPendingPreviewWindow, previewErrorKey,
  type NodePorts, type NodePreview,
} from '../nodePreviews'
import { tooltip } from '../tooltip'

const buttonClass = 'inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-2.5 py-1.5 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50'
const sectionTitleClass = 'text-xs font-medium text-fw-text-muted'

export default function NodePortsDialog({ node, onClose }: { node: WebUiNodeTarget; onClose: () => void }) {
  const { t } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const portInput = useRef<HTMLInputElement>(null)
  const mounted = useRef(false)
  const loadRequest = useRef<AbortController | null>(null)
  const [data, setData] = useState<NodePorts | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<PlainMessageKey | ''>('')
  const [error, setError] = useState<PlainMessageKey | ''>('')
  const [manualPort, setManualPort] = useState('')
  const [pending, setPending] = useState<string | null>(null)

  const load = useCallback(async () => {
    loadRequest.current?.abort()
    const request = new AbortController()
    loadRequest.current = request
    setLoading(true)
    try {
      const result = await fetchNodePorts(node.id, request.signal)
      if (loadRequest.current === request) { setData(result); setLoadError('') }
    } catch (failure) {
      if (loadRequest.current === request && !request.signal.aborted) setLoadError(previewErrorKey(failure, 'previews.loadFailed'))
    } finally {
      if (loadRequest.current === request) { loadRequest.current = null; setLoading(false) }
    }
  }, [node.id])

  useEffect(() => {
    mounted.current = true
    const previousFocus = document.activeElement
    dialog.current?.showModal()
    portInput.current?.focus()
    void load()
    return () => {
      mounted.current = false
      loadRequest.current?.abort()
      loadRequest.current = null
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    }
  }, [load])

  // Must run synchronously from the click so the browser treats the window as user-initiated.
  const open = (port: number) => {
    setError('')
    const target = openPendingPreviewWindow()
    if (!target) { setError('previews.blocked'); return }
    const existing = data?.previews.find(preview => preview.port === port)
    setPending(`open:${port}`)
    void openNodePreview(target, node.id, port, existing)
      .then(() => { if (mounted.current && !existing) void load() })
      .catch(failure => { if (mounted.current) setError(previewErrorKey(failure, 'previews.openFailed')) })
      .finally(() => { if (mounted.current) setPending(null) })
  }

  const submitManual = (event: FormEvent) => {
    event.preventDefault()
    const port = Number(manualPort.trim())
    if (!manualPort.trim() || !isValidPort(port)) { setError('previews.invalidPort'); portInput.current?.focus(); return }
    open(port)
  }

  const remove = async (preview: NodePreview) => {
    setError('')
    setPending(`delete:${preview.id}`)
    try {
      await deleteNodePreview(preview.id)
      if (mounted.current) {
        setData(current => current ? { ...current, previews: current.previews.filter(item => item.id !== preview.id) } : current)
        void load()
      }
    } catch (failure) {
      if (mounted.current) setError(previewErrorKey(failure, 'previews.deleteFailed'))
    } finally {
      if (mounted.current) setPending(null)
    }
  }

  const openButton = (port: number) => (
    <button type="button" className={buttonClass} disabled={pending === `open:${port}`} onClick={() => open(port)}
      aria-label={t('previews.openPort', { port })} {...tooltip({ detail: t('previews.openNew') })} data-node-port-open={port}>
      <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />{t('previews.open')}
    </button>
  )

  return createPortal(<dialog ref={dialog} data-node-ports={node.id} aria-labelledby="node-ports-title"
    onCancel={onDialogCancel(onClose)}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}
    className="m-auto max-h-[92vh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-2xl border border-fw-border bg-fw-surface p-5 text-fw-text shadow-xl backdrop:bg-black/50">
    <div className="mb-4 flex items-start justify-between gap-3">
      <div className="min-w-0">
        <h2 id="node-ports-title" className="text-lg font-semibold text-fw-text-strong">{t('previews.ports')}</h2>
        <p className="truncate text-sm text-fw-text-muted">{node.displayName}{node.displayName !== node.id ? <span className="ml-1.5 font-mono text-xs">{node.id}</span> : null}</p>
      </div>
      <button type="button" aria-label={t('previews.close')} data-tooltip onClick={onClose} className="rounded p-1 hover:bg-fw-hover"><X size={20} /></button>
    </div>

    <form onSubmit={submitManual} className="flex items-end gap-2" data-node-port-form>
      <label className="min-w-0 flex-1 text-sm">{t('previews.port')}
        <input ref={portInput} aria-label={t('previews.port')} inputMode="numeric" autoComplete="off" value={manualPort}
          onChange={event => { setManualPort(event.target.value.replace(/[^0-9]/g, '').slice(0, 5)); setError('') }}
          className="mt-1 w-full rounded-lg border border-fw-border bg-fw-canvas px-3 py-2 font-mono text-sm text-fw-text-strong" />
      </label>
      <button type="submit" className="inline-flex items-center gap-1.5 rounded-lg bg-fw-accent px-3 py-2 text-sm font-medium text-fw-accent-text disabled:opacity-50"
        disabled={!!pending?.startsWith('open:')} {...tooltip({ detail: t('previews.openNew') })}>
        <ExternalLink className="h-4 w-4" aria-hidden="true" />{t('previews.open')}
      </button>
    </form>
    {error ? <p role="alert" className="mt-2 text-sm text-fw-danger">{t(error)}</p> : null}

    <section className="mt-5" aria-labelledby="node-ports-listening">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 id="node-ports-listening" className={sectionTitleClass}>{t('previews.listening')}</h3>
        <button type="button" onClick={() => void load()} disabled={loading} aria-label={t('previews.refresh')} data-tooltip={t('common.refresh')}
          className="rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text disabled:opacity-50">
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
        </button>
      </div>
      {loadError ? <p role="alert" className="text-sm text-fw-danger">{t(loadError)}</p>
        : !data ? <p role="status" className="text-sm text-fw-text-muted">{t('common.loading')}</p>
        : !data.discoverySupported ? <p className="text-sm text-fw-text-muted" data-node-ports-unsupported>{t('previews.unsupported')}</p>
        : data.ports.length === 0 ? <p className="text-sm text-fw-text-muted" data-node-ports-empty>{t('previews.emptyPorts')}</p>
        : <ul className="divide-y divide-fw-border-muted rounded-xl border border-fw-border" data-node-port-list>
          {data.ports.map(port => (
            <li key={port.port} className="flex items-center gap-3 px-3 py-2" data-node-port={port.port}>
              <span className="w-14 shrink-0 font-mono text-sm text-fw-text-strong">{port.port}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-fw-text-muted">{port.processName || ''}</span>
              {openButton(port.port)}
            </li>
          ))}
        </ul>}
    </section>

    {data ? <section className="mt-5" aria-labelledby="node-ports-previews">
      <h3 id="node-ports-previews" className={`${sectionTitleClass} mb-1.5`}>{t('previews.previews')}</h3>
      {data.previews.length === 0 ? <p className="text-sm text-fw-text-muted" data-node-previews-empty>{t('previews.emptyPreviews')}</p>
        : <ul className="divide-y divide-fw-border-muted rounded-xl border border-fw-border" data-node-preview-list>
          {data.previews.map(preview => (
            <li key={preview.id} className="flex items-center gap-3 px-3 py-2" data-node-preview={preview.id}>
              <span className="w-14 shrink-0 font-mono text-sm text-fw-text-strong">{preview.port}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-fw-text-muted" title={preview.url}>{preview.url.replace(/^https?:\/\//, '').replace(/\/$/, '')}</span>
              {openButton(preview.port)}
              <button type="button" className="rounded p-1.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-danger disabled:opacity-50"
                disabled={pending === `delete:${preview.id}`} onClick={() => void remove(preview)}
                aria-label={t('previews.deletePort', { port: preview.port })} data-tooltip={t('previews.delete')} data-node-preview-delete={preview.id}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>}
    </section> : null}
  </dialog>, document.body)
}
