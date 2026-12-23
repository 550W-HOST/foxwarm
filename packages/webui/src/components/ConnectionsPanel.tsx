import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Cloud, ExternalLink, MoreHorizontal, Pause, Pencil, Play, Plus, RefreshCw, Unplug } from 'lucide-react'
import { accountLoginId, signOutAccount } from '../accountLogin'
import {
  connectionAgentNames, connectionErrorKey, connectionMoved, connectionsPlace, connectionsRequest, connectsInBrowser, useConnectCloudflare, useConnectionsAnnounced,
  type CloudConnection, type CloudConnections,
} from '../cloudConnections'
import { useAccountsUrl } from '../cloudSpace'
import type { PlainMessageKey } from '../i18n/core'
import { formatEventTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { ManagementSectionActions } from '../management/sectionActions'
import { useConfirm } from './ConfirmDialog'
import ConnectionAgents from './ConnectionAgents'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import EmptyState from './EmptyState'
import FormDialog from './FormDialog'
import { memberName, membersRequest, type Members } from './MemberAccessDialog'
import SetupLoadState from './SetupLoadState'
import { StatusBadge } from './StatusBadge'

const STATUS = {
  active: { label: 'connections.status.active', tone: 'success' },
  paused: { label: 'connections.status.paused', tone: 'warning' },
  reconnect: { label: 'connections.status.reconnect', tone: 'warning' },
} as const
const CLOUDFLARE_PROFILE = 'https://dash.cloudflare.com/profile'
const bannerClass = 'flex flex-wrap items-center gap-x-4 gap-y-2 rounded-fw-md border px-3 py-2 text-fw-control'
const warningClass = `${bannerClass} border-fw-warning-border bg-fw-warning-surface text-fw-warning`
const alertClass = `${bannerClass} border-fw-danger-border bg-fw-danger-surface text-fw-danger`

function EditAgents({ connection, available, names, onClose, onSave }: {
  connection: CloudConnection
  available: readonly string[]
  names: ReadonlyMap<string, string>
  onClose: () => void
  onSave: (agents: string[]) => Promise<PlainMessageKey | null>
}) {
  const { t } = useI18n()
  const [agents, setAgents] = useState(connection.agents)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<PlainMessageKey | null>(null)
  const changed = [...agents].sort().join('\n') !== [...connection.agents].sort().join('\n')
  return <FormDialog data-connection-edit title={t('connections.editAgents')} description={accountName(connection)} submitLabel={t('common.save')}
    busy={busy} canSubmit={changed} error={error && t(error)} onClose={onClose}
    onSubmit={() => { setBusy(true); setError(null); void onSave(agents).then(failure => { setError(failure); setBusy(false) }) }}>
    <ConnectionAgents available={available} names={names} value={agents} onChange={setAgents} disabled={busy} />
  </FormDialog>
}

const accountName = (connection: CloudConnection) => connection.accounts.find(account => account.id === connection.accountId)?.name ?? connection.accountId

/** Management › Connected services: the Cloudflare authorizations this space's Agents may use. */
export default function ConnectionsPanel({ refreshRequest = 0, headerActions }: { refreshRequest?: number; headerActions?: ReactNode }) {
  const { t } = useI18n()
  const [data, setData] = useState<CloudConnections | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  const [people, setPeople] = useState<ReadonlyMap<string, string>>(new Map())
  const [error, setError] = useState<PlainMessageKey | null>(null)
  const [notice, setNotice] = useState<'connected' | 'disconnected' | 'unconfirmed' | null>(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<CloudConnection | null>(null)
  const [menu, setMenu] = useState<{ connection: CloudConnection; trigger: HTMLButtonElement } | null>(null)
  const { confirm, dialog } = useConfirm()
  const { connect, connecting } = useConnectCloudflare()
  const accountsUrl = useAccountsUrl()
  const inBrowser = connectsInBrowser()

  // A refresh answered after a change must not restore the previous list.
  const latestRead = useRef(0)
  const load = useCallback(async () => {
    const read = ++latestRead.current
    try {
      const next = await connectionsRequest()
      if (read !== latestRead.current) return
      setData(next)
      setLoadFailed(false)
    } catch { if (read === latestRead.current) setLoadFailed(true) }
  }, [])
  useEffect(() => {
    void load()
    void connectionAgentNames().then(setNames)
    void membersRequest().then((members: Members) => setPeople(new Map(members.members.map(member => [member.account.id, memberName(member.account)]))), () => {})
  }, [load, refreshRequest])
  useConnectionsAnnounced(useCallback(saved => { setError(null); setNotice(saved ? 'connected' : null); void load() }, [load]))
  // The connection is made in the browser meanwhile.
  useEffect(() => {
    if (!inBrowser) return
    const refresh = () => { void load() }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [inBrowser, load])

  /** Runs one change and rereads the list; a failure another administrator caused is explained on the page. */
  const change = async (action: 'update' | 'disconnect', connection: CloudConnection, body: object = {}) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const result = await connectionsRequest<{ revoked?: boolean }>(action, { id: connection.id, version: connection.version, ...body })
      await load()
      return { result }
    } catch (failure) {
      const key = connectionErrorKey(failure)
      const moved = connectionMoved(failure)
      if (moved) await load()
      return { key, moved }
    } finally { setBusy(false) }
  }
  const pause = async (connection: CloudConnection, paused: boolean) => { setError((await change('update', connection, { paused })).key ?? null) }
  const disconnect = async (connection: CloudConnection) => {
    if (!await confirm({
      title: t('connections.disconnectTitle'), confirmLabel: t('connections.disconnect'),
      body: <><p className="font-medium text-fw-text-strong">{accountName(connection)}</p><p className="mt-1 text-fw-text-muted">{t('connections.disconnectBody')}</p></>,
    })) return
    const { result, key } = await change('disconnect', connection)
    setError(key ?? null)
    if (result) setNotice(result.revoked ? 'disconnected' : 'unconfirmed')
  }
  const start = async (replace?: CloudConnection) => {
    setError(null)
    setNotice(null)
    try { await connect({ place: connectionsPlace(), replace }) } catch (failure) {
      setError(connectionErrorKey(failure))
      if (connectionMoved(failure)) void load()
    }
  }

  const canConnect = !!data?.canConnect && !inBrowser
  const label = t('connections.connect')
  const connectButton = canConnect ? <button type="button" data-connection-connect className="fw-button fw-button-primary fw-button-compact" aria-label={label} title={label}
    disabled={busy || connecting} onClick={() => void start()}><Plus size={16} /><span className="management-action-label">{label}</span></button> : null
  const menuEntries = (row: CloudConnection): ContextMenuEntry[] => [
    { key: 'agents', label: t('connections.editAgentsAction'), icon: <Pencil size={16} />, onSelect: () => { setError(null); setNotice(null); setEditing(row) } },
    ...(row.status === 'active' ? [{ key: 'pause', label: t('connections.pause'), icon: <Pause size={16} />, onSelect: () => void pause(row, true) }] : []),
    ...(row.status === 'paused' ? [{ key: 'resume', label: t('connections.resume'), icon: <Play size={16} />, onSelect: () => void pause(row, false) }] : []),
    ...(canConnect ? [{ key: 'reconnect', label: t('connections.reconnect'), icon: <RefreshCw size={16} />, onSelect: () => void start(row) }] : []),
    { key: 'disconnect', label: t('connections.disconnectAction'), icon: <Unplug size={16} />, danger: true, onSelect: () => void disconnect(row) },
  ]

  return <div className="flex flex-col gap-4" data-setup-connections>
    <ManagementSectionActions>{headerActions}{connectButton}</ManagementSectionActions>
    {dialog}
    {editing && <EditAgents connection={editing} available={data!.agents} names={names} onClose={() => setEditing(null)} onSave={async agents => {
      const { key, moved } = await change('update', editing, { agents })
      if (key && !moved) return key
      setEditing(null)
      setError(key ?? null)
      return null
    }} />}
    <ContextMenu open={!!menu} entries={menu ? menuEntries(menu.connection) : []} anchor={menu?.trigger} preferredPlacement="bottom-end" onClose={() => { menu?.trigger.focus(); setMenu(null) }} />
    {error && <p role="alert" className={alertClass}>{t(error)}</p>}
    {notice === 'unconfirmed' ? <div role="alert" data-connection-unconfirmed className={warningClass}>
      <p className="min-w-0 flex-1 basis-80">{t('connections.unconfirmed')}</p>
      <a href={CLOUDFLARE_PROFILE} target="_blank" rel="noopener noreferrer" className="fw-button fw-button-compact"><ExternalLink size={16} />{t('connections.openCloudflare')}</a>
    </div> : notice && <p role="status" className="text-fw-control text-fw-success">{t(notice === 'connected' ? 'connections.connected' : 'connections.disconnected')}</p>}
    {loadFailed && <div role="alert" data-connections-load-failed className={alertClass}>
      <span>{t('connections.loadFailed')}</span><button type="button" className="underline" onClick={() => void load()}>{t('common.retry')}</button>
    </div>}
    {!data && !loadFailed && <SetupLoadState error={null} onRetry={() => {}} />}
    {data && <>
      {inBrowser ? <div data-connections-browser className={`${bannerClass} border-fw-border bg-fw-surface text-fw-text`}>
        <p className="min-w-0 flex-1 basis-80">{t('connections.inBrowser')}</p>
        {accountsUrl && <a href={accountsUrl} target="_blank" rel="noopener noreferrer" className="fw-button fw-button-compact"><ExternalLink size={16} />{t('connections.openBrowser')}</a>}
      </div> : !data.canConnect && <div data-connections-account className={`${bannerClass} border-fw-border bg-fw-surface text-fw-text`}>
        <p className="min-w-0 flex-1 basis-80">{t('connections.needsAccount')}</p>
        <button type="button" className="fw-button fw-button-compact" onClick={() => void signOutAccount()}>{t('connections.useAccount')}</button>
      </div>}
      {data.connections.length ? <>
        <p className="text-fw-control text-fw-text-muted">{t('connections.shared')}</p>
        <ul className="overflow-hidden rounded-fw-md border border-fw-border bg-fw-surface" aria-label={t('management.section.connections')}>
          {data.connections.map(connection => {
            const { id, status, accounts, agents, refreshable, expiresAt, createdBy } = connection
            const name = accountName(connection)
            const others = accounts.filter(account => account.id !== connection.accountId)
            const by = createdBy === accountLoginId() ? t('connections.byYou') : people.has(createdBy) ? t('connections.by', { name: people.get(createdBy)! }) : null
            const actions = t('connections.actions', { name })
            return <li key={id} data-connection={id} data-connection-status={status} className={`flex items-start gap-3 border-t border-fw-border px-3 py-3 first:border-t-0 ${menu?.connection.id === id ? 'bg-fw-hover' : ''}`}>
              <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-fw-md border border-fw-border bg-fw-surface-sunken text-fw-text"><Cloud size={18} /></span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 break-words text-fw-ui font-medium text-fw-text-strong">{name}</span>
                  <StatusBadge tone={STATUS[status].tone}>{t(STATUS[status].label)}</StatusBadge>
                </div>
                <p className="text-fw-small text-fw-text-muted">{['Cloudflare', by].filter(Boolean).join(' · ')}</p>
                <p data-connection-uses className="break-words text-fw-control text-fw-text">{agents.length ? t('connections.usedBy', { agents: agents.map(agent => names.get(agent) ?? agent).join(t('connections.listSeparator')) }) : t('connections.usedByNone')}</p>
                {others.length > 0 && <p data-connection-others className="break-words text-fw-control text-fw-text">{t('connections.alsoReaches', { accounts: others.map(account => account.name).join(t('connections.listSeparator')) })}</p>}
                {status === 'reconnect' ? <p className="text-fw-control text-fw-warning">{t('connections.reconnectHint')}</p>
                  : !refreshable && <p data-connection-expiry className="text-fw-control text-fw-warning">{t('connections.endsAt', { time: formatEventTime(new Date(expiresAt)) })}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {status === 'reconnect' && canConnect && <button type="button" data-connection-reconnect className="fw-button fw-button-compact" disabled={busy || connecting} onClick={() => void start(connection)}>{t('connections.reconnect')}</button>}
                {status === 'paused' && <button type="button" data-connection-resume className="fw-button fw-button-compact" disabled={busy} onClick={() => void pause(connection, false)}>{t('connections.resume')}</button>}
                <button type="button" data-connection-menu className="fw-button fw-button-ghost fw-button-icon fw-button-compact" disabled={busy || connecting} aria-label={actions} title={actions} aria-haspopup="menu" aria-expanded={menu?.connection.id === id}
                  onClick={event => setMenu({ connection, trigger: event.currentTarget })}><MoreHorizontal size={16} /></button>
              </div>
            </li>
          })}
        </ul>
      </> : <EmptyState icon={<Cloud />} title={t('connections.empty')} description={<>{t('connections.emptyHint')}<br />{t('connections.shared')}</>} action={connectButton} />}
    </>}
  </div>
}
