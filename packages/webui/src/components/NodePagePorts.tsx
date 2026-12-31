// The web pages a Session's Node serves, opened as previews: the Session panel's section and the
// phone's sheet share one list. Other listeners and manual entry sit behind "Other ports".
import { useState, type FormEvent } from 'react'
import { ChevronDown, ChevronRight, ExternalLink, Globe } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { isValidPort } from '../localPages'
import { groupNodePorts, type NodePort } from '../nodePreviews'
import type { WebUiNodeTarget } from '../nodeTargets'
import { SESSION_PANEL_SHOWN } from '../sessionPanel'
import { useNodePorts } from '../useNodePorts'
import BottomSheet from './BottomSheet'

export function NodePagePorts({ ports, touch }: { ports: ReturnType<typeof useNodePorts>; touch?: boolean }) {
  const { t } = useI18n()
  const { data, loadError, error, setError, opening, open } = ports
  const [expanded, setExpanded] = useState(false)
  const [manual, setManual] = useState('')
  const note = (text: string, alert?: boolean) => <p role={alert ? 'alert' : undefined} className={`px-4 py-1.5 text-fw-small ${alert ? 'text-fw-danger' : 'text-fw-text-muted'}`}>{text}</p>
  if (!data) return loadError ? note(t(loadError), true) : note(t('common.loading'))
  const { pages, others } = groupNodePorts(data, SESSION_PANEL_SHOWN)
  const showOthers = expanded || !data.discoverySupported
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const port = Number(manual)
    if (!manual || !isValidPort(port)) setError('previews.invalidPort')
    else open(port)
  }
  const row = (item: NodePort) => <li key={item.port}>
    <button type="button" data-page-port={item.port} disabled={opening === item.port} aria-busy={opening === item.port || undefined} onClick={() => open(item.port)} aria-label={t('previews.openPort', { port: item.port })}
      className={`fw-panel-row mx-1.5 flex w-[calc(100%-0.75rem)] min-w-0 items-center gap-2.5 px-2.5 text-left disabled:opacity-60 ${touch ? 'min-h-12' : 'min-h-8'}`}>
      <Globe size={15} aria-hidden="true" className="shrink-0 text-fw-text-muted" />
      <span className="shrink-0 text-fw-control font-medium tabular-nums text-fw-text-strong">{item.port}</span>
      <span className="min-w-0 flex-1 truncate text-fw-small text-fw-text-muted">{item.processName}</span>
      <ExternalLink size={14} aria-hidden="true" className="shrink-0 text-fw-text-muted" />
    </button>
  </li>
  return <div className={touch ? 'pb-4' : 'pb-1'}>
    {loadError && note(t(loadError), true)}
    {error && note(t(error), true)}
    {pages.length > 0 ? <ul className="m-0 list-none p-0">{pages.map(row)}</ul> : data.discoverySupported && note(t('previews.noPages'))}
    {data.discoverySupported && <button type="button" data-page-ports-others aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
      className={`fw-panel-row mx-1.5 flex items-center gap-1 px-2.5 text-fw-small text-fw-text-muted ${touch ? 'min-h-11' : 'min-h-7'}`}>
      {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
      {others.length ? t('previews.otherPortsCount', { count: others.length }) : t('previews.otherPorts')}
    </button>}
    {showOthers && <>
      <ul className="m-0 list-none p-0">{others.map(row)}</ul>
      <form onSubmit={submit} className="flex items-center gap-2 px-4 py-1.5" data-page-port-form>
        <input aria-label={t('previews.port')} placeholder={t('previews.port')} inputMode="numeric" autoComplete="off" value={manual}
          onChange={event => { setManual(event.target.value.replace(/[^0-9]/g, '').slice(0, 5)); setError('') }} className="fw-field min-w-0 flex-1" />
        <button type="submit" disabled={opening !== null} className={`fw-button shrink-0 ${touch ? 'h-11' : ''}`}>{t('previews.open')}</button>
      </form>
    </>}
  </div>
}

/** The phone's way to the same list, from the Session menu. */
export function NodePagePortsSheet({ node, onClose }: { node: WebUiNodeTarget; onClose: () => void }) {
  const { t } = useI18n()
  const ports = useNodePorts(node.id)
  return <BottomSheet onClose={onClose} aria-label={t('previews.webPages')} data-page-ports-sheet=""
    onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); onClose() } }}
    heading={<div className="flex min-w-0 items-baseline gap-2 px-4 pb-1">
      <span className="shrink-0 text-fw-ui font-semibold">{t('previews.webPages')}</span>
      <span className="truncate text-fw-small text-fw-text-muted">{node.displayName}</span>
    </div>}>
    <NodePagePorts ports={ports} touch />
  </BottomSheet>
}
