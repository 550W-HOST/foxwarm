import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import {
  announceConnections, connectionAgentNames, connectionErrorKey, connectionMoved, connectionsRequest, connectObstacle, ConnectionError, useConnectService,
  type CloudConnections, type ConnectionCandidate,
} from '../cloudConnections'
import type { ConnectionArrival } from '../connectionReturn'
import { useI18n } from '../i18n/react'
import { formatEventTime } from '../i18n/format'
import type { PlainMessageKey } from '../i18n/core'
import GitHubSelection, { type RepositorySelection } from './GitHubSelection'
import FormDialog from './FormDialog'
import ConnectionAgents from './ConnectionAgents'

const READY = 'data-foxwarm-boot-ready'
/** The startup screen has left, so a dialog doesn't open over it. */
const useBootReady = () => useSyncExternalStore(notify => {
  const observer = new MutationObserver(notify)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: [READY] })
  return () => observer.disconnect()
}, () => document.documentElement.hasAttribute(READY))

// A ticket works once and for a minute: claim it on arrival, once, whatever remounts.
let claim: Promise<ConnectionCandidate> | undefined

/**
 * Finishes an authorization after the return from the service: choose the account and the Agents,
 * then save. Rendered once at the app root, so it opens over the place the user started from.
 */
export default function ConnectionReturnDialog({ arrival }: { arrival: ConnectionArrival }) {
  const { t } = useI18n()
  const ready = useBootReady()
  const { provider } = arrival
  const github = provider === 'github'
  const [selection, setSelection] = useState<RepositorySelection>({ installationId: '', repositoryIds: [] })
  const [checking, setChecking] = useState(false)
  const accountsId = useId()
  const { connect, connecting } = useConnectService()
  const [open, setOpen] = useState(true)
  const [grant, setGrant] = useState<ConnectionCandidate | null>(null)
  /** The authorization can't be used any more; only a new one helps. */
  const [ended, setEnded] = useState<PlainMessageKey | null>(null)
  const [error, setError] = useState<PlainMessageKey | null>(null)
  /** Undefined until the server answers; null where it offers no connections. */
  const [data, setData] = useState<CloudConnections | null>()
  const [loadFailed, setLoadFailed] = useState(false)
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  const [account, setAccount] = useState('')
  const [agents, setAgents] = useState<string[]>(arrival.agent ? [arrival.agent] : [])
  const [saving, setSaving] = useState(false)
  /** The new authorization being started; closing the dialog aborts it. */
  const attempt = useRef<AbortController | null>(null)
  const [starting, setStarting] = useState(false)
  // Over once it failed, stopped, or the browser restored this page after leaving.
  useEffect(() => { if (!starting && !connecting) attempt.current = null }, [starting, connecting])

  const load = useCallback(async () => {
    const next = await connectionsRequest('', undefined, provider).catch(failure => {
      if (failure instanceof ConnectionError && failure.status === 404) setData(null)
      throw failure
    })
    setData(next)
    setAgents(chosen => chosen.filter(id => next.agents.includes(id)))
    return next
  }, [provider])
  useEffect(() => {
    claim ??= connectionsRequest<ConnectionCandidate>('complete', { ticket: arrival.ticket }, provider)
    claim.then(result => {
      setGrant(result)
      if ('accounts' in result && result.accounts.length === 1) setAccount(result.accounts[0].id)
    }, failure => {
      setEnded(github && failure instanceof ConnectionError && failure.code === 'authorization_denied' ? 'connections.github.denied' : connectionErrorKey(failure))
      if (connectionMoved(failure)) announceConnections(false)
    })
    load().catch(() => { setLoadFailed(true); setError('connections.loadFailed') })
    void connectionAgentNames().then(setNames)
  }, [arrival, load])

  const replaces = grant?.replaces ?? arrival.replace
  const previous = data?.connections.find(row => row.id === replaces)

  const again = async () => {
    if (attempt.current) return
    const { signal } = attempt.current = new AbortController()
    setStarting(true)
    setError(null)
    try {
      // The connection may have changed or gone while the user was away.
      const next = await load()
      if (signal.aborted || connectObstacle(next)) return
      await connect({ provider, agent: arrival.agent, replace: next.connections.find(row => row.id === replaces), signal })
    } catch (failure) {
      setError(connectionErrorKey(failure))
      if (connectionMoved(failure)) announceConnections(false)
    } finally { setStarting(false) }
  }
  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      await connectionsRequest('confirm', { candidate: grant!.candidate, ...(github ? selection : { accountId: account }), agents }, provider)
      announceConnections(provider)
      setOpen(false)
    } catch (failure) {
      if (connectionMoved(failure)) announceConnections(false)
      const code = failure instanceof ConnectionError ? failure.code : undefined
      if (code === 'connection_not_found') {
        // Either the ten minutes are over or the connection being replaced was disconnected.
        const current = await load().catch(() => null)
        setEnded(current && replaces && !current.connections.some(row => row.id === replaces) ? 'connections.error.gone' : 'connections.error.expired')
      } else if (code === 'connection_changed' || code === 'invalid_candidate' || code === 'reconnect_required' || code === 'github_sso_required') setEnded(connectionErrorKey(failure))
      else {
        if (code === 'invalid_agent') await load().catch(() => {})
        setError(connectionErrorKey(failure))
      }
    } finally { setSaving(false) }
  }
  const close = () => {
    attempt.current?.abort()
    // Also when the answer is still on its way.
    void claim?.then(({ candidate }) => connectionsRequest('cancel', { candidate }, provider)).catch(() => {})
    setOpen(false)
  }

  if (!open || !ready) return null
  const obstacle = data === undefined ? null : connectObstacle(data)
  if (ended && obstacle) return <FormDialog data-connection-return="ended" title={t(github ? 'connections.github.ended' : 'connections.return.endedTitle')} submitLabel={t('common.close')} hideCancel onSubmit={close} onClose={close}>
    <p role="alert" className="text-fw-ui text-fw-text">{t(github && obstacle === 'connections.inBrowser' ? 'connections.servicesBrowser' : github && obstacle === 'connections.needsAccount' ? 'connections.servicesAccount' : obstacle)}</p>
  </FormDialog>
  if (ended && (data || loadFailed)) return <FormDialog data-connection-return="ended" title={t(github ? 'connections.github.ended' : 'connections.return.endedTitle')} submitLabel={t('connections.connectAgain')}
    canSubmit={!starting && !connecting} error={error && t(error)} onSubmit={() => void again()} onClose={close}>
    <p role="alert" className="text-fw-ui text-fw-text">{t(ended)}</p>
  </FormDialog>
  const several = !!grant && 'accounts' in grant && grant.accounts.length > 1
  return <FormDialog data-connection-return={grant ? 'choose' : 'checking'} title={t(github ? 'connections.github.title' : replaces ? 'connections.return.reconnectTitle' : 'connections.return.title')}
    submitLabel={github && !selection.repositoryIds.length ? null : t('common.save')} busy={saving} canSubmit={!!data && !starting && !connecting && (github ? !!selection.repositoryIds.length && !checking : !!account)} error={error && t(error)} onSubmit={() => void save()} onClose={close}>
    {!grant ? <p role="status" className="text-fw-control text-fw-text-muted">{t(github ? 'connections.github.checking' : 'connections.return.checking')}</p> : <>
      {'installations' in grant ? (!replaces || data) && <GitHubSelection grant={grant} previous={previous?.provider === 'github' ? previous : undefined} onBusy={setChecking} value={selection} onChange={next => { setSelection(next); setError(null) }}
        onEnd={setEnded} onSwitch={() => void again()} disabled={saving || starting || connecting} /> : <fieldset disabled={saving} aria-describedby={several ? accountsId : undefined}>
        <legend className="text-fw-control font-medium text-fw-text-strong">{t(several ? 'connections.chooseAccount' : 'connections.account')}</legend>
        {several ? <>
          <p id={accountsId} className="mt-1 text-fw-small text-fw-text-muted">{t('connections.reachesAll', { count: grant.accounts.length })}</p>
          <div className="mt-2 max-h-60 overflow-y-auto rounded-fw-md border border-fw-border">
            {grant.accounts.map(item => <label key={item.id} data-connection-account={item.id}
              className="flex min-h-11 cursor-pointer items-center gap-3 border-t border-fw-border px-3 py-1.5 first:border-t-0 hover:bg-fw-hover">
              <input type="radio" name="connection-account" value={item.id} checked={account === item.id} onChange={() => setAccount(item.id)} className="h-4 w-4 shrink-0 accent-fw-accent" />
              <span className="min-w-0 flex-1">
                <span className="block break-words text-fw-control text-fw-text-strong">{item.name}</span>
                <span className="block truncate font-mono text-fw-caption text-fw-text-muted" title={item.id}>{item.id}</span>
              </span>
              {previous?.accountId === item.id && <span className="shrink-0 text-fw-small text-fw-text-muted">{t('connections.current')}</span>}
            </label>)}
          </div>
        </> : <p data-connection-account={grant.accounts[0].id} className="mt-1 break-words text-fw-ui text-fw-text">{grant.accounts[0].name}</p>}
      </fieldset>}
      {(!github || selection.repositoryIds.length > 0) && <ConnectionAgents available={data?.agents ?? []} names={names} value={agents} onChange={setAgents} disabled={saving || checking || !data} previous={previous?.agents} />}
      {error === 'connections.loadFailed' && <button type="button" className="fw-button fw-button-compact" onClick={() => { setError(null); load().catch(() => setError('connections.loadFailed')) }}>{t('common.retry')}</button>}
      {'accounts' in grant && !grant.refreshable && <p data-connection-expiry className="text-fw-small text-fw-text-muted">{t('connections.endsAt', { time: formatEventTime(new Date(grant.expiresAt)) })}</p>}
      {(!github || selection.repositoryIds.length > 0) && <p className="text-fw-small text-fw-text-muted">{t(github ? 'connections.github.scope' : 'connections.shared')}</p>}
    </>}
  </FormDialog>
}
