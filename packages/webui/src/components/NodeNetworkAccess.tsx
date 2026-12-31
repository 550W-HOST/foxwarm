import { useEffect, useId, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { networkAccessView, type NodeSetupListener } from '../nodeSetupAddress'
import RestartSteps, { installingDocs } from './RestartSteps'
import Switch from './Switch'

/** How often a choice that waits for a restart checks whether it took effect. */
const RESTART_POLL_MS = 3_000

/**
 * "Allow other devices to connect", at the top of New nodes on the computer that runs Foxwarm.
 * Turning it on takes effect at once; a choice that needs a restart says how and notices when it
 * happened. A computer directly on the internet gets advice instead of the switch.
 */
export default function NodeNetworkAccess({ listener, onListener, onOpenConfig }: {
  listener: NodeSetupListener | undefined
  onListener: (listener: NodeSetupListener) => void
  /** Opens Management › Config file; without it the file is named as text. */
  onOpenConfig?: () => void
}) {
  const { t, rich, locale } = useI18n()
  const label = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const report = useRef(onListener); report.current = onListener
  const access = listener?.networkAccess
  const waiting = !!access && access.open !== access.saved
  useEffect(() => {
    if (!waiting) return
    const controller = new AbortController()
    const timer = window.setInterval(() => {
      if (document.hidden) return
      void fetch(`${API_BASE_PATH}/nodes/onboarding/listener`, { cache: 'no-store', signal: controller.signal })
        .then(async response => {
          if (!response.ok) return
          const next: NodeSetupListener = await response.json()
          if (!controller.signal.aborted && next.networkAccess?.open === next.networkAccess?.saved) report.current(next)
        })
        .catch(() => { /* Foxwarm is restarting; the next check retries. */ })
    }, RESTART_POLL_MS)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [waiting])

  const view = networkAccessView(listener)
  if (!view) return null
  const box = 'mt-4 rounded-fw-md border border-fw-border bg-fw-canvas p-3 text-fw-control text-fw-text'
  if (view === 'public') return <div role="note" data-node-network="public" className={box}>
    <p className="font-medium text-fw-text-strong">{t('nodeSetup.network.publicTitle')}</p>
    <p className="mt-1">{rich('nodeSetup.network.public', {
      guide: <a href={installingDocs(locale, 'reverse-proxy')} target="_blank" rel="noopener noreferrer" className="font-medium text-fw-accent underline">{t('nodeSetup.network.proxyGuide')}</a>,
      config: onOpenConfig ? <button type="button" data-node-address-config onClick={onOpenConfig} className="font-medium text-fw-accent underline">{t('nodeSetup.address.configFile')}</button> : t('nodeSetup.address.configFile'),
    })}</p>
  </div>

  const change = async (allow: boolean) => {
    setBusy(true); setError('')
    try {
      const response = await fetch(`${API_BASE_PATH}/nodes/onboarding/network-access`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allow }), cache: 'no-store' })
      const next = await response.json()
      if (!response.ok) throw new Error(next.error || t('nodeSetup.error.request'))
      if (!mounted.current) return
      if (next.unavailableAddress) setError(t('nodeSetup.network.unavailable', { address: next.unavailableAddress }))
      onListener(next)
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.error.request'))
    } finally { if (mounted.current) setBusy(false) }
  }
  const { open, saved } = access!
  return <div data-node-network={open ? 'open' : 'closed'} data-node-network-waiting={waiting || undefined} className={box}>
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p id={label} className="font-medium text-fw-text-strong">{t('nodeSetup.network.title')}</p>
        <p className="mt-0.5 text-fw-small text-fw-text-muted">{open ? t('nodeSetup.network.on') : t('nodeSetup.network.off')}</p>
      </div>
      <Switch checked={saved} disabled={busy} aria-labelledby={label} onChange={allow => void change(allow)} className="mt-0.5 shrink-0" />
    </div>
    {error ? <p role="alert" className="mt-2 text-fw-danger">{error}</p> : null}
    {waiting ? <div role="status" className="mt-3 space-y-2 border-t border-fw-border pt-3">
      <p className="font-medium text-fw-text-strong">{saved ? t('nodeSetup.network.restartToOpen') : t('nodeSetup.network.restartToClose')}</p>
      <RestartSteps guide={listener?.restart} />
    </div> : null}
  </div>
}
