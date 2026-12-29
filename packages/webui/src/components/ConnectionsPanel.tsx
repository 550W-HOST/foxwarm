import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Cloud, Github, ExternalLink, MoreHorizontal, Pause, Pencil, Play, Plus, RefreshCw, Unplug } from 'lucide-react'
import { accountLoginId } from '../accountLogin'
import {
  announceConnections, connectionAccountName as accountName, connectionAgentNames, connectionErrorKey, connectionMoved, connectionsPlace, connectionsRequest, connectsInBrowser, useConnectService, useConnectionsAnnounced,
  serviceConnections, type CloudConnection, type GitHubRepository,
} from '../cloudConnections'
import type { ConnectionProvider } from '../connectionReturn'
import type { PlainMessageKey } from '../i18n/core'
import { formatEventTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { ManagementSectionActions } from '../management/sectionActions'
import { useConfirm } from './ConfirmDialog'
import ConnectionAgents from './ConnectionAgents'
import ConnectionObstacleAction from './ConnectionObstacleAction'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import EmptyState from './EmptyState'
import FormDialog from './FormDialog'
import { memberName, membersRequest, type Members } from './MemberAccessDialog'
import SetupLoadState from './SetupLoadState'
import { StatusBadge } from './StatusBadge'

const notices = {
  connected: 'connections.connected', disconnected: 'connections.disconnected',
  'github.connected': 'connections.github.connected', 'github.disconnected': 'connections.github.disconnected',
} as const
const STATUS = {
  active: { label: 'connections.status.active', tone: 'success' },
  paused: { label: 'connections.status.paused', tone: 'warning' },
  reconnect: { label: 'connections.status.reconnect', tone: 'warning' },
} as const
const CLOUDFLARE_PROFILE = 'https://dash.cloudflare.com/profile'
const bannerClass = 'flex flex-wrap items-center gap-x-4 gap-y-2 rounded-fw-md border px-3 py-2 text-fw-control'
const warningClass = `${bannerClass} border-fw-warning-border bg-fw-warning-surface text-fw-warning`
const alertClass = `${bannerClass} border-fw-danger-border bg-fw-danger-surface text-fw-danger`

function RepositoryList({ repositories }: { repositories: GitHubRepository[] }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const visible = expanded ? repositories : repositories.slice(0, 5)
  return <p data-github-scope className="break-words text-fw-control text-fw-text">
    {visible.map(repo => repo.fullName).join(t('connections.listSeparator'))}
    {repositories.length > 5 && <button type="button" className="ml-2 text-fw-accent hover:underline" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t('connections.github.less') : t('connections.github.more', { count: repositories.length - 5 })}
    </button>}
  </p>
}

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

/** Management › Connected services: the authorizations this space's Agents may use. */
export default function ConnectionsPanel({ refreshRequest = 0, headerActions }: { refreshRequest?: number; headerActions?: ReactNode }) {
  const { t } = useI18n()
  const [data, setData] = useState<Awaited<ReturnType<typeof serviceConnections>> | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map())
  const [people, setPeople] = useState<ReadonlyMap<string, string>>(new Map())
  const [error, setError] = useState<PlainMessageKey | null>(null)
  const [notice, setNotice] = useState<keyof typeof notices | 'unconfirmed' | null>(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<CloudConnection | null>(null)
  const [menu, setMenu] = useState<{ connection: CloudConnection; trigger: HTMLButtonElement } | null>(null)
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const { confirm, dialog } = useConfirm()
  const { connect, connecting } = useConnectService()
  const inBrowser = connectsInBrowser()

  // A refresh answered after a change must not restore the previous list.
  const latestRead = useRef(0)
  const load = useCallback(async () => {
    const read = ++latestRead.current
    try {
      const next = await serviceConnections()
      if (read !== latestRead.current) return
      setData(next)
      setLoadFailed(next.failed)
    } catch { if (read === latestRead.current) setLoadFailed(true) }
  }, [])
  useEffect(() => {
    void load()
    void connectionAgentNames().then(setNames)
    void membersRequest().then((members: Members) => setPeople(new Map(members.members.map(member => [member.account.id, memberName(member.account)]))), () => {})
  }, [load, refreshRequest])
  useConnectionsAnnounced(useCallback(saved => { if (saved === undefined) return; setError(null); setNotice(saved === 'github' ? 'github.connected' : saved ? 'connected' : null); void load() }, [load]))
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
      const result = await connectionsRequest<{ revoked?: boolean }>(action, { id: connection.id, version: connection.version, ...body }, connection.provider)
      announceConnections()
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
      title: t(connection.provider === 'github' ? 'connections.github.disconnectTitle' : 'connections.disconnectTitle'), confirmLabel: t('connections.disconnect'),
      body: <><p className="font-medium text-fw-text-strong">{accountName(connection)}</p><p className="mt-1 text-fw-text-muted">{t(connection.provider === 'github' ? 'connections.github.disconnectBody' : 'connections.disconnectBody')}</p></>,
    })) return
    const { result, key } = await change('disconnect', connection)
    setError(key ?? null)
    if (result) setNotice(connection.provider === 'github' ? 'github.disconnected' : result.revoked ? 'disconnected' : 'unconfirmed')
  }
  const start = async (replace?: CloudConnection, provider = replace?.provider ?? data!.enabled[0]) => {
    setError(null)
    setNotice(null)
    try { await connect({ provider, place: connectionsPlace(), replace }) } catch (failure) {
      setError(connectionErrorKey(failure))
      if (connectionMoved(failure)) void load()
    }
  }

  const canConnect = !!data?.canConnect && !inBrowser
  const multiple = data?.enabled.length === 2
  const hasGitHub = data?.enabled.includes('github')
  const label = t(multiple ? 'connections.connectService' : hasGitHub ? 'connections.github.connect' : 'connections.connect')
  const connectButton = canConnect ? <button type="button" data-connection-connect className="fw-button fw-button-primary fw-button-compact" aria-label={label} data-tooltip
    disabled={busy || connecting} aria-haspopup={multiple ? 'menu' : undefined} aria-expanded={multiple ? !!trigger : undefined}
    onClick={event => multiple ? setTrigger(event.currentTarget) : void start()}><Plus size={16} /><span className="management-action-label">{label}</span></button> : null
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
    <ContextMenu open={!!trigger} anchor={trigger ?? undefined} preferredPlacement="bottom-end" onClose={() => { trigger?.focus(); setTrigger(null) }}
      entries={(data?.enabled ?? []).map((provider: ConnectionProvider) => ({ key: provider, label: provider === 'github' ? 'GitHub' : 'Cloudflare',
        icon: provider === 'github' ? <Github size={16} /> : <Cloud size={16} />, onSelect: () => void start(undefined, provider) }))} />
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
    </div> : notice && <p role="status" className="text-fw-control text-fw-success">{t(notices[notice])}</p>}
    {loadFailed && <div role="alert" data-connections-load-failed className={alertClass}>
      <span>{t('connections.loadFailed')}</span><button type="button" className="underline" onClick={() => void load()}>{t('common.retry')}</button>
    </div>}
    {!data && !loadFailed && <SetupLoadState error={null} onRetry={() => {}} />}
    {data && <>
      {inBrowser ? <div data-connections-browser className={`${bannerClass} border-fw-border bg-fw-surface text-fw-text`}>
        <p className="min-w-0 flex-1 basis-80">{t(hasGitHub ? 'connections.servicesBrowser' : 'connections.inBrowser')}</p>
        <ConnectionObstacleAction obstacle="connections.inBrowser" />
      </div> : !data.canConnect && <div data-connections-account className={`${bannerClass} border-fw-border bg-fw-surface text-fw-text`}>
        <p className="min-w-0 flex-1 basis-80">{t(hasGitHub ? 'connections.servicesAccount' : 'connections.needsAccount')}</p>
        <ConnectionObstacleAction obstacle="connections.needsAccount" />
      </div>}
      {data.connections.length ? <>
        <p className="text-fw-control text-fw-text-muted">{t('connections.shared')}</p>
        <ul className="overflow-hidden rounded-fw-md border border-fw-border bg-fw-surface" aria-label={t('management.section.connections')}>
          {data.connections.map(connection => {
            const { id, status, agents, createdBy } = connection
            const github = connection.provider === 'github'
            const name = accountName(connection)
            const others = github ? [] : connection.accounts.filter(account => account.id !== connection.accountId)
            const by = createdBy === accountLoginId() ? t('connections.byYou') : people.has(createdBy) ? t('connections.by', { name: people.get(createdBy)! }) : null
            const actions = t('connections.actions', { name })
            return <li key={id} data-connection={id} data-connection-status={status} className={`flex items-start gap-3 border-t border-fw-border px-3 py-3 first:border-t-0 ${menu?.connection.id === id ? 'bg-fw-hover' : ''}`}>
              <span aria-hidden="true" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-fw-md border border-fw-border bg-fw-surface-sunken text-fw-text">{github ? <Github size={18} /> : <Cloud size={18} />}</span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 break-words text-fw-ui font-medium text-fw-text-strong">{name}</span>
                  <StatusBadge tone={STATUS[status].tone}>{t(STATUS[status].label)}</StatusBadge>
                </div>
                <p className="text-fw-small text-fw-text-muted">{[github ? 'GitHub' : 'Cloudflare', by].filter(Boolean).join(' · ')}</p>
                {github && <RepositoryList repositories={connection.repositories} />}
                <p data-connection-uses className="break-words text-fw-control text-fw-text">{agents.length ? t('connections.usedBy', { agents: agents.map(agent => names.get(agent) ?? agent).join(t('connections.listSeparator')) }) : t('connections.usedByNone')}</p>
                {others.length > 0 && <p data-connection-others className="break-words text-fw-control text-fw-text">{t('connections.alsoReaches', { accounts: others.map(account => account.name).join(t('connections.listSeparator')) })}</p>}
                {status === 'reconnect' ? <p className="text-fw-control text-fw-warning">{t('connections.reconnectHint')}</p>
                  : !github && !connection.refreshable && <p data-connection-expiry className="text-fw-control text-fw-warning">{t('connections.endsAt', { time: formatEventTime(new Date(connection.expiresAt)) })}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {status === 'reconnect' && canConnect && <button type="button" data-connection-reconnect className="fw-button fw-button-compact" disabled={busy || connecting} onClick={() => void start(connection)}>{t('connections.reconnect')}</button>}
                {status === 'paused' && <button type="button" data-connection-resume className="fw-button fw-button-compact" disabled={busy} onClick={() => void pause(connection, false)}>{t('connections.resume')}</button>}
                <button type="button" data-connection-menu className="fw-button fw-button-ghost fw-button-icon fw-button-compact" disabled={busy || connecting} aria-label={actions} data-tooltip aria-haspopup="menu" aria-expanded={menu?.connection.id === id}
                  onClick={event => setMenu({ connection, trigger: event.currentTarget })}><MoreHorizontal size={16} /></button>
              </div>
            </li>
          })}
        </ul>
      </> : <EmptyState icon={<Cloud />} title={t('connections.empty')} description={<>{t(multiple ? 'connections.allHint' : hasGitHub ? 'connections.github.emptyHint' : 'connections.emptyHint')}<br />{t('connections.shared')}</>} action={connectButton} />}
    </>}
  </div>
}
