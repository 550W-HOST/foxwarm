import { useEffect, useId, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { networkAccessView, onlyTurnsOff, type NodeSetupListener } from '../nodeSetupAddress'
import RestartSteps, { installingDocs } from './RestartSteps'
import Switch from './Switch'

/** How often a choice that waits for a restart checks whether it took effect. */
const RESTART_POLL_MS = 3_000

const readListener = async (signal?: AbortSignal): Promise<NodeSetupListener> => {
  const response = await fetch(`${API_BASE_PATH}/nodes/onboarding/listener`, { cache: 'no-store', signal })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

/**
 * The switch's request, error and wait for a restart. The dialog owns them, so choosing another
 * platform or method meanwhile loses nothing. `onListener` gets what Main reports afterwards,
 * including after a failed change.
 */
export function useNetworkAccess(listener: NodeSetupListener | undefined, onListener: (listener: NodeSetupListener) => void) {
  const { t } = useI18n()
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
      void readListener(controller.signal)
        .then(next => { if (!controller.signal.aborted && next.networkAccess?.open === next.networkAccess?.saved) report.current(next) })
        .catch(() => { /* Foxwarm is restarting; the next check retries. */ })
    }, RESTART_POLL_MS)
    return () => { controller.abort(); window.clearInterval(timer) }
  }, [waiting])

  const change = async (allow: boolean) => {
    setBusy(true); setError('')
    let next: NodeSetupListener | null = null
    let message = t('nodeSetup.network.failed')
    try {
      const response = await fetch(`${API_BASE_PATH}/nodes/onboarding/network-access`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allow }), cache: 'no-store' })
      const payload = await response.json()
      if (response.ok) {
        next = payload
        const reason = payload.failure?.reason
        message = !reason ? ''
          : reason === 'address' ? t('nodeSetup.network.unavailable', { address: payload.failure.address })
            : reason === 'interfaces' ? t('nodeSetup.network.unreadable') : t('nodeSetup.network.notSaved')
      } else if (payload.error) message = payload.error
    } catch { /* No usable answer: the message above, and the state is read again below. */ }
    next ??= await readListener().catch(() => null)
    if (!mounted.current) return
    if (next) report.current(next)
    setError(message); setBusy(false)
  }
  return { busy, error, waiting, change }
}

/**
 * "Allow other devices to connect", at the top of New nodes on the computer that runs Foxwarm.
 * Turning it on takes effect at once; a choice that needs a restart says how and notices when it
 * happened. A computer directly on the internet gets advice instead of the switch,
 * or, while Main is open there, a switch that only turns off.
 */
export default function NodeNetworkAccess({ listener, network, disabled, onOpenConfig }: {
  listener: NodeSetupListener | undefined
  network: ReturnType<typeof useNetworkAccess>
  /** While the dialog prepares commands or creates a Node with the current address. */
  disabled: boolean
  /** Opens Management › Config file; without it the file is named as text. */
  onOpenConfig?: () => void
}) {
  const { t, rich, locale } = useI18n()
  const label = useId()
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

  const { open, saved, changed } = listener!.networkAccess!
  const { error, waiting } = network
  const offOnly = onlyTurnsOff(listener)
  return <div data-node-network={open ? 'open' : 'closed'} data-node-network-waiting={waiting || undefined} className={box}>
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p id={label} className="font-medium text-fw-text-strong">{t('nodeSetup.network.title')}</p>
        {offOnly ? null : <p className="mt-0.5 text-fw-small text-fw-text-muted">{open ? t('nodeSetup.network.on') : t('nodeSetup.network.off')}</p>}
      </div>
      <Switch checked={saved} disabled={disabled || network.busy || offOnly && !saved} aria-labelledby={label} onChange={allow => void network.change(allow)} className="mt-0.5 shrink-0" />
    </div>
    {offOnly && saved ? <p data-node-network-exposed className="mt-2">{t('nodeSetup.network.exposed')}</p> : null}
    {error ? <p role="alert" className="mt-2 text-fw-danger">{error}</p> : null}
    {changed ? <p data-node-network-changed className="mt-2">{t('nodeSetup.network.changed')}</p> : null}
    {waiting && !(offOnly && saved) ? <div role="status" className="mt-3 space-y-2 border-t border-fw-border pt-3">
      <p className="font-medium text-fw-text-strong">{saved ? t('nodeSetup.network.restartToOpen') : t('nodeSetup.network.restartToClose')}</p>
      <RestartSteps guide={listener?.restart} />
    </div> : null}
  </div>
}
