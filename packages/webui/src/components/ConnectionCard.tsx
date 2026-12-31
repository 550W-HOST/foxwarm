import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { Cloud, Github } from 'lucide-react'
import {
  agentConnection, connectionAccountName, connectionErrorKey, connectionMoved, connectionsRequest, connectObstacle, ConnectionError, useConnectService, useConnectionsAnnounced,
  type CloudConnection, type CloudConnections, type ReconnectReason,
} from '../cloudConnections'
import { ConnectionCardContext, type ConnectionCardHost } from '../connectionNeed'
import type { ConnectionProvider } from '../connectionReturn'
import type { PlainMessageKey } from '../i18n/core'
import { useI18n } from '../i18n/react'
import { sendFailureText } from '../sendFailure'
import ConnectionObstacleAction from './ConnectionObstacleAction'

const REASONS: Record<ReconnectReason, PlainMessageKey> = {
  expired: 'connections.reason.expired',
  insufficient_lifetime: 'connections.reason.expiring',
  grant_rejected: 'connections.reason.rejected',
  admin_changed: 'connections.reason.admin',
  registration_changed: 'connections.reason.registration',
  refresh_unknown: 'connections.reason.renewal',
}

function Card({ provider, state, title, detail, error, action }: { provider: ConnectionProvider; state: string; title: string; detail?: ReactNode; error?: string | null; action?: ReactNode }) {
  return <section data-connection-card={state} aria-label={title} className="my-3 flex w-full max-w-[52rem] flex-wrap items-center gap-x-4 gap-y-3 rounded-fw-md border border-fw-border bg-fw-surface px-3 py-3">
    <div className="flex min-w-0 flex-1 basis-72 items-start gap-3">
      <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-fw-md border border-fw-border bg-fw-surface-sunken text-fw-text">{provider === 'github' ? <Github size={18} /> : <Cloud size={18} />}</span>
      <div className={`min-w-0 flex-1 ${detail || error ? '' : 'self-center'}`}>
        <p role={state === 'connected' ? 'status' : undefined} className="break-words text-fw-ui font-medium text-fw-text-strong">{title}</p>
        {detail && <p className="mt-0.5 break-words text-fw-control text-fw-text-muted">{detail}</p>}
        {error && <p role="alert" className="mt-1 break-words text-fw-control text-fw-danger">{error}</p>}
      </div>
    </div>
    {action}
  </section>
}

interface CardProps { provider: ConnectionProvider; repositoryId?: string; answered: boolean }

function AskAdministrator({ provider }: Pick<CardProps, 'provider'>) {
  const { t } = useI18n()
  return <Card provider={provider} state="ask" title={t(provider === 'github' ? 'connections.github.needed' : 'connections.card.needed')} detail={t('connections.card.askAdmin')} />
}

function ManagedCard({ host, answered, provider, repositoryId }: CardProps & { host: ConnectionCardHost }) {
  const github = provider === 'github'
  const { t } = useI18n()
  /** Undefined until the server answers; null where it offers no connections. */
  const [data, setData] = useState<CloudConnections | null>()
  const [refused, setRefused] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<'sending' | 'sent' | null>(null)
  /** One message or authorization at a time, also for a second press before the button is disabled. */
  const acting = useRef(false)
  const { connect, connecting } = useConnectService()
  const latestRead = useRef(0)
  const load = useCallback(async () => {
    const read = ++latestRead.current
    try {
      const next = await connectionsRequest('', undefined, provider)
      if (repositoryId) next.connections = next.connections.filter(row => row.provider === 'github' && row.repositories.some(repo => repo.id === repositoryId))
      if (read === latestRead.current) { setData(next); setLoadFailed(false) }
    } catch (failure) {
      if (read !== latestRead.current) return
      const status = failure instanceof ConnectionError ? failure.status : 0
      if (status === 404) setData(null)
      else if (status === 403) setRefused(true)
      else setLoadFailed(true)
    }
  }, [provider, repositoryId])
  // It may be connected or changed in Management, another tab or by someone else meanwhile.
  useEffect(() => {
    const refresh = () => { void load() }
    refresh()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [load])
  useConnectionsAnnounced(useCallback(() => { setError(null); void load() }, [load]))

  if (refused) return answered ? null : <AskAdministrator provider={provider} />
  if (data === undefined) return loadFailed ? <Card provider={provider} state="failed" title={t(provider === 'github' ? 'connections.github.needed' : 'connections.card.needed')} error={t('connections.loadFailed')}
    action={<button type="button" className="fw-button" onClick={() => void load()}>{t('common.retry')}</button>} /> : null
  if (!data) return null

  const { state, reconnect } = agentConnection(data, host.agent)
  if (state === 'active') {
    const proceed = async () => {
      if (acting.current) return
      acting.current = true
      setError(null)
      setSent('sending')
      const result = await host.onContinue!(provider)
      acting.current = false
      setSent(result.accepted ? 'sent' : null)
      if (!result.accepted && result.failure) setError(sendFailureText(result.failure))
    }
    return <Card provider={provider} state="connected" title={t(github ? 'connections.github.connected' : 'connections.connected')} error={error}
      action={host.onContinue && !answered && sent !== 'sent' && <button type="button" data-connection-continue className="fw-button fw-button-primary" disabled={!!sent} onClick={() => void proceed()}>{t('connections.card.continue')}</button>} />
  }

  const start = async (replace?: CloudConnection) => {
    if (acting.current) return
    acting.current = true
    setError(null)
    try { await connect({ provider, agent: host.agent ?? undefined, replace }) } catch (failure) {
      setError(t(connectionErrorKey(failure)))
      if (connectionMoved(failure)) void load()
    } finally { acting.current = false }
  }
  const open = host.onOpenConnections && <button type="button" data-connection-open className="fw-button" onClick={host.onOpenConnections}>{t('connections.card.open')}</button>
  const obstacle = connectObstacle(data)
  if (state === 'not_allowed' || state === 'paused') {
    // Desktop and an access token still manage connections; a frame has no page for that.
    const unavailable = obstacle === 'management.connections.unavailable'
    return <Card provider={provider} state={state} action={unavailable ? null : open} title={t(github ? state === 'paused' ? 'connections.github.paused' : 'connections.github.notAllowed' : state === 'paused' ? 'connections.card.paused' : 'connections.card.notAllowed')}
      detail={t(unavailable ? obstacle : state === 'paused' ? 'connections.card.pausedHint' : 'connections.card.notAllowedHint')} />
  }

  const title = t(github ? state === 'none' ? 'connections.github.needed' : 'connections.github.reconnect' : state === 'none' ? 'connections.card.needed' : 'connections.card.reconnect')
  if (obstacle) return <Card provider={provider} state={state} title={title} detail={t(obstacle === 'connections.inBrowser' ? github ? 'connections.servicesBrowser' : 'connections.card.inBrowser' : github && obstacle === 'connections.needsAccount' ? 'connections.servicesAccount' : obstacle)} action={<ConnectionObstacleAction obstacle={obstacle} />} />
  if (state === 'none') return <Card provider={provider} state={state} title={title} detail={t(github ? 'connections.github.emptyHint' : 'connections.emptyHint')} error={error}
    action={<button type="button" data-connection-connect className="fw-button fw-button-primary" disabled={connecting} onClick={() => void start()}>{t(github ? 'connections.github.connect' : 'connections.connect')}</button>} />
  // With several, only the administrator knows which one to use.
  if (reconnect.length > 1) return <Card provider={provider} state={state} title={title} detail={t('connections.card.reconnectSeveral')} action={open} />
  const [broken] = reconnect
  return <Card provider={provider} state={state} title={title} error={error}
    detail={[connectionAccountName(broken), github ? t('connections.reconnectHint') : broken.reconnectReason && REASONS[broken.reconnectReason] && t(REASONS[broken.reconnectReason])].filter(Boolean).join(' · ')}
    action={<button type="button" data-connection-reconnect className="fw-button fw-button-primary" disabled={connecting} onClick={() => void start(broken)}>{t('connections.reconnect')}</button>} />
}

/** Under the turn that found no usable connection: what is wrong now, and the one step that helps. */
export default function ConnectionCard({ answered, provider, repositoryId }: CardProps) {
  const host = useContext(ConnectionCardContext)
  if (!host) return null
  if (host.admin) return <ManagedCard host={host} answered={answered} provider={provider} repositoryId={repositoryId} />
  return answered ? null : <AskAdministrator provider={provider} />
}
