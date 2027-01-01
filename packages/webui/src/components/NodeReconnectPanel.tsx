// Reconnect mode of the New nodes dialog: the chosen method gets a replacement credential for an
// existing Node, which keeps its ID, children, Agent references and Session placement.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, RefreshCw } from 'lucide-react'
import { copyTextToClipboard } from '../clipboard'
import { API_BASE_PATH } from '../config'
import Select from './Select'
import NodeAppPairing from './NodeAppPairing'
import NodeAddressNotice, { NodePublicAddressNotice } from './NodeAddressNotice'
import { networkAccessView, usesPublicListener, type NodeSetupListener } from '../nodeSetupAddress'
import type { NodePairing } from '../nodeAppPairing'
import { t, type PlainMessageKey } from '../i18n'
import { useI18n } from '../i18n/react'
import { nodeLaunchMethod, nodeSetupFromLaunch, nodeSetupPlatform, type NodeSetupMethod, type NodeSetupOptions } from '../nodeSetupPlatforms'

type Launch = Record<string, string>
/** Main's answer for an existing Node's launcher: its stored facts, or a reissue with the replacement. */
export type NodeLaunchCommand = {
  baseUrl: string
  launchInfo: Launch
  requiresToken: boolean
  command?: string
  /** How to stop the stored launcher, where one command does it (systemd, Docker). */
  stopCommand?: string
  authToken?: string
  androidPairing?: NodePairing
}

const SERVICE_SCOPES = [['user', 'nodeSetup.actions.scope.user'], ['system', 'nodeSetup.actions.scope.system']] as const
/** How often the dialog checks whether the replacement has connected. */
const STATUS_POLL_MS = 5_000
const fieldClass = 'mt-1 w-full rounded-lg border border-fw-border bg-fw-canvas px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border'
const buttonClass = 'inline-flex items-center gap-2 rounded-lg border border-fw-border px-3 py-2 text-sm hover:bg-fw-hover disabled:opacity-50'
const shellMethods = new Set(['shell', 'windowsShell'])

/** The editable launcher fields of each launch method, as Main accepts them. */
function launchFields(method: string): string[] {
  if (method === 'app' || shellMethods.has(method)) return []
  if (method === 'docker') return ['installDir', 'stateDir', 'composeFile', 'envFile']
  if (method === 'windows') return ['installDir', 'stateDir', 'sourceDir', 'mode']
  if (method === 'interactive') return ['installDir', 'stateDir', 'sourceDir']
  return method === 'bareMetalInstall' ? ['installDir', 'serviceScope'] : ['installDir']
}

/** The commands a method's own launcher would use on a new machine. */
function defaultInstallDir(method: NodeSetupMethod, defaults: Record<string, string>): string {
  if (method.kind === 'windows') return 'C:\\foxwarm-node'
  if (method.kind === 'bareMetal') return defaults[method.command] || '~/foxwarm-node'
  return ''
}

/** The previous launcher's label and how to stop it once the Node connects another way. */
function PreviousSetup({ previous, nodeId }: { previous: NodeLaunchCommand; nodeId: string }) {
  const launch = previous.launchInfo
  const setup = nodeSetupFromLaunch(launch, previous.requiresToken)
  const platform = nodeSetupPlatform(setup.platform)
  const method = platform.methods.find(item => item.id === setup.method)!
  const label = method.kind === 'app' ? t('nodeSetup.reconnect.setupOn', { method: t(method.label), platform: t(platform.label) }) : t(method.label)
  const stop: PlainMessageKey = launch.method === 'app' ? (setup.platform === 'macos' ? 'nodeSetup.reconnect.stop.appMacos' : 'nodeSetup.reconnect.stop.appWindows')
    : launch.method === 'bareMetalBackground' ? 'nodeSetup.reconnect.stop.background'
      : previous.stopCommand ? 'nodeSetup.reconnect.stop.command' : 'nodeSetup.reconnect.stop.foreground'
  const files = (method.kind === 'bareMetal' || method.kind === 'windows') && launch.installDir ? launch.installDir : ''
  return <div className="space-y-2 rounded-lg border border-fw-border p-3 text-sm" data-node-previous-setup={launch.method}>
    <h3 className="font-semibold text-fw-text-strong">{t('nodeSetup.reconnect.previous', { setup: label })}</h3>
    <p className="text-fw-text-muted">{t('nodeSetup.reconnect.previousIntro', { node: nodeId })}</p>
    <p>{t(stop)}</p>
    {stop === 'nodeSetup.reconnect.stop.command' ? <pre data-node-stop-command className="overflow-x-auto whitespace-pre-wrap break-all rounded-lg bg-fw-canvas p-3 text-xs">{previous.stopCommand}</pre> : null}
    {files ? <p className="text-fw-text-muted">{t('nodeSetup.reconnect.files', { dir: files })}</p> : null}
  </div>
}

export default function NodeReconnectPanel({ nodeId, method, options, onOptionsChange, previous, defaultInstallDirs, install, onLockChange, onNodesChanged, listener }: {
  nodeId: string
  /** The selected setup method; the panel is keyed by it. */
  method: NodeSetupMethod
  options: NodeSetupOptions
  onOptionsChange: (options: NodeSetupOptions) => void
  /** The Node's stored launcher, read without credentials when reconnect mode opened. */
  previous: NodeLaunchCommand
  defaultInstallDirs: Record<string, string>
  /** The app's install step, shown before its connection. */
  install?: ReactNode
  /** While a request runs or after the replacement is shown, the platform and method stay fixed. */
  onLockChange: (locked: boolean) => void
  onNodesChanged: () => Promise<void>
  /** Main's listener, for the address notice New nodes shows too. */
  listener?: NodeSetupListener
}) {
  useI18n()
  const launchMethod = nodeLaunchMethod(method, options)!
  const stored = previous.launchInfo.method
  // The stored facts belong to the stored launcher's family; another one starts from its defaults.
  const [fields, setFields] = useState<Launch>(() => {
    const family = (value: string) => value.startsWith('bareMetal') ? 'bareMetal' : value
    if (family(launchMethod) === family(stored)) {
      const { method: _method, platform: _platform, version: _version, ...rest } = previous.launchInfo
      return rest
    }
    return { installDir: defaultInstallDir(method, defaultInstallDirs) }
  })
  const [address, setAddress] = useState(previous.baseUrl)
  // The stored-credential command is only for the launcher the Node already runs with.
  const savedApplies = launchMethod === stored && launchMethod !== 'app' && !shellMethods.has(launchMethod)
  const [saved, setSaved] = useState(savedApplies && previous.command ? previous.command : '')
  const [confirm, setConfirm] = useState(false)
  const [issued, setIssued] = useState<NodeLaunchCommand | null>(null)
  const [connected, setConnected] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const mounted = useRef(true)
  const requests = useRef(new Set<AbortController>())
  const nodesChanged = useRef(onNodesChanged); nodesChanged.current = onNodesChanged
  // Read again when other devices may or may no longer connect: an address and command Main chose
  // follow, what the user entered stays, and so does an issued replacement.
  const addressEdited = useRef(false)
  const launchEdited = useRef(false)
  const shown = useRef(previous)
  const follow = useRef<() => void>(() => {})
  follow.current = () => {
    if (addressEdited.current || issued) return
    setAddress(previous.baseUrl); setConfirm(false); setCopied('')
    setSaved(savedApplies && !launchEdited.current && previous.command ? previous.command : '')
  }
  useEffect(() => { if (shown.current !== previous) { shown.current = previous; follow.current() } }, [previous])
  const endpoint = `${API_BASE_PATH}/nodes/${encodeURIComponent(nodeId)}`
  const request = useCallback(async (suffix: string, body?: object) => {
    const controller = new AbortController(); requests.current.add(controller)
    try {
      const response = await fetch(endpoint + suffix, {
        method: body ? 'POST' : 'GET', cache: 'no-store', signal: controller.signal,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || t('nodeSetup.error.request'))
      return result
    } finally { requests.current.delete(controller) }
  }, [endpoint])
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; requests.current.forEach(controller => controller.abort()); requests.current.clear() }
  }, [])
  useEffect(() => { onLockChange(busy || !!issued) }, [busy, issued, onLockChange])
  useEffect(() => () => onLockChange(false), [onLockChange])
  // After the replacement, watch for it to come online.
  useEffect(() => {
    if (!issued || connected) return
    let disposed = false, checking = false
    const check = async () => {
      if (disposed || checking || document.hidden) return
      checking = true
      try {
        const node = await request('')
        if (!disposed && node.online === true) { setConnected(true); void nodesChanged.current() }
      } catch { /* The next check retries. */ } finally { checking = false }
    }
    const timer = window.setInterval(() => { void check() }, STATUS_POLL_MS)
    const visibility = () => { if (!document.hidden) void check() }
    document.addEventListener('visibilitychange', visibility)
    return () => { disposed = true; window.clearInterval(timer); document.removeEventListener('visibilitychange', visibility) }
  }, [issued, connected, request])

  const body = () => ({ baseUrl: address, method: launchMethod, ...Object.fromEntries(launchFields(launchMethod).filter(key => key !== 'mode' || fields.mode).map(key => [key, fields[key] || ''])) })
  const edit = (key: string, value: string) => { launchEdited.current = true; setFields(current => ({ ...current, [key]: value })); setSaved(''); setCopied(''); setConfirm(false) }
  const run = async (reissue: boolean) => {
    setBusy(true); setError(''); setCopied('')
    try {
      const result: NodeLaunchCommand = await request(reissue ? '/reissue-token' : '/restart-command', body())
      if (!mounted.current) return
      if (reissue) { setIssued(result); setConfirm(false); await nodesChanged.current() }
      else setSaved(result.command || '')
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.actions.error.command')) }
    finally { if (mounted.current) setBusy(false) }
  }
  const copy = async (text: string, kind: string) => {
    setError(''); setCopied('')
    try { await copyTextToClipboard(text); if (mounted.current) setCopied(kind) }
    catch { if (mounted.current) setError(t('nodeSetup.actions.error.copy')) }
  }
  const setOption = (key: keyof NodeSetupOptions, value: boolean) => {
    launchEdited.current = true
    // A Node starts either through systemd or in the background.
    onOptionsChange(key === 'systemd' ? { systemd: value, background: value ? false : options.background } : { background: value, systemd: value ? false : options.systemd })
    setSaved(''); setCopied(''); setConfirm(false)
  }
  const app = launchMethod === 'app'
  const cli = !app && !shellMethods.has(launchMethod)
  const optionalDirectory = launchMethod === 'interactive' || launchMethod === 'docker'
  const extraPaths: Array<[string, PlainMessageKey]> = launchMethod === 'docker'
    ? [['stateDir', 'nodeSetup.actions.path.stateDir'], ['composeFile', 'nodeSetup.actions.path.composeFile'], ['envFile', 'nodeSetup.actions.path.envFile']]
    : launchMethod === 'windows' || launchMethod === 'interactive' ? [['stateDir', 'nodeSetup.actions.path.stateDir'], ['sourceDir', 'nodeSetup.actions.path.sourceDir']] : []
  const background = method.kind === 'bareMetal'
  const systemd = method.options.includes('systemd')
  const commandBox = (text: string, kind: string, data: Record<string, string>) => <div className="rounded-xl border border-fw-border bg-fw-canvas">
    <div className="flex items-center justify-end border-b border-fw-border px-3 py-2"><button type="button" onClick={() => void copy(text, kind)} className="inline-flex items-center gap-1.5 text-xs font-medium text-fw-accent">{copied === kind ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}{copied === kind ? t('nodeSetup.copied') : t('nodeSetup.copyCommand')}</button></div>
    <pre {...data} className="max-h-64 overflow-auto whitespace-pre-wrap break-all p-3 text-xs leading-5"><code>{text}</code></pre>
  </div>

  return <div className="mt-4 space-y-4" data-node-reconnect={launchMethod}>
    {install}
    {app ? <h3 className="text-sm font-semibold text-fw-text-strong">{t('nodeSetup.reconnect.connectApp')}</h3> : null}
    <fieldset disabled={busy || !!issued} className="space-y-3 disabled:opacity-70">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-xs font-medium">{t('nodeSetup.mainAddress')}<input aria-label={t('nodeSetup.mainAddress')} value={address} onChange={event => { addressEdited.current = true; setAddress(event.target.value); setSaved(''); setConfirm(false) }} className={fieldClass} /></label>
        {cli ? <label className="text-xs font-medium">{optionalDirectory ? t('nodeSetup.reconnect.workingDir') : t('nodeSetup.installDir')}<input aria-label={optionalDirectory ? t('nodeSetup.reconnect.workingDir') : t('nodeSetup.installDir')} value={fields.installDir || ''} placeholder={optionalDirectory ? t('nodeSetup.reconnect.currentDir') : undefined} onChange={event => edit('installDir', event.target.value)} className={fieldClass} /></label> : null}
      </div>
      <NodeAddressNotice address={address} listener={listener} editable={!busy && !issued} onUseAddress={next => { addressEdited.current = true; setAddress(next); setSaved(''); setConfirm(false) }} />
      {issued || networkAccessView(listener) !== null ? null : <NodePublicAddressNotice address={address} listener={listener} connected={savedApplies} />}
      {systemd ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={options.systemd} onChange={event => setOption('systemd', event.target.checked)} />{t('nodeSetup.systemd')}</label> : null}
      {background ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={options.background} onChange={event => setOption('background', event.target.checked)} />{t('nodeSetup.background')}</label> : null}
      {launchMethod === 'bareMetalInstall' ? <label className="block text-xs font-medium">{t('nodeSetup.actions.serviceScope')}<Select aria-label={t('nodeSetup.actions.serviceScope')} className={fieldClass} value={fields.serviceScope || 'user'} onChange={value => edit('serviceScope', value)} options={SERVICE_SCOPES.map(([value, label]) => ({ value, label: t(label) }))} /></label> : null}
      {extraPaths.length ? <details><summary className="cursor-pointer text-sm text-fw-text-muted">{t('nodeSetup.actions.customPaths')}</summary>{extraPaths.map(([key, label]) => <label key={key} className="mt-2 block text-xs font-medium">{t(label)}<input aria-label={t(label)} className={fieldClass} value={fields[key] || ''} placeholder={t('nodeSetup.actions.launcherDefault')} onChange={event => edit(key, event.target.value)} /></label>)}</details> : null}
    </fieldset>
    {error ? <p role="alert" className="text-sm text-fw-danger">{error}</p> : null}
    {busy ? <p role="status" className="text-xs text-fw-text-muted">{t('nodeSetup.loading')}</p> : null}
    {savedApplies && !issued ? <div className="space-y-2" data-node-saved-credentials>
      <h3 className="text-sm font-semibold text-fw-text-strong">{t('nodeSetup.reconnect.savedTitle')}</h3>
      <p className="text-sm text-fw-text-muted">{t('nodeSetup.reconnect.saved', { node: nodeId })}</p>
      {saved ? commandBox(saved, 'saved', { 'data-node-start-command': '' }) : <button type="button" disabled={busy || !address} onClick={() => void run(false)} className={buttonClass}><RefreshCw className="h-4 w-4" />{t('nodeSetup.updateCommand')}</button>}
    </div> : null}
    {!issued ? <div className="space-y-2 border-t border-fw-border pt-3" data-node-replace>
      {confirm ? <>
        <p className="text-sm">{t('nodeSetup.reconnect.confirm', { node: nodeId })}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} disabled={busy} onClick={() => setConfirm(false)}>{t('nodeSetup.actions.cancel')}</button>
          <button type="button" data-node-replace-confirm className={`${buttonClass} text-fw-danger`} disabled={busy || usesPublicListener(address, listener)} onClick={() => void run(true)}>{app ? t('nodeSetup.reconnect.replaceShowCode') : t('nodeSetup.reconnect.replaceShowCommand')}</button>
        </div>
      </> : <>
        <p className="text-sm text-fw-text-muted">{t('nodeSetup.reconnect.replaceIntro', { node: nodeId })}</p>
        <button type="button" data-node-replace-start className={buttonClass} disabled={busy || !address || usesPublicListener(address, listener)} onClick={() => setConfirm(true)}>{t('nodeSetup.reconnect.replace')}</button>
      </>}
    </div> : <div className="space-y-3" data-node-replaced>
      <p className="text-sm text-fw-warning">{app ? t('nodeSetup.reconnect.replacedApp', { node: nodeId }) : t('nodeSetup.reconnect.replacedCommand', { node: nodeId })}</p>
      {app && issued.androidPairing ? <NodeAppPairing pairing={issued.androidPairing} /> : null}
      {!app && issued.command ? <>
        <p className="text-sm text-fw-text-muted">{launchMethod === 'bareMetalInstall' && fields.serviceScope === 'system' ? t('nodeSetup.reconnect.runHintSystem', { node: nodeId }) : t('nodeSetup.reconnect.runHint', { node: nodeId })}</p>
        {commandBox(issued.command, 'command', { 'data-node-command': '' })}
        <div><label className="block text-xs font-medium">{t('nodeSetup.actions.newToken')}<input aria-label={t('nodeSetup.actions.newTokenField')} readOnly className={`${fieldClass} font-mono`} value={issued.authToken} /></label><button type="button" className={`${buttonClass} mt-2`} onClick={() => void copy(issued.authToken!, 'token')}>{copied === 'token' ? t('nodeSetup.copied') : t('nodeSetup.actions.copyToken')}</button></div>
      </> : null}
      <p aria-live="polite" data-node-reconnect-status={connected ? 'connected' : 'waiting'} className={`text-sm ${connected ? 'font-medium text-fw-accent' : 'text-fw-text-muted'}`}>{connected ? t('nodeSetup.app.connected', { node: nodeId }) : t('nodeSetup.reconnect.waiting', { node: nodeId })}</p>
      <PreviousSetup previous={previous} nodeId={nodeId} />
    </div>}
  </div>
}
