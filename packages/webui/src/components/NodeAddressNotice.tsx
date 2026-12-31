import { TriangleAlert } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { addressWithHost, loopbackHost, type NodeSetupListener } from '../nodeSetupAddress'

/**
 * Warns in New nodes when another computer can't reach Main with the entered address: the
 * address is this computer's own (127.0.0.1, localhost), or Main accepts only local connections.
 * Says how to open Main to other devices and offers this computer's network addresses.
 */
export default function NodeAddressNotice({ address, listener, editable, onUseAddress, onOpenConfig }: {
  address: string
  /** Absent for a hosted runtime, whose listener isn't the operator's concern. */
  listener?: NodeSetupListener
  /** The address field can still change; otherwise the network addresses aren't offered. */
  editable: boolean
  onUseAddress: (address: string) => void
  /** Opens Management › Config file; without it the file is named as text. */
  onOpenConfig?: () => void
}) {
  const { t, rich } = useI18n()
  const host = loopbackHost(address)
  // A configured url on loopback reaches this computer only, so it is no public address.
  const publicAddress = listener?.publicAddress && !loopbackHost(listener.publicAddress) ? listener.publicAddress : null
  // Behind a configured public address (a proxy or tunnel), a local-only listener is intended.
  const localOnly = !!listener?.localOnly && !publicAddress
  if (!host && !localOnly) return null
  const configurable = !!listener?.configurable
  const code = (text: string) => <code className="rounded bg-fw-surface px-1 font-mono text-xs text-fw-text-strong">{text}</code>
  const config = onOpenConfig
    ? <button type="button" data-node-address-config onClick={onOpenConfig} className="font-medium text-fw-accent underline">{t('nodeSetup.address.configFile')}</button>
    : <span className="font-medium">{t('nodeSetup.address.configFile')}</span>
  const open = { config, setting: code('bot.httpHost'), value: code('0.0.0.0') }
  const title = host ? t('nodeSetup.address.loopbackTitle') : configurable ? t('nodeSetup.address.localOnlyTitle') : t('nodeSetup.address.appLocalOnlyTitle')
  const body = host
    ? publicAddress ? rich('nodeSetup.address.loopbackPublic', { host: code(host) })
      : listener?.container ? rich('nodeSetup.address.loopbackContainer', { host: code(host) })
        : localOnly && configurable ? rich('nodeSetup.address.loopbackLocalOnly', { host: code(host), ...open })
          : localOnly ? rich('nodeSetup.address.loopbackApp', { host: code(host) })
            : rich('nodeSetup.address.loopback', { host: code(host) })
    : configurable ? rich('nodeSetup.address.localOnly', open) : null
  // The public address replaces the whole address; network addresses replace only its host.
  const addresses = !host || !editable ? []
    : publicAddress ? [publicAddress]
      : (listener?.networkAddresses ?? []).map(item => addressWithHost(address, item))
  return (
    <div role="note" data-node-address-notice={host ? 'loopback' : 'local-only'} className="mt-3 rounded-lg border border-fw-warning-border bg-fw-warning-surface/50 px-3 py-2.5 text-sm text-fw-text dark:bg-fw-warning-surface-strong/20">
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
