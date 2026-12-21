import { useEffect, useState } from 'react'
import { Check, Copy, RefreshCw, Unplug } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { copyTextToClipboard } from './chatShared'
import { useConfirm } from './ConfirmDialog'
import SectionHeading from './SectionHeading'

type PublishedPort = { protocol: 'tcp' | 'udp'; port: number; publicHost: string; publicPort: number }

/** Mounted only while the administrator is inspecting this Provider Node. */
export default function PublishedPorts({ nodeId, narrow }: { nodeId: string; narrow: boolean }) {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const url = `${API_BASE_PATH}/nodes/${encodeURIComponent(nodeId)}/published-ports`
  const [revision, setRevision] = useState(0)
  const [ports, setPorts] = useState<PublishedPort[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [copied, setCopied] = useState('')
  const [copyFailed, setCopyFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setPorts(null)
    setCopyFailed(false)
    void fetch(url, { signal: controller.signal, cache: 'no-store' }).then(async response => {
      if (!response.ok) throw new Error()
      const data = await response.json()
      if (!Array.isArray(data.ports)) throw new Error()
      if (!controller.signal.aborted) setPorts(data.ports)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [url, revision])
  useEffect(() => {
    if (!copied) return
    const timeout = setTimeout(() => setCopied(''), 1800)
    return () => clearTimeout(timeout)
  }, [copied])
  const copy = async (service: string, address: string) => {
    setCopyFailed(false)
    try { await copyTextToClipboard(address); setCopied(service) }
    catch { setCopied(''); setCopyFailed(true) }
  }
  const unpublish = (item: PublishedPort, service: string, address: string) => confirm({
    title: t('systemNodes.ports.confirm', { service }),
    body: t('systemNodes.ports.consequence', { address }),
    confirmLabel: t('systemNodes.ports.release'),
    onConfirm: async () => {
      const response = await fetch(`${url}/${item.protocol}/${item.port}`, { method: 'DELETE' }).catch(() => null)
      if (!response?.ok) throw new Error(t('systemNodes.ports.failed'))
      setPorts(current => current?.filter(entry => entry !== item) ?? null)
    },
  })
  const refresh = failed ? t('common.retry') : t('common.refresh')
  return (
    <section className="mt-2 min-w-0 max-w-2xl basis-full text-fw-control" data-published-ports>
      <SectionHeading level="inspector" title={t('systemNodes.ports.title')} action={
        <button type="button" aria-label={refresh} title={refresh} disabled={!ports && !failed} onClick={() => setRevision(value => value + 1)}
          className="fw-button fw-button-compact fw-button-icon fw-button-ghost [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"><RefreshCw size={14} /></button>
      } />
      {failed ? <p role="alert" className="text-fw-danger">{t('systemNodes.ports.loadFailed')}</p>
        : !ports ? <p role="status" className="text-fw-text-muted">{t('common.loading')}</p>
        : !ports.length ? <p className="text-fw-text-muted">{t('systemNodes.ports.empty')}</p>
        : <ul className="divide-y divide-fw-border">{ports.map(item => {
          const service = `${item.protocol.toUpperCase()} ${item.port}`
          const address = `${item.publicHost}:${item.publicPort}`
          const label = t('systemNodes.ports.copy', { address })
          return <li key={service} data-published-port={service} className="flex items-center gap-2 py-1">
            <div className={`min-w-0 flex-1 font-mono tabular-nums ${narrow ? 'flex flex-col text-fw-small' : 'flex flex-wrap gap-x-4'}`}>
              <span className="w-20 text-fw-text-muted">{service}</span>
              <span className="select-all break-all text-fw-text-strong">{address}</span>
            </div>
            <button type="button" aria-label={label} title={label} onClick={() => void copy(service, address)}
              className="fw-button fw-button-compact fw-button-icon fw-button-ghost [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11">
              {copied === service ? <Check size={15} /> : <Copy size={15} />}
            </button>
            <button type="button" onClick={() => void unpublish(item, service, address)}
              aria-label={t('systemNodes.ports.unpublish')} title={t('systemNodes.ports.unpublish')}
              className={`fw-button fw-button-compact [@media(pointer:coarse)]:min-h-11 ${narrow ? 'fw-button-icon fw-button-ghost [@media(pointer:coarse)]:min-w-11' : ''}`}>
              {narrow ? <Unplug size={15} /> : t('systemNodes.ports.unpublish')}
            </button>
          </li>
        })}</ul>}
      <span role="status" className="sr-only">{copied ? t('systemNodes.ports.copied') : ''}</span>
      {copyFailed ? <p role="alert" className="text-fw-danger">{t('systemNodes.ports.copyFailed')}</p> : null}
      {dialog}
    </section>
  )
}
