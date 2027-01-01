import { createPortal } from 'react-dom'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, Download, Link, Plus, RefreshCw, X } from 'lucide-react'
import { onDownloadLinkClick } from './downloadShared'
import AndroidPairingDetails from './AndroidPairingDetails'
import NodeAppPairing from './NodeAppPairing'
import { nodeAppPairingLink, openNodeAppPairingLink, uniqueNodeName } from '../nodeAppPairing'
import NodeSetupQr from './NodeSetupQr'
import NodeAddressNotice, { NodePublicAddressNotice } from './NodeAddressNotice'
import { copyTextToClipboard } from '../clipboard'
import NodeNetworkAccess, { useNetworkAccess } from './NodeNetworkAccess'
import CopyLine from './CopyLine'
import SegmentedControl from './SegmentedControl'
import NodePendingList, { type PendingRequest } from './NodePendingList'
import { blockedElsewhere, networkAccessView, onMainComputer, usesPublicListener, waitsForSwitch, type NodeSetupListener } from '../nodeSetupAddress'
import { API_BASE_PATH } from '../config'
import Select from './Select'
import { useBackdropDismiss } from './backdropDismiss'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import { NODE_SETUP_PLATFORMS, detectNodeSetupPlatform, nodeSetupFromLaunch, nodeSetupPlatform, type NodeSetupMethod, type NodeSetupPlatformId } from '../nodeSetupPlatforms'
import NodeReconnectPanel, { type NodeLaunchCommand } from './NodeReconnectPanel'
import { canReconnectNode, type WebUiNodeTarget } from '../nodeTargets'

/**
 * Short public addresses of the app downloads, for typing on the computer that becomes a Node.
 * The website redirects them to the newest app; the download button here links Main's own channel.
 */
const APP_DOWNLOAD_PAGES = { windows: 'https://foxwarm.net/node/windows', macos: 'https://foxwarm.net/node/macos' }

/** The address this page is open at, which Main turns into one another computer can use. */
const browserUrl = () => `${window.location.origin}${API_BASE_PATH.slice(0, -4)}`

const BROWSER_PACKAGES = [{ value: 'chrome', label: 'Chrome / Chromium' }, { value: 'firefox', label: 'Firefox 153+' }]

type PendingPage = { items: PendingRequest[]; total: number; nextOffset: number | null }
type Commands = Record<string, string>
type CreatedNode = { nodeId: string; baseUrl: string; authToken: string; commands: Commands; androidPairing: { type: string; version: number; baseUrl: string; nodeId: string; authToken: string } }

/** Poll interval while someone looks at the approvals: the Nodes menu, System › Nodes or New nodes. */
export const PENDING_APPROVALS_WATCHED_MS = 5_000
/** Poll interval of a background poller while only an indicator needs the count. */
export const PENDING_APPROVALS_BACKGROUND_MS = 30_000

export function pendingApprovalsInterval(background: boolean, watched: boolean): number {
  return background && !watched ? PENDING_APPROVALS_BACKGROUND_MS : PENDING_APPROVALS_WATCHED_MS
}

/**
 * Pending Node approvals, polled while the page is visible. A `background` poller (the App's, for
 * the Nodes button dot) polls slowly until something watches it: `watched`, or a surface holding a
 * `watch()` registration. Each new watcher loads at once.
 */
export function useNodePendingApprovals(enabled: boolean, options: { background?: boolean; watched?: boolean } = {}) {
  const [page, setPage] = useState<PendingPage>({ items: [], total: 0, nextOffset: null })
  const [offset, setOffset] = useState(0)
  const [error, setError] = useState('')
  const [watchers, setWatchers] = useState(0)
  const reloadRef = useRef<() => Promise<void>>(async () => {})
  const watchCount = watchers + (options.watched ? 1 : 0)
  const interval = pendingApprovalsInterval(!!options.background, watchCount > 0)
  // A new watcher after the first loads at once; the first changes the interval, which reloads.
  const previousWatchCount = useRef(watchCount)
  useEffect(() => {
    const previous = previousWatchCount.current
    previousWatchCount.current = watchCount
    if (watchCount > previous && previous > 0) void reloadRef.current()
  }, [watchCount])
  useEffect(() => {
    if (!enabled) return
    let disposed = false
    let request: AbortController | undefined
    const load = async (force = false) => {
      if (disposed || document.hidden || (request && !force)) return
      request?.abort()
      const controller = new AbortController(); request = controller
      try {
        const response = await fetch(`${API_BASE_PATH}/nodes/onboarding/pending?offset=${offset}`, { signal: controller.signal, cache: 'no-store' })
        const payload = await response.json()
        if (!response.ok) throw new Error(payload.error || t('nodeSetup.error.loadPending'))
        if (!disposed && request === controller) {
          setPage(payload); setError('')
          if (!payload.items.length && offset > 0 && payload.total <= offset) setOffset(Math.max(0, Math.floor((Math.max(1, payload.total) - 1) / 50) * 50))
        }
      } catch (failure) {
        if (!disposed && request === controller && !controller.signal.aborted) setError(failure instanceof Error ? failure.message : t('nodeSetup.error.loadPending'))
      } finally { if (request === controller) request = undefined }
    }
    reloadRef.current = () => load(true)
    const visibility = () => { if (document.hidden) { request?.abort(); request = undefined } else void load(true) }
    void load()
    const timer = window.setInterval(() => { void load() }, interval)
    document.addEventListener('visibilitychange', visibility)
    return () => { disposed = true; request?.abort(); window.clearInterval(timer); document.removeEventListener('visibilitychange', visibility); reloadRef.current = async () => {} }
  }, [enabled, offset, interval])
  const refresh = useCallback(() => reloadRef.current(), [])
  /** Marks a surface showing the approvals until the returned release is called. */
  const watch = useCallback(() => {
    setWatchers(count => count + 1)
    let released = false
    return () => { if (!released) { released = true; setWatchers(count => count - 1) } }
  }, [])
  return { ...page, offset, setOffset, error, refresh, watch, interval }
}

/** How often the app method checks whether the Node it created has come online. */
const APP_STATUS_POLL_MS = 5_000
/** After this long without the Node online, the app method suggests installing or pasting. */
const APP_NOT_OPENED_HINT_MS = 15_000

/** The platform and method a Node runs with now, from its reported launch facts. */
const currentSetup = (node: WebUiNodeTarget) => nodeSetupFromLaunch(node.launch, node.type === 'shell-node')
/** Main's answer when a created Node's ID is taken. */
const ID_EXISTS = 409

export default function NodeOnboardingModal({ pending, onClose, onNodesChanged, nodes = [], reconnect, onOpenConfig }: {
  pending: ReturnType<typeof useNodePendingApprovals>
  onClose: () => void
  /** Opens Management › Config file, where the address Main listens on is set. */
  onOpenConfig?: () => void
  onNodesChanged: () => Promise<void>
  /** Existing Nodes: the app method's suggested name is new, and a taken ID offers to replace that Node's connection. */
  nodes?: readonly WebUiNodeTarget[]
  /** Opens in reconnect mode for this Node: nothing is created, and the chosen method replaces its connection. */
  reconnect?: WebUiNodeTarget
}) {
  const { rich } = useI18n()
  const nodeIds = nodes.map(node => node.id)
  // Reconnect mode: the Node whose connection is replaced, its stored launcher, and whether a
  // replacement is in progress or shown.
  const [target, setTarget] = useState<WebUiNodeTarget | null>(reconnect ?? null)
  const [previous, setPrevious] = useState<NodeLaunchCommand | null>(null)
  const [previousError, setPreviousError] = useState('')
  const [previousRound, setPreviousRound] = useState(0)
  const previousOf = useRef<WebUiNodeTarget | null>(null)
  const [reconnectLocked, setReconnectLocked] = useState(false)
  const [replaceCandidate, setReplaceCandidate] = useState<WebUiNodeTarget | null>(null)
  const [conflict, setConflict] = useState('')
  const initial = reconnect ? currentSetup(reconnect) : null
  // The platform of this device is preselected for each opening; the choice is not stored. A
  // reconnected Node preselects the platform and method it runs with.
  const [platformId, setPlatformId] = useState<NodeSetupPlatformId>(() => initial?.platform ?? detectNodeSetupPlatform())
  const platform = nodeSetupPlatform(platformId)
  const [methodId, setMethodId] = useState(() => initial?.method ?? platform.methods[0].id)
  const [othersOpen, setOthersOpen] = useState(false)
  const selected = platform.methods.find(item => item.id === methodId) || platform.methods[0]
  const method = selected.kind
  // The addresses Main suggests follow its listener; one the user entered or picked stays.
  const [suggested, setSuggested] = useState({ command: '', here: '', elsewhere: '' })
  const [entered, setEntered] = useState<string | null>(null)
  const addressEdited = useRef(false)
  const editAddress = (value: string) => { addressEdited.current = true; setEntered(value); setCommands({}); setCopied(false); setBrowserCopied(null) }
  const [nodeId, setNodeId] = useState('my-node')
  // Null until edited: each platform then shows Main's default and requests omit the directory.
  const [installDir, setInstallDir] = useState<string | null>(null)
  const [defaultInstallDirs, setDefaultInstallDirs] = useState<Record<string, string>>({})
  const directory = installDir ?? defaultInstallDirs[selected.command] ?? ''
  const directoryInput = installDir === null ? {} : { installDir }
  const [commands, setCommands] = useState<Commands>({})
  const [tokenMode, setTokenMode] = useState(false)
  const [created, setCreated] = useState<CreatedNode | null>(null)
  const shellOnly = method === 'shell' || method === 'windowsShell'
  const direct = method === 'android' || method === 'app' || method !== 'browser' && (shellOnly || tokenMode)
  // The Foxwarm Node app method: downloads from Main, its own name suggestion, and whether the
  // identity it created has come online.
  const [appDownloads, setAppDownloads] = useState<{ windows?: string; macos?: string }>({})
  const [appName, setAppName] = useState<string | null>(null)
  const appPlatform = platformId === 'macos' ? 'macos' : 'windows'
  const appNodeName = appName ?? uniqueNodeName(appPlatform === 'macos' ? 'mac' : 'windows-pc', nodeIds)
  const [appCreated, setAppCreated] = useState(false)
  // Which computer the app method connects: this one with one click, or another with a pairing
  // code. On the computer that runs Foxwarm, or on another kind of device, it's another one.
  const [whereChoice, setWhere] = useState<'other' | 'this' | null>(null)
  const where = whereChoice ?? (onMainComputer() || detectNodeSetupPlatform() !== platformId ? 'other' : 'this')
  // Only a Node that is on another computer for certain gets the network address in place of a
  // configured loopback one. The browser extension is usually on the computer that runs Foxwarm.
  const baseUrl = entered ?? (method === 'browser' ? suggested.here
    : method === 'android' || method === 'app' && (where === 'other' || !onMainComputer()) ? suggested.elsewhere
      : method === 'app' ? suggested.here : suggested.command)
  const [appConnected, setAppConnected] = useState(false)
  const [appSlow, setAppSlow] = useState(false)
  const [unused, setUnused] = useState<string | null>(null)
  const [unusedError, setUnusedError] = useState('')
  const address = direct && created ? created.baseUrl : baseUrl
  const name = direct && created ? created.nodeId : nodeId
  const [install, setInstall] = useState(initial?.systemd ?? false)
  const [compose, setCompose] = useState(false)
  const [background, setBackground] = useState(initial?.background ?? false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [browserKind, setBrowserKind] = useState<'chrome' | 'firefox'>('chrome')
  const [pairingToken, setPairingToken] = useState('')
  const [browserCopied, setBrowserCopied] = useState<'address' | 'token' | null>(null)
  const [listener, setListener] = useState<NodeSetupListener | undefined>(undefined)
  const requests = useRef(new Set<AbortController>())
  const mounted = useRef(true)
  const closeRef = useRef<() => void>(onClose)
  const nodesChangedRef = useRef(onNodesChanged); nodesChangedRef.current = onNodesChanged
  const closeCheck = useRef(false)
  const dialogRef = useRef<HTMLElement | null>(null)
  const watchPending = pending.watch
  useEffect(() => watchPending(), [watchPending])

  const post = useCallback(async (path: string, body: object) => {
    const controller = new AbortController(); requests.current.add(controller)
    try {
      const response = await fetch(`${API_BASE_PATH}/nodes/onboarding/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal, cache: 'no-store' })
      const payload = await response.json()
      if (!response.ok) throw Object.assign(new Error(payload.error || t('nodeSetup.error.request')), { status: response.status })
      return payload
    } finally { requests.current.delete(controller) }
  }, [])
  const applyCommands = useCallback((payload: { baseUrl: string; hereUrl: string; elsewhereUrl: string; commands: Commands; defaultInstallDirs?: Record<string, string>; appDownloads?: { windows?: string; macos?: string }; listener?: NodeSetupListener }) => {
    setSuggested({ command: payload.baseUrl, here: payload.hereUrl, elsewhere: payload.elsewhereUrl }); setCommands(payload.commands); setDefaultInstallDirs(payload.defaultInstallDirs || {}); setAppDownloads(payload.appDownloads || {}); setListener(payload.listener)
  }, [])
  const taken = (failure: unknown) => (failure as { status?: number } | null)?.status === ID_EXISTS

  useEffect(() => {
    mounted.current = true
    const previousFocus = document.activeElement
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current()
      if (event.key !== 'Tab') return
      const controls = [...(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]') || [])]
      const first = controls[0]; const last = controls[controls.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    dialogRef.current?.querySelector<HTMLElement>('button')?.focus()
    document.addEventListener('keydown', escape)
    setBusy(true)
    void post('commands', { fallbackUrl: browserUrl() }).then(payload => {
      if (mounted.current) applyCommands(payload)
    }).catch(failure => { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.error.loadCommands')) })
      .finally(() => { if (mounted.current) setBusy(false) })
    return () => { mounted.current = false; requests.current.forEach(controller => controller.abort()); requests.current.clear(); document.removeEventListener('keydown', escape); if (previousFocus instanceof HTMLElement) previousFocus.focus() }
  }, [post, applyCommands])

  // Reconnect mode reads the Node's stored launcher, without credentials, once per target.
  useEffect(() => {
    if (!target) return
    const controller = new AbortController(); requests.current.add(controller)
    // Read again for the same Node, the panel stays with what the user entered.
    if (previousOf.current !== target) setPrevious(null)
    previousOf.current = target
    setPreviousError('')
    void fetch(`${API_BASE_PATH}/nodes/${encodeURIComponent(target.id)}/restart-command`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fallbackUrl: browserUrl() }), signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        const payload = await response.json()
        if (!response.ok) throw new Error(payload.error || t('nodeSetup.error.request'))
        if (mounted.current) setPrevious(payload)
      })
      .catch(failure => { if (mounted.current && !controller.signal.aborted) setPreviousError(failure instanceof Error ? failure.message : t('nodeSetup.error.request')) })
      .finally(() => requests.current.delete(controller))
    return () => controller.abort()
  }, [target, previousRound])

  /** The addresses other computers can use changed: one that Main chose, and its commands, follow. */
  const listenerChanged = async (next: NodeSetupListener) => {
    const reach = (value: NodeSetupListener | undefined) => JSON.stringify([value?.localOnly, value?.networkAddresses])
    const same = reach(listener) === reach(next)
    setListener(next)
    if (same) return
    if (target) { setPreviousRound(round => round + 1); return }
    if (addressEdited.current) return
    setBusy(true); setError(''); setCopied(false)
    try {
      const payload = await post('commands', { fallbackUrl: browserUrl(), nodeId, ...directoryInput })
      if (mounted.current && !addressEdited.current) applyCommands(payload)
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.error.loadCommands')) }
    finally { if (mounted.current) setBusy(false) }
  }
  const network = useNetworkAccess(listener, next => void listenerChanged(next))
  const updateCommands = async () => {
    setBusy(true); setError(''); setCopied(false)
    try {
      const payload = await post('commands', { baseUrl: address, nodeId: name, ...directoryInput, ...(direct && created ? { authToken: created.authToken } : {}) })
      if (mounted.current) {
        if (direct && created) setCreated({ ...created, commands: payload.commands })
        else { if (addressEdited.current) setEntered(payload.baseUrl); setCommands(payload.commands) }
      }
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.error.updateCommands')) }
    finally { if (mounted.current) setBusy(false) }
  }
  const createNode = async () => {
    setBusy(true); setError(''); setCopied(false)
    try {
      const payload = await post('create', { baseUrl, nodeId, ...directoryInput })
      if (mounted.current) { setCreated(payload); await onNodesChanged() }
    } catch (failure) {
      if (!mounted.current) return
      if (taken(failure)) setConflict(nodeId)
      else setError(failure instanceof Error ? failure.message : t('nodeSetup.error.create'))
    }
    finally { if (mounted.current) setBusy(false) }
  }
  /**
   * One click: the explicit creation, then the pairing link handed to the app in the same handler.
   * For another computer the code is shown instead, and like a setup command it is used after the
   * dialog may have closed, so that Node isn't offered for removal.
   */
  const connectApp = async () => {
    setBusy(true); setError('')
    try {
      const payload: CreatedNode = await post('create', { baseUrl, nodeId: appNodeName })
      if (!mounted.current) return
      setCreated(payload)
      if (where === 'this') { setAppCreated(true); openNodeAppPairingLink(nodeAppPairingLink(payload.androidPairing)) }
      await onNodesChanged()
    } catch (failure) {
      if (!mounted.current) return
      if (taken(failure)) setConflict(appNodeName)
      else setError(failure instanceof Error ? failure.message : t('nodeSetup.error.create'))
    }
    finally { if (mounted.current) setBusy(false) }
  }
  const nodeOnline = useCallback(async (id: string) => {
    const controller = new AbortController(); requests.current.add(controller)
    try {
      const response = await fetch(`${API_BASE_PATH}/nodes/${encodeURIComponent(id)}`, { signal: controller.signal, cache: 'no-store' })
      return response.ok && (await response.json()).online === true
    } finally { requests.current.delete(controller) }
  }, [])
  // While the app panel shows a created identity, or the app method created it, watch for it online.
  const watchApp = !!created && !appConnected && (method === 'app' || appCreated)
  const watchedId = watchApp ? created!.nodeId : ''
  useEffect(() => {
    if (!watchedId) return
    let disposed = false, checking = false
    const check = async () => {
      if (disposed || checking || document.hidden) return
      checking = true
      try {
        if (await nodeOnline(watchedId) && !disposed) { setAppConnected(true); void nodesChangedRef.current() }
      } catch { /* The next check retries. */ } finally { checking = false }
    }
    void check()
    const timer = window.setInterval(() => { void check() }, APP_STATUS_POLL_MS)
    const visibility = () => { if (!document.hidden) void check() }
    document.addEventListener('visibilitychange', visibility)
    return () => { disposed = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', visibility) }
  }, [watchedId, nodeOnline])
  const appWaiting = !!created && !appConnected && method === 'app' && where === 'this'
  useEffect(() => {
    if (!appWaiting || appSlow) return
    const timer = window.setTimeout(() => setAppSlow(true), APP_NOT_OPENED_HINT_MS)
    return () => window.clearTimeout(timer)
  }, [appWaiting, appSlow])
  /**
   * Closing after the app method created a Node that never came online offers to remove it; any
   * close while that offer is shown keeps the Node.
   */
  // An action that waits for the dialog to close, such as opening the config file; it runs
  // only once the dialog has closed through the usual flow below.
  const afterClose = useRef<(() => void) | null>(null)
  const finish = () => { const next = afterClose.current; afterClose.current = null; onClose(); next?.() }
  const requestClose = async () => {
    const candidate = appCreated && !appConnected && !unused ? created?.nodeId : undefined
    if (!candidate) { finish(); return }
    if (closeCheck.current) return
    closeCheck.current = true
    try {
      if (await nodeOnline(candidate)) { finish(); return }
    } catch { /* Offer removal; the user decides. */ } finally { closeCheck.current = false }
    if (mounted.current) { setUnused(candidate); setUnusedError('') }
  }
  closeRef.current = () => { void requestClose() }
  const openConfig = listener?.configurable && onOpenConfig ? () => { afterClose.current = onOpenConfig; void requestClose() } : undefined
  const removeUnused = async () => {
    if (!unused) return
    setBusy(true); setUnusedError('')
    const controller = new AbortController(); requests.current.add(controller)
    try {
      const response = await fetch(`${API_BASE_PATH}/nodes/${encodeURIComponent(unused)}`, { method: 'DELETE', signal: controller.signal, cache: 'no-store' })
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || t('nodeSetup.app.removeFailed'))
      await onNodesChanged()
      if (mounted.current) finish()
    } catch (failure) { if (mounted.current) setUnusedError(failure instanceof Error ? failure.message : t('nodeSetup.app.removeFailed')) }
    finally { requests.current.delete(controller); if (mounted.current) setBusy(false) }
  }
  useEffect(() => {
    if (unused) dialogRef.current?.querySelector<HTMLElement>('[data-node-app-unused] button')?.focus()
  }, [unused])
  const selectMethod = async (next: NodeSetupMethod) => {
    setMethodId(next.id); setCopied(false); setBrowserCopied(null); setError('')
    if (next.kind !== 'browser' || pairingToken || target) return
    setBusy(true)
    try {
      const payload = await post('browser', entered === null ? { fallbackUrl: browserUrl() } : { baseUrl: entered })
      if (mounted.current) { if (addressEdited.current) setEntered(payload.baseUrl); setPairingToken(payload.pairingToken) }
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.error.browser')) }
    finally { if (mounted.current) setBusy(false) }
  }
  /** A platform switch is a method switch to that platform's recommended method; reselecting keeps the method (and retries a failed Browser load). */
  const selectPlatform = (next: NodeSetupPlatformId) => {
    if (next === platformId) { void selectMethod(selected); return }
    setPlatformId(next); setOthersOpen(false)
    void selectMethod(nodeSetupPlatform(next).methods[0])
  }
  const copyBrowserDetail = async (field: 'address' | 'token') => {
    setBrowserCopied(null); setError('')
    try {
      await copyTextToClipboard(field === 'address' ? baseUrl : pairingToken)
      if (mounted.current) setBrowserCopied(field)
    } catch { if (mounted.current) setError(field === 'address' ? t('nodeSetup.error.copyAddress') : t('nodeSetup.error.copyToken')) }
  }
  const commandKey = selected.options.includes('systemd') && install ? `${selected.command}Install`
    : selected.options.includes('background') && background ? `${selected.command}Background`
      : selected.options.includes('compose') && compose ? 'manualCompose' : selected.command
  // A new Node isn't sent to Main's own public address unencrypted, by command or by code.
  const publicAddress = !(direct && created) && usesPublicListener(address, listener)
  const command = publicAddress ? '' : (direct ? created?.commands[commandKey] : commands[commandKey]) || ''
  const fieldClass = 'mt-1 w-full rounded-lg border border-fw-border bg-fw-canvas px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border'
  const close = useCallback(() => closeRef.current(), [])
  const backdrop = useBackdropDismiss(close)
  const cli = method !== 'app' && method !== 'android' && method !== 'browser'
  const [recommended, ...others] = platform.methods
  const appDownload = appDownloads[appPlatform]
  const macosCli = nodeSetupPlatform('macos').methods.find(item => item.id === 'macos')!
  const stepClass = 'text-fw-ui font-semibold text-fw-text-strong'
  const appHelp = <>
    <p className="text-fw-small text-fw-text-muted">{appPlatform === 'macos' ? t('nodeSetup.app.gatekeeper') : t('nodeSetup.app.smartScreen')}</p>
    {appPlatform === 'macos' ? <p className="text-fw-small text-fw-text-muted" data-node-app-intel>{rich('nodeSetup.app.intel', { link: <button type="button" disabled={busy || reconnectLocked} onClick={() => void selectMethod(macosCli)} className="font-medium text-fw-accent underline">{t(macosCli.label)}</button> })}</p> : null}
  </>
  const appInstallElsewhere = (title: string) => <div className="space-y-3" data-node-app-install="other">
    <h3 className={stepClass}>{title}</h3>
    <p className="text-fw-control">{t('nodeSetup.app.openDownload')}</p>
    <CopyLine value={APP_DOWNLOAD_PAGES[appPlatform]} label={t('nodeSetup.app.downloadAddress')} copyLabel={t('nodeSetup.app.copyDownload')} data-node-app-download-address />
    {appHelp}
  </div>
  // A direct method creates the Node under the entered ID; a taken ID can't be created again.
  const candidateId = method === 'app' ? appNodeName : name
  const existingNode = nodes.find(node => node.id === candidateId)
  const existingId = direct && !created && !target && (existingNode || conflict === candidateId) ? candidateId : ''
  const existsNotice = existingId ? <p role="alert" data-node-exists className="mt-2 text-sm text-fw-danger">
    {t('nodeSetup.exists', { node: existingId })}
    {existingNode && canReconnectNode(existingNode) ? <button type="button" data-node-replace-link onClick={() => setReplaceCandidate(existingNode)} className="ml-2 text-xs font-medium text-fw-accent underline">{t('nodeSetup.replaceLink')}</button> : null}
  </p> : null
  const elsewhere = where === 'other'
  // The code would carry an address the other computer can't or shouldn't use.
  const blocked = elsewhere ? blockedElsewhere(baseUrl, listener) : usesPublicListener(baseUrl, listener)
  // The network box above explains it already.
  const explained = networkAccessView(listener) !== null
  const appPanel = <>
    <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
      <span className="text-fw-control font-medium text-fw-text-strong">{t('nodeSetup.app.where')}</span>
      <SegmentedControl label={t('nodeSetup.app.where')} attribute="data-node-app-where" value={where} onChange={setWhere} options={[{ value: 'other', label: t('nodeSetup.app.whereOther') }, { value: 'this', label: t('nodeSetup.app.whereThis') }]} />
    </div>
    {elsewhere ? <NodeNetworkAccess listener={listener} network={network} disabled={busy || reconnectLocked} onOpenConfig={openConfig} /> : null}
    <div className="mt-5">{elsewhere ? appInstallElsewhere(t('nodeSetup.app.installOther')) : <div className="space-y-3" data-node-app-install="this">
      <h3 className={stepClass}>{t('nodeSetup.app.install')}</h3>
      {appDownload ? <a href={appDownload} onClick={onDownloadLinkClick} data-node-app-download className="fw-button"><Download className="h-4 w-4" />{appPlatform === 'macos' ? t('nodeSetup.app.downloadMacos') : t('nodeSetup.app.downloadWindows')}</a> : null}
      {appHelp}
    </div>}</div>
    <h3 className={`mt-6 ${stepClass}`}>{elsewhere ? t('nodeSetup.app.createCode') : t('nodeSetup.app.connect')}</h3>
    <p className="mt-2 text-fw-control">{elsewhere ? t('nodeSetup.app.createCodeIntro') : t('nodeSetup.app.connectIntro')}</p>
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      <label className="text-xs font-medium">{t('nodeSetup.nodeName')}<input aria-label={t('nodeSetup.nodeName')} disabled={busy || !!created} value={created ? created.nodeId : appNodeName} onChange={event => setAppName(event.target.value)} className={fieldClass} /></label>
      <label className="text-xs font-medium">{t('nodeSetup.reachableAddress')}<input aria-label={t('nodeSetup.reachableAddress')} disabled={busy || !!created} value={created ? created.baseUrl : baseUrl} onChange={event => editAddress(event.target.value)} className={fieldClass} /></label>
    </div>
    {/* On this computer a loopback address works when Foxwarm runs here too. */}
    {elsewhere || !onMainComputer() ? <NodeAddressNotice address={created ? created.baseUrl : baseUrl} listener={listener} editable={!busy && !created} onUseAddress={editAddress} /> : null}
    {created || elsewhere && explained ? null : <NodePublicAddressNotice address={baseUrl} listener={listener} />}
    {existsNotice}
    {!created ? <div className="mt-3 flex flex-wrap items-center gap-2">
      <button type="button" data-node-app-connect disabled={busy || network.busy || !baseUrl || !appNodeName || !!existingId || blocked} onClick={() => void connectApp()} className="fw-button fw-button-primary">{elsewhere ? <Plus className="h-4 w-4" /> : <Link className="h-4 w-4" />}{elsewhere ? t('nodeSetup.app.createCodeButton') : t('nodeSetup.app.connectButton')}</button>
      {busy ? <span role="status" className="text-fw-small text-fw-text-muted">{t('nodeSetup.loading')}</span>
        : elsewhere && waitsForSwitch(baseUrl, listener) ? <span data-node-network-first className="text-fw-small text-fw-text-muted">{t('nodeSetup.network.first')}</span> : null}
    </div> : <div className="mt-4"><NodeAppPairing pairing={created.androidPairing} elsewhere={elsewhere} /></div>}
    {error ? <p role="alert" className="mt-3 text-sm text-fw-danger">{error}</p> : null}
    {elsewhere ? <>
      <h3 className={`mt-6 ${stepClass}`}>{t('nodeSetup.app.pasteCode')}</h3>
      <p className="mt-2 text-fw-control">{appPlatform === 'macos' ? t('nodeSetup.app.pasteCodeMacos') : t('nodeSetup.app.pasteCodeWindows')}</p>
    </> : null}
    {created ? <p aria-live="polite" data-node-app-status={appConnected ? 'connected' : 'waiting'} className={`mt-4 text-fw-control ${appConnected ? 'font-medium text-fw-success' : 'text-fw-text-muted'}`}>{appConnected ? t('nodeSetup.app.connected', { node: created.nodeId }) : elsewhere ? t('nodeSetup.app.waitingOther') : t('nodeSetup.app.waiting')}</p> : null}
    {created && !appConnected && appSlow && !elsewhere ? <p className="mt-2 text-fw-control" data-node-app-hint>{t('nodeSetup.app.notOpened')}</p> : null}
  </>
  const current = target ? currentSetup(target) : null
  const methodChoice = (item: NodeSetupMethod, badge: boolean) => {
    const active = item.id === selected.id
    return <button key={item.id} type="button" data-node-method={item.id} disabled={busy || reconnectLocked} aria-pressed={active} onClick={() => void selectMethod(item)} className={`flex w-full items-start gap-3 rounded-lg border px-3 py-2 text-left ${active ? 'border-fw-accent-border bg-fw-accent-surface' : 'border-fw-border hover:bg-fw-hover'}`}>
      <span aria-hidden="true" className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-full ${active ? 'border-4 border-fw-accent' : 'border border-fw-border'}`} />
      <span className="min-w-0">
        <span className="flex flex-wrap items-center gap-x-2 text-sm font-medium text-fw-text-strong">{t(item.label)}{badge ? <span className="rounded-full border border-fw-accent-border px-1.5 text-xs font-normal text-fw-accent">{t('nodeSetup.method.recommended')}</span> : null}{current?.platform === platformId && current.method === item.id ? <span data-node-method-current className="rounded-full border border-fw-border px-1.5 text-xs font-normal text-fw-text-muted">{t('nodeSetup.method.current')}</span> : null}</span>
        <span className="mt-0.5 block text-xs text-fw-text-muted">{t(item.detail)}</span>
      </span>
    </button>
  }
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-fw-overlay p-3" {...backdrop}>
      <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="node-onboarding-title" className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-fw-lg border border-fw-border bg-fw-surface p-4 sm:p-5 text-fw-text shadow-fw-float">
        <div className="flex items-center justify-between gap-3"><div><h2 id="node-onboarding-title" className="text-lg font-semibold text-fw-text-strong">{target ? t('nodeSetup.reconnect.title', { node: target.id }) : t('nodeSetup.new.title')}</h2><p className="mt-1 text-sm text-fw-text-muted">{target ? t('nodeSetup.reconnect.intro', { node: target.id }) : t('nodeSetup.new.intro')}</p></div><button type="button" aria-label={target ? t('nodeSetup.reconnect.close') : t('nodeSetup.new.close')} data-tooltip onClick={close} className="rounded-lg p-2 hover:bg-fw-hover"><X className="h-5 w-5" /></button></div>
        {unused ? <div className="mt-4 space-y-3" data-node-app-unused>
          <h3 className="text-sm font-semibold text-fw-text-strong">{t('nodeSetup.app.unusedTitle')}</h3>
          <p className="text-sm">{t('nodeSetup.app.unused', { node: unused })}</p>
          {unusedError ? <p role="alert" className="text-sm text-fw-danger">{unusedError}</p> : null}
          <div className="flex justify-end gap-2"><button type="button" disabled={busy} onClick={finish} className="rounded-lg border border-fw-border px-3 py-2 text-sm hover:bg-fw-hover disabled:opacity-50">{t('nodeSetup.app.keep')}</button><button type="button" disabled={busy} onClick={() => void removeUnused()} className="rounded-lg border border-fw-border px-3 py-2 text-sm text-fw-danger hover:bg-fw-hover disabled:opacity-50">{t('nodeSetup.app.remove')}</button></div>
        </div> : replaceCandidate ? <div className="mt-4 space-y-3" data-node-replace-offer>
          <h3 className="text-sm font-semibold text-fw-text-strong">{t('nodeSetup.replace.title', { node: replaceCandidate.id })}</h3>
          <p className="text-sm">{t('nodeSetup.replace.body', { node: replaceCandidate.id })}</p>
          <div className="flex justify-end gap-2"><button type="button" onClick={() => setReplaceCandidate(null)} className="rounded-lg border border-fw-border px-3 py-2 text-sm hover:bg-fw-hover">{t('nodeSetup.actions.cancel')}</button><button type="button" data-node-replace-continue onClick={() => { setTarget(replaceCandidate); setReplaceCandidate(null); setError('') }} className="rounded-lg bg-fw-accent px-3 py-2 text-sm font-medium text-fw-accent-text">{t('nodeSetup.replace.continue')}</button></div>
        </div> : <>
        <div role="group" aria-label={t('nodeSetup.platform.legend')} className="mt-4 grid grid-cols-5 gap-1 rounded-xl border border-fw-border bg-fw-canvas p-1">{NODE_SETUP_PLATFORMS.map(item => <button key={item.id} type="button" data-node-platform={item.id} disabled={busy || reconnectLocked} aria-pressed={platformId === item.id} onClick={() => selectPlatform(item.id)} className={`min-w-0 truncate rounded-lg px-1 py-2 text-xs sm:text-sm ${platformId === item.id ? 'bg-fw-text-strong font-medium text-fw-surface' : 'text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong'}`}>{t(item.label)}</button>)}</div>
        <div role="group" aria-label={t('nodeSetup.method.legend')} className="mt-3 space-y-2">
          {methodChoice(recommended, others.length > 0)}
          {others.length ? <button type="button" data-node-other-methods aria-expanded={othersOpen} onClick={() => setOthersOpen(open => !open)} className="inline-flex items-center gap-1 rounded-lg py-1 text-sm font-medium text-fw-text-muted hover:text-fw-text-strong">{othersOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}{t('nodeSetup.method.other')}</button> : null}
          {others.filter(item => othersOpen || item.id === selected.id).map(item => methodChoice(item, false))}
        </div>
        {method === 'app' && !target ? null : <NodeNetworkAccess listener={listener} network={network} disabled={busy || reconnectLocked} onOpenConfig={openConfig} />}
        {target ? method === 'android' || method === 'browser' ? <p className="mt-4 text-sm" data-node-reconnect-unsupported>{t('nodeSetup.reconnect.unsupported')}</p>
          : previous ? <NodeReconnectPanel key={selected.id} nodeId={target.id} method={selected} options={{ systemd: install, background }} onOptionsChange={next => { setInstall(next.systemd); setBackground(next.background) }} previous={previous} defaultInstallDirs={defaultInstallDirs} install={method === 'app' ? appInstallElsewhere(t('nodeSetup.reconnect.installApp')) : undefined} onLockChange={setReconnectLocked} onNodesChanged={onNodesChanged} listener={listener} />
            : previousError ? <p role="alert" className="mt-4 text-sm text-fw-danger">{previousError}</p> : <p role="status" className="mt-4 text-xs text-fw-text-muted">{t('nodeSetup.loading')}</p>
        : <>
        {method === 'browser' ? <div className="mt-4 space-y-3 text-sm">
          <label className="block text-xs font-medium">{t('nodeSetup.browser.label')}<Select aria-label={t('nodeSetup.browser.package')} value={browserKind} onChange={value => setBrowserKind(value as 'chrome' | 'firefox')} className={fieldClass} options={BROWSER_PACKAGES} /></label>
          <ol className="list-decimal space-y-2 pl-5">
            <li>{rich('nodeSetup.browser.download', { link: <a className="text-fw-accent underline" href={`${API_BASE_PATH.slice(0, -4)}/node/browser-extension${browserKind === 'firefox' ? '-firefox' : ''}.zip`} download onClick={onDownloadLinkClick}>{t('nodeSetup.browser.downloadLink')}</a> })}{onMainComputer() && baseUrl ? <div className="mt-2 space-y-1">
              <p className="text-fw-small text-fw-text-muted">{t('nodeSetup.browser.downloadElsewhere')}</p>
              <CopyLine value={`${baseUrl.replace(/\/+$/, '')}/node/browser-extension${browserKind === 'firefox' ? '-firefox' : ''}.zip`} label={t('nodeSetup.app.downloadAddress')} copyLabel={t('nodeSetup.app.copyDownload')} data-node-browser-download-address />
            </div> : null}</li>
            {browserKind === 'firefox' ? <li>{t('nodeSetup.browser.firefox')}</li> : <li>{t('nodeSetup.browser.chrome')}</li>}
            <li>{t('nodeSetup.browser.connect')}</li>
            <li>{t('nodeSetup.browser.share')}</li>
          </ol>
          {busy ? <span role="status" className="text-xs text-fw-text-muted">{t('nodeSetup.loading')}</span> : null}
          <div>
            <div className="flex items-center justify-between gap-2"><label htmlFor="browser-main-address" className="text-xs font-medium">{t('nodeSetup.mainAddress')}</label><button type="button" aria-label={t('nodeSetup.browser.copyAddress')} disabled={busy || !baseUrl || publicAddress} onClick={() => void copyBrowserDetail('address')} className="inline-flex items-center gap-1.5 text-xs font-medium text-fw-accent disabled:opacity-50">{browserCopied === 'address' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{browserCopied === 'address' ? t('nodeSetup.copied') : t('nodeSetup.copy')}</button></div>
            <input id="browser-main-address" aria-label={t('nodeSetup.browser.address')} disabled={busy} value={baseUrl} onChange={event => editAddress(event.target.value)} className={fieldClass} />
            <NodeAddressNotice address={baseUrl} listener={listener} editable={!busy} onUseAddress={editAddress} />
            {explained ? null : <NodePublicAddressNotice address={baseUrl} listener={listener} />}
          </div>
          <div>
            <div className="flex items-center justify-between gap-2"><label htmlFor="browser-pairing-token" className="text-xs font-medium">{t('nodeSetup.browser.token')}</label><button type="button" aria-label={t('nodeSetup.browser.copyToken')} disabled={!pairingToken || publicAddress} onClick={() => void copyBrowserDetail('token')} className="inline-flex items-center gap-1.5 text-xs font-medium text-fw-accent disabled:opacity-50">{browserCopied === 'token' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{browserCopied === 'token' ? t('nodeSetup.copied') : t('nodeSetup.copy')}</button></div>
            <input id="browser-pairing-token" aria-label={t('nodeSetup.browser.tokenField')} readOnly value={pairingToken} className={`${fieldClass} font-mono`} />
          </div>
        </div> : null}
        {method === 'app' ? appPanel : method !== 'browser' ? <>
        {method === 'android' ? <>
          <div className="mt-4 space-y-3" data-android-download>
            <h3 className="text-sm font-semibold text-fw-text-strong">{t('nodeSetup.android.install')}</h3>
            <p className="text-sm">{t('nodeSetup.android.scan')}</p>
            <NodeSetupQr value="https://foxwarm.net/android" alt={t('nodeSetup.android.downloadAlt')} failure={t('nodeSetup.android.downloadQrFailed')} />
            <a href="https://foxwarm.net/android" target="_blank" rel="noopener noreferrer" className="block break-all text-sm text-fw-accent underline">https://foxwarm.net/android</a>
          </div>
          <h3 className="mt-5 text-sm font-semibold text-fw-text-strong">{t('nodeSetup.android.connect')}</h3>
          <p className="mt-2 text-sm">{t('nodeSetup.android.connectIntro')}</p>
        </> : null}
        {cli ? <h3 className={`mt-5 ${stepClass}`}>{t('nodeSetup.cli.prepare')}</h3> : null}
        {!shellOnly && method !== 'android' ? <fieldset disabled={busy} className="mt-3 flex flex-wrap gap-4 text-sm"><legend className="mb-1 text-xs font-medium">{t('nodeSetup.auth.legend')}</legend>{[{ value: false, label: t('nodeSetup.auth.pairing') }, { value: true, label: t('nodeSetup.auth.token') }].map(mode => <label key={String(mode.value)} className="flex items-center gap-2"><input type="radio" name="node-authentication" checked={tokenMode === mode.value} onChange={() => { setTokenMode(mode.value); setCopied(false); setError('') }} />{mode.label}</label>)}</fieldset> : null}
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="text-xs font-medium">{method === 'android' ? t('nodeSetup.mainAddress') : t('nodeSetup.reachableAddress')}<input aria-label={method === 'android' ? t('nodeSetup.mainAddress') : t('nodeSetup.reachableAddress')} readOnly={method === 'android' && !!created} disabled={busy || (direct && !!created && method !== 'android')} value={address} onChange={event => editAddress(event.target.value)} className={fieldClass} /></label>
          <label className="text-xs font-medium">{method === 'android' ? t('nodeSetup.nodeId') : t('nodeSetup.nodeName')}<input aria-label={method === 'android' ? t('nodeSetup.nodeId') : t('nodeSetup.nodeName')} readOnly={method === 'android' && !!created} value={name} onChange={event => { setNodeId(event.target.value); setCommands({}); setCopied(false) }} disabled={busy || (direct && !!created && method !== 'android')} className={fieldClass} /></label>
          {method === 'bareMetal' ? <label className="text-xs font-medium">{t('nodeSetup.installDir')}<input aria-label={t('nodeSetup.installDir')} disabled={busy} value={directory} onChange={event => { setInstallDir(event.target.value); setCommands({}); setCreated(current => current ? { ...current, commands: { ...current.commands, bareMetal: '', bareMetalBackground: '', bareMetalInstall: '', macos: '', macosBackground: '' } } : null); setCopied(false) }} className={fieldClass} /></label> : null}
        </div>
        <NodeAddressNotice address={address} listener={listener} editable={!busy && !(direct && created)} onUseAddress={editAddress} />
        {publicAddress && !explained ? <NodePublicAddressNotice address={address} listener={listener} /> : null}
        {existsNotice}
        {selected.options.includes('systemd') ? <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" disabled={busy} checked={install} onChange={event => { setInstall(event.target.checked); setCopied(false) }} />{t('nodeSetup.systemd')}</label> : null}
        {selected.options.includes('background') ? <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" disabled={busy} checked={background} onChange={event => { setBackground(event.target.checked); setCopied(false) }} />{t('nodeSetup.background')}</label> : null}
        {selected.options.includes('compose') ? <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" disabled={busy} checked={compose} onChange={event => { setCompose(event.target.checked); setCopied(false) }} />{t('nodeSetup.compose')}</label> : null}
        <div className="mt-3 flex items-center gap-2">
          {direct && !created ? <button type="button" disabled={busy || !address || !name || !!existingId || publicAddress} onClick={() => void createNode()} className="inline-flex items-center gap-2 rounded-lg bg-fw-accent px-3 py-2 text-sm font-medium text-fw-accent-text disabled:opacity-50"><Plus className="h-4 w-4" />{t('nodeSetup.create')}</button> : !shellOnly && method !== 'android' ? <button type="button" disabled={busy || !address || !name || publicAddress} onClick={() => void updateCommands()} className="inline-flex items-center gap-2 rounded-lg border border-fw-border px-3 py-2 text-sm hover:bg-fw-hover disabled:opacity-50"><RefreshCw className="h-4 w-4" />{t('nodeSetup.updateCommand')}</button> : null}
          {busy ? <span role="status" className="text-xs text-fw-text-muted">{t('nodeSetup.loading')}</span> : null}
        </div>
        {method === 'android' ? <>
          {created ? <AndroidPairingDetails pairing={created.androidPairing} /> : null}
        </> : direct && created ? <p className="mt-2 text-sm">{t('nodeSetup.created', { node: created.nodeId })}</p> : null}
        {error ? <p role="alert" className="mt-3 text-sm text-fw-danger">{error}</p> : null}
        {cli ? <>
          <h3 className={`mt-6 ${stepClass}`}>{t('nodeSetup.cli.run')}</h3>
          {publicAddress ? null : <p className="mt-2 text-fw-control">{command ? platformId === 'windows' ? t('nodeSetup.cli.runWindows') : t('nodeSetup.cli.runTerminal') : direct && !created ? t('nodeSetup.cli.createFirst') : t('nodeSetup.cli.updateFirst')}</p>}
        </> : null}
        {command && method !== 'android' ? <div className="mt-3 rounded-xl border border-fw-border bg-fw-canvas"><div className="flex items-center justify-between gap-2 border-b border-fw-border px-3 py-2"><span className="text-xs text-fw-text-muted">{t(selected.label)}</span><button type="button" onClick={() => { void copyTextToClipboard(command).then(() => { if (mounted.current) setCopied(true) }).catch(() => { if (mounted.current) setError(t('nodeSetup.error.copyCommand')) }) }} className="inline-flex items-center gap-1.5 text-xs font-medium text-fw-accent">{copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied ? t('nodeSetup.copied') : t('nodeSetup.copyCommand')}</button></div><pre data-node-command className="overflow-x-auto whitespace-pre-wrap break-all p-3 text-xs leading-5"><code>{command}</code></pre></div> : null}
        <p className="mt-2 text-xs text-fw-text-muted">{method === 'android' ? t('nodeSetup.keepQrPrivate') : t('nodeSetup.keepCommandsPrivate')}</p>
        </> : error ? <p role="alert" className="mt-3 text-sm text-fw-danger">{error}</p> : null}
        </>}
        {/* Only a paired client asks; for the other methods the section appears when something is waiting. */}
        {target || direct && !pending.total && !pending.error ? null : <NodePendingList variant="dialog" title={cli && !direct ? t('nodeSetup.cli.approve') : undefined} pending={pending} onNodesChanged={onNodesChanged} />}
        </>}
      </section>
    </div>, document.body,
  )
}
