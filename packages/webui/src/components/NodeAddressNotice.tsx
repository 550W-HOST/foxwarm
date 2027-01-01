import { TriangleAlert } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { installingDocs } from './RestartSteps'
import { addressWithHost, loopbackHost, networkAccessView, usesPublicListener, type NodeSetupListener } from '../nodeSetupAddress'

const boxClass = 'mt-3 rounded-lg border border-fw-warning-border bg-fw-warning-surface/50 px-3 py-2.5 text-sm text-fw-text dark:bg-fw-warning-surface-strong/20'

/**
 * Why Main's own public address can't connect a new Node, where the network box doesn't say so.
 * With `connected`, a Node that connects this way already may go on, and this only advises.
 */
export function NodePublicAddressNotice({ address, listener, connected = false }: { address: string; listener?: NodeSetupListener; connected?: boolean }) {
  const { t, rich, locale } = useI18n()
  if (!usesPublicListener(address, listener)) return null
  return <div role="note" data-node-public-address={connected ? 'advice' : 'blocked'} className={boxClass}>
    <p className="flex items-start gap-2 font-medium text-fw-text-strong"><TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-fw-warning" aria-hidden="true" />{connected ? t('nodeSetup.address.unencryptedTitle') : t('nodeSetup.address.ownPublicTitle')}</p>
    <p className="mt-1 pl-6 leading-6">{rich(connected ? 'nodeSetup.address.unencrypted' : 'nodeSetup.address.ownPublic', {
      guide: <a href={installingDocs(locale, 'reverse-proxy')} target="_blank" rel="noopener noreferrer" className="font-medium text-fw-accent underline">{connected ? t('nodeSetup.address.unencryptedGuide') : t('nodeSetup.network.proxyGuide')}</a>,
    })}</p>
  </div>
}

/**
 * Warns in New nodes when another computer can't reach Main with the entered address: the
 * address is this computer's own (127.0.0.1, localhost), or the Desktop app accepts only local
 * connections. Offers this computer's network addresses. While Main accepts only local
 * connections, or should, `NodeNetworkAccess` above says so and this stays silent.
 */
export default function NodeAddressNotice({ address, listener, editable, onUseAddress }: {
  address: string
  /** Absent for a hosted runtime, whose listener isn't the operator's concern. */
  listener?: NodeSetupListener
  /** The address field can still change; otherwise the network addresses aren't offered. */
  editable: boolean
  onUseAddress: (address: string) => void
}) {
  const { t, rich } = useI18n()
  const host = loopbackHost(address)
  // A configured url on loopback reaches this computer only, so it is no public address.
  const publicAddress = listener?.publicAddress && !loopbackHost(listener.publicAddress) ? listener.publicAddress : null
  // Behind a configured public address (a proxy or tunnel), a local-only listener is intended.
  const localOnly = !!listener?.localOnly && !publicAddress
  // The app's listener can't be opened; elsewhere a local-only Main at another address is
  // reached through something that forwards to it.
  const app = localOnly && !listener?.configurable
  if (!host && !app || (localOnly || listener?.networkAccess?.offOnly) && networkAccessView(listener)) return null
  const code = (text: string) => <code className="rounded-fw-sm bg-fw-surface px-1 font-mono text-fw-small text-fw-text-strong">{text}</code>
  const title = host ? t('nodeSetup.address.loopbackTitle') : t('nodeSetup.address.appLocalOnlyTitle')
  const body = !host ? null
    : publicAddress ? rich('nodeSetup.address.loopbackPublic', { host: code(host) })
      : listener?.container ? rich('nodeSetup.address.loopbackContainer', { host: code(host) })
        : app ? rich('nodeSetup.address.loopbackApp', { host: code(host) })
          : rich('nodeSetup.address.loopback', { host: code(host) })
  // The public address replaces the whole address; network addresses replace only its host.
  const addresses = !host || !editable ? []
    : publicAddress ? [publicAddress]
      : (listener?.networkAddresses ?? []).map(item => addressWithHost(address, item))
  return (
    <div role="note" data-node-address-notice={host ? 'loopback' : 'local-only'} className={boxClass}>
      <p className="flex items-start gap-2 font-medium text-fw-text-strong"><TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-fw-warning" aria-hidden="true" />{title}</p>
      {body ? <p className="mt-1 pl-6 leading-6">{body}</p> : null}
      {addresses.length ? <div className="mt-2 flex flex-wrap items-center gap-2 pl-6">
        <span className="text-xs text-fw-text-muted">{publicAddress ? t('nodeSetup.address.publicAddress') : t('nodeSetup.address.networkAddresses')}</span>
        {addresses.map(next => {
          return <button key={next} type="button" data-node-network-address={next} aria-label={t('nodeSetup.address.use', { address: next })} data-tooltip={t('nodeSetup.address.use', { address: next })} onClick={() => onUseAddress(next)} className="rounded-md border border-fw-border bg-fw-surface px-2 py-0.5 font-mono text-xs text-fw-text-strong hover:bg-fw-hover">{next}</button>
        })}
      </div> : null}
    </div>
  )
}
