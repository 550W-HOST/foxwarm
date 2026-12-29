// System › Nodes: every Node in one table. Sessions are not listed here (the Sidebar groups them
// by Node); each row's count opens the Sessions list filtered to that Node. Node IDs that Sessions
// still name but the directory no longer lists fold into one collapsed row at the bottom, paged when
// expanded; one that is still an Agent's start Node stays in the table, marked.
import { Fragment, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, EthernetPort, MoreHorizontal, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import { ManagementSectionActions } from '../management/sectionActions'
import type { Session } from './SessionListCore'
import { canReconnectNode, splitNodeRows, type NodeStartUse, type WebUiNodeTarget } from '../nodeTargets'
import { NodeTargetStatus } from './StatusBadge'
import NodeOnboardingModal, { useNodePendingApprovals } from './NodeOnboardingModal'
import NodeActionsModal from './NodeActionsModal'
import NodePortsDialog from './NodePortsDialog'
import PublishedPorts from './PublishedPorts'
import DesktopSharing from './DesktopSharing'
import { DESKTOP_SHARING_SERVICE } from '../desktopSharing'
import { canPreviewNode, type NodePreviewSupport } from '../nodePreviews'
import NodeLaunchActions, { type NodeLaunchHandlers } from './NodeLaunchActions'
import { nodeLaunchDefaultPath, type NodeLaunchContext } from '../nodeLaunch'
import { nodeAppPlatform } from '../nodeAppPairing'
import { getArchitectureSessionNodeId } from '../architectureOperations'
import { isSessionRuntimeActive } from '../sessionRuntimeState'
import { formatEventTime, formatRelativeTime } from '../i18n'
import { useI18n } from '../i18n/react'
import { useMasterNodeOffered } from '../masterNode'

/** Pane width below which the table becomes a two-line list. */
const NODE_TABLE_MIN_WIDTH = 640
const NO_START_NODES = new Map<string, NodeStartUse>()
/** Rows of the folded missing Nodes shown at a time. */
const MISSING_PAGE = 50

const NO_PREVIEWS: NodePreviewSupport = { enabled: false, master: false }

/** Code and Terminal on a Node row, opened like the Sidebar's Nodes menu does. */
export type SystemNodeLaunch = NodeLaunchHandlers & { current: NodeLaunchContext }

export default function SystemNodes({ nodes, previewSupport = NO_PREVIEWS, loaded = true, directoryLoaded = loaded, error, sessions, sessionCounts, startNodes = NO_START_NODES, phone, onNodesChanged, onShowSessions, launch, pending: sharedPending, onOpenConfig, onOpenPermissions }: {
  nodes: WebUiNodeTarget[]
  /** Opens Management › Config file from New nodes' address notice. */
  onOpenConfig?: () => void
  onOpenPermissions?: (nodeId: string) => void
  previewSupport?: NodePreviewSupport
  /** The first directory load has completed or failed; until then a Node it doesn't list is loading. */
  loaded?: boolean
  /** The directory has loaded successfully at least once, so a Node it doesn't list is gone. */
  directoryLoaded?: boolean
  error?: string | null
  /** Loaded Sessions, for the active count. */
  sessions: Session[]
  /** Sessions per Node across the installation. */
  sessionCounts: Map<string, number>
  /** Start Nodes by ID; one outside the directory stays in the table instead of being folded. */
  startNodes?: Map<string, NodeStartUse>
  phone: boolean
  onNodesChanged: () => Promise<void>
  onShowSessions: (nodeId: string) => void
  /** Row Code and Terminal actions; absent where the page can't open them. */
  launch?: SystemNodeLaunch
  /** Approvals already watched by the page, so this section doesn't poll a second time. */
  pending?: ReturnType<typeof useNodePendingApprovals>
}) {
  const { t, rich } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    setWidth(element.getBoundingClientRect().width)
    const observer = new ResizeObserver(entries => setWidth(entries[0].contentRect.width))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const narrow = phone || (width > 0 && width < NODE_TABLE_MIN_WIDTH)
  const [onboardingOpen, setOnboardingOpen] = useState(false)
  const [deleting, setDeleting] = useState<WebUiNodeTarget | null>(null)
  const [reconnecting, setReconnecting] = useState<WebUiNodeTarget | null>(null)
  const [menu, setMenu] = useState<{ node: WebUiNodeTarget; trigger: HTMLButtonElement } | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [portsNode, setPortsNode] = useState<WebUiNodeTarget | null>(null)
  const [missingOpen, setMissingOpen] = useState(false)
  const [missingShown, setMissingShown] = useState(MISSING_PAGE)
  const ownPending = useNodePendingApprovals(!sharedPending)
  const pending = sharedPending ?? ownPending
  const masterOffered = useMasterNodeOffered()
  const active = useMemo(() => {
    const result = new Map<string, number>()
    for (const session of sessions) if (isSessionRuntimeActive(session)) { const id = getArchitectureSessionNodeId(session, masterOffered); if (id) result.set(id, (result.get(id) || 0) + 1) }
    return result
  }, [sessions, masterOffered])
  // Sessions can name a Node the directory no longer lists.
  const { rows, folded, foldedSessions } = useMemo(() => splitNodeRows(nodes, sessionCounts, startNodes, { loaded, directoryLoaded }), [nodes, sessionCounts, startNodes, loaded, directoryLoaded])
  const foldedRows = missingOpen ? folded.slice(0, missingShown) : []
  const foldedMore = missingOpen ? Math.min(MISSING_PAGE, folded.length - foldedRows.length) : 0
  const online = nodes.filter(node => node.online).length
  const status = (node: WebUiNodeTarget) => <NodeTargetStatus node={node} />
  // A protocol explanation stays visible on the row, not only in its details.
  const protocolNote = (node: WebUiNodeTarget) => node.protocolMessage && node.protocolMessage !== 'upgrade required' ? <div className="mt-0.5 text-xs text-fw-warning" data-node-protocol-message>{node.protocolMessage}</div> : null
  // A start Node that no longer exists is a configuration problem; say whose it is.
  const startNote = (node: WebUiNodeTarget) => {
    const use = node.unavailable ? startNodes.get(node.id) : undefined
    if (!use) return null
    const text = [use.installation ? t('systemNodes.startNode.installation') : '', use.agents.length ? t('systemNodes.startNode.agents', { count: use.agents.length, agents: use.agents.join(', ') }) : ''].filter(Boolean).join(' · ')
    return <div className="mt-0.5 text-xs text-fw-warning" data-node-start-note>{text}</div>
  }
  const notes = (node: WebUiNodeTarget) => protocolNote(node) || startNote(node) ? <>{protocolNote(node)}{startNote(node)}</> : null
  // A Node is named once: its ID only when it differs from the display name, its type only when it
  // differs from both.
  const nodeId = (node: WebUiNodeTarget) => node.id !== node.displayName ? node.id : ''
  const nodeType = (node: WebUiNodeTarget) => {
    if (node.launch?.method === 'app') {
      const platform = nodeAppPlatform(node.launch.platform)
      return platform === 'windows' ? t('systemNodes.type.appWindows') : platform === 'macos' ? t('systemNodes.type.appMacos') : t('systemNodes.type.app')
    }
    return !node.unavailable && node.type !== node.id && node.type !== node.displayName ? node.type : ''
  }
  const lastSeen = (node: WebUiNodeTarget) => node.id === 'master' ? t('systemNodes.thisServer') : node.online ? t('systemNodes.connected') : node.lastSeenAt ? formatRelativeTime(node.lastSeenAt) : '—'
  const sessionsCell = (node: WebUiNodeTarget) => {
    const total = sessionCounts.get(node.id) || 0
    if (!total) return <span className="text-fw-text-muted">—</span>
    const running = active.get(node.id) || 0
    return <button type="button" data-node-sessions-link={node.id} onClick={() => onShowSessions(node.id)} className="whitespace-nowrap text-fw-accent hover:underline">{total}{running ? <span className="ml-1 text-fw-text-muted">{t('systemNodes.active', { count: running })}</span> : null}</button>
  }
  const launchActions = (node: WebUiNodeTarget) => launch ? <NodeLaunchActions node={node} path={nodeLaunchDefaultPath(node.id, launch.current)} onOpenCode={launch.onOpenCode} onOpenTerminal={launch.onOpenTerminal} /> : null
  const actions = (node: WebUiNodeTarget) => {
    const ports = canPreviewNode(node, previewSupport)
    const hasMenu = node.credentialManaged || (onOpenPermissions && !node.unavailable && !node.pending)
    if (!ports && !hasMenu) return null
    return <div className="flex items-center justify-end gap-0.5">
      {ports ? <button type="button" aria-label={t('previews.portsOn', { node: node.displayName })} data-tooltip={t('previews.ports')} data-node-ports-open={node.id}
        onClick={() => setPortsNode(node)}
        className="rounded-md p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text"><EthernetPort className="h-4 w-4" /></button> : null}
      {hasMenu ? <button type="button" aria-label={t('systemNodes.moreActions', { node: node.displayName })} data-tooltip aria-haspopup="menu" aria-expanded={menu?.node.id === node.id} data-node-menu={node.id}
        onClick={event => setMenu({ node, trigger: event.currentTarget })}
        className="fw-button fw-button-ghost fw-button-icon fw-button-compact"><MoreHorizontal className="h-4 w-4" /></button> : null}
    </div>
  }
  const menuEntries: ContextMenuEntry[] = menu ? [
    ...(onOpenPermissions ? [{ key: 'permissions', label: t('systemNodes.permissions'), icon: <ShieldCheck size={16} />, onSelect: () => onOpenPermissions(menu.node.id) }] : []),
    ...(canReconnectNode(menu.node) ? [{ key: 'reconnect', label: t('systemNodes.reconnect'), icon: <RefreshCw size={16} />, onSelect: () => setReconnecting(menu.node) }] : []),
    ...(menu.node.credentialManaged ? [{ key: 'delete', label: t('systemNodes.delete'), icon: <Trash2 size={16} />, danger: true, onSelect: () => setDeleting(menu.node) }] : []),
  ] : []
  const toggle = (node: WebUiNodeTarget) => <button type="button" aria-expanded={expanded === node.id} aria-label={t('systemNodes.details', { node: node.displayName })} data-tooltip onClick={() => setExpanded(expanded === node.id ? null : node.id)} className="rounded p-0.5 text-fw-text-muted hover:bg-fw-hover">{expanded === node.id ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}</button>
  const details = (node: WebUiNodeTarget) => expanded === node.id ? (
    <div className="flex flex-wrap items-center gap-1.5 py-1" data-node-details={node.id}>
      {node.id !== node.displayName ? <span className="break-all font-mono text-fw-small text-fw-text-muted">{node.id}</span> : null}
      {!node.online && !node.unavailable && !node.lastSeenAt && !Object.keys(node.services || {}).length && !node.portPublishing
        ? <span className="text-fw-small text-fw-text-muted">{t('systemNodes.offlineDetails')}</span> : null}
      {/* Desktop sharing has its own section below. */}
      {Object.entries(node.services || {}).filter(([name]) => name !== DESKTOP_SHARING_SERVICE).map(([name, version]) => <span key={name} className="rounded-fw-tag bg-fw-surface-sunken px-2 py-0.5 font-mono text-fw-caption text-fw-text-muted">{name} v{version}</span>)}
      {node.lastSeenAt ? <span className="text-fw-small text-fw-text-muted">{t('systemNodes.lastSeenAt', { time: formatEventTime(node.lastSeenAt) })}</span> : null}
      {node.unavailable ? <span className="text-fw-small text-fw-text-muted">{t('nodes.status.notInDirectory')}</span> : null}
      {node.services?.[DESKTOP_SHARING_SERVICE] || node.online && node.launch?.method === 'app' && nodeAppPlatform(node.launch.platform) ? <div className="min-w-0 basis-full"><DesktopSharing key={node.id} nodeId={node.id} nodeName={node.displayName} online={node.online} supported={!!node.services?.[DESKTOP_SHARING_SERVICE]} /></div> : null}
      {node.portPublishing ? <div className="min-w-0 basis-full"><PublishedPorts key={node.id} nodeId={node.id} narrow={narrow} /></div> : null}
    </div>
  ) : null
  // Folded rows are all known to be gone, so they leave out the status the fold row already states.
  const listItem = (node: WebUiNodeTarget, inFold = false) => (
    <li key={node.id} className="px-3 py-2.5" data-system-node-id={node.id}>
      <div className="flex items-center gap-2">
        {toggle(node)}
        <div className="min-w-0 flex-1"><div className={`truncate text-fw-ui font-medium ${inFold ? 'text-fw-text' : 'text-fw-text-strong'}`}>{node.displayName}</div>{node.unavailable ? null : <div className="mt-0.5 truncate text-fw-small text-fw-text-muted">{[nodeId(node), nodeType(node), lastSeen(node)].filter(Boolean).join(' · ')}</div>}{notes(node)}</div>
        {inFold ? null : status(node)}{launchActions(node)}{actions(node)}
      </div>
      <div className="mt-1 pl-6 text-fw-small text-fw-text-muted">{rich('systemNodes.sessionsCell', { sessions: sessionsCell(node) })}</div>
      <div className="pl-6">{details(node)}</div>
    </li>
  )
  const tableRow = (node: WebUiNodeTarget, inFold = false) => (
    <Fragment key={node.id}>
      <tr className="align-middle hover:bg-fw-hover/50" data-system-node-id={node.id}>
        <td className="px-4 py-2"><div className="flex items-center gap-1.5">{toggle(node)}<span className={`text-fw-ui font-medium ${inFold ? 'text-fw-text' : 'text-fw-text-strong'}`}>{node.displayName}</span>{nodeId(node) ? <span className="font-mono text-fw-small text-fw-text-muted">{node.id}</span> : null}</div>{notes(node) ? <div className="pl-6">{notes(node)}</div> : null}</td>
        <td className="px-3 py-2">{inFold ? null : status(node)}</td>
        <td className="px-3 py-2 text-fw-text-muted">{nodeType(node)}</td>
        <td className="px-3 py-2 text-fw-text-muted">{lastSeen(node)}</td>
        <td className="px-3 py-2">{sessionsCell(node)}</td>
        <td className="px-2 py-2"><div className="flex items-center justify-end gap-0.5">{launchActions(node)}{actions(node)}</div></td>
      </tr>
      {expanded === node.id ? <tr className="!border-t-0"><td colSpan={6} className="px-4 pb-2 pl-10">{details(node)}</td></tr> : null}
    </Fragment>
  )
  // The folded IDs: one row with their count, expanding to pages of ordinary rows.
  const missingToggle = (
    <button type="button" aria-expanded={missingOpen} data-system-node-missing={folded.length} onClick={() => setMissingOpen(open => !open)}
      className="flex w-full min-w-0 items-center gap-1.5 text-left text-xs text-fw-text-muted hover:text-fw-text">
      <span className="rounded p-0.5">{missingOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}</span>
      <span className="text-sm font-medium">{t('systemNodes.missing.nodes', { count: folded.length })}</span>{' '}
      <span className="truncate">· {t('systemNodes.missing.sessions', { count: foldedSessions })}</span>
    </button>
  )
  const missingMore = (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <button type="button" data-system-node-missing-more onClick={() => setMissingShown(shown => shown + MISSING_PAGE)} className="font-medium text-fw-accent hover:underline">{t('systemNodes.missing.more', { count: foldedMore })}</button>
      <span className="text-fw-text-muted">{t('systemNodes.missing.shown', { shown: foldedRows.length, total: folded.length })}</span>
    </div>
  )
  return (
    <div ref={ref} className="pb-4" data-node-surface>
      <ManagementSectionActions>
        <button type="button" data-node-onboarding-open onClick={() => setOnboardingOpen(true)} aria-label={t('nodes.addNodes')} data-tooltip className="fw-button fw-button-primary fw-button-compact"><Plus className="h-4 w-4" /><span className="management-action-label">{t('nodes.addNodes')}</span></button>
      </ManagementSectionActions>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 px-1">
        <p className="text-fw-small tabular-nums text-fw-text-muted" data-system-summary="nodes">{t('systemNodes.summary', { online, total: nodes.length })}</p>
        {pending.total > 0 && !pending.error ? <button type="button" onClick={() => setOnboardingOpen(true)} className="text-fw-small font-medium text-fw-accent hover:underline" data-node-pending-count>{t('nodes.pendingApprovals', { count: pending.total })}</button> : null}
      </div>
      {error || pending.error ? <p role="alert" className="mb-2 text-fw-control text-fw-danger">{error || pending.error}</p> : null}
      <div className="rounded-fw-md border border-fw-border bg-fw-surface">
        {narrow ? (
          <ul className="divide-y divide-fw-border-muted" data-system-node-table="list">
            {rows.map(node => listItem(node))}
            {folded.length ? <li className="px-3 py-2.5">{missingToggle}</li> : null}
            {foldedRows.map(node => listItem(node, true))}
            {foldedMore > 0 ? <li className="px-3 py-2 pl-9">{missingMore}</li> : null}
          </ul>
        ) : (
          <table className="w-full text-left text-fw-control" data-system-node-table="table">
            <thead className="text-fw-small text-fw-text-muted">
              <tr className="border-b border-fw-border-muted"><th className="px-4 py-2 font-medium">{t('systemNodes.column.node')}</th><th className="px-3 py-2 font-medium">{t('systemNodes.column.status')}</th><th className="px-3 py-2 font-medium">{t('systemNodes.column.type')}</th><th className="px-3 py-2 font-medium">{t('systemNodes.column.lastSeen')}</th><th className="px-3 py-2 font-medium">{t('systemNodes.column.sessions')}</th><th className="px-2 py-2"><span className="sr-only">{t('systemNodes.column.actions')}</span></th></tr>
            </thead>
            <tbody className="divide-y divide-fw-border-muted">
              {rows.map(node => tableRow(node))}
              {folded.length ? <tr><td colSpan={6} className="px-4 py-2">{missingToggle}</td></tr> : null}
              {foldedRows.map(node => tableRow(node, true))}
              {foldedMore > 0 ? <tr><td colSpan={6} className="px-4 py-2 pl-10">{missingMore}</td></tr> : null}
            </tbody>
          </table>
        )}
      </div>
      <ContextMenu open={!!menu} entries={menuEntries} anchor={menu?.trigger} preferredPlacement="bottom-end"
        onClose={() => { const trigger = menu?.trigger; setMenu(null); if (trigger?.isConnected) trigger.focus() }} />
      {deleting ? <NodeActionsModal key={deleting.id} node={deleting} onClose={() => setDeleting(null)} onNodesChanged={onNodesChanged} /> : null}
      {portsNode ? <NodePortsDialog key={portsNode.id} node={portsNode} onClose={() => setPortsNode(null)} /> : null}
      {onboardingOpen || reconnecting ? <NodeOnboardingModal key={reconnecting?.id ?? ''} pending={pending} reconnect={reconnecting ?? undefined} onClose={() => { setOnboardingOpen(false); setReconnecting(null) }} onNodesChanged={onNodesChanged} nodes={nodes} onOpenConfig={onOpenConfig} /> : null}
    </div>
  )
}
