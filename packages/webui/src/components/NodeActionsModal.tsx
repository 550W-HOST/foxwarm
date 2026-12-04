import { createPortal } from 'react-dom'
import { useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import Select from './Select'
import type { WebUiNodeTarget } from '../nodeTargets'
import { t, type PlainMessageKey } from '../i18n'
import { useI18n } from '../i18n/react'
import NodeAppPairing from './NodeAppPairing'
import type { NodePairing } from '../nodeAppPairing'

type Launch = Record<string, string>
type Command = { baseUrl: string; launchInfo: Launch; command?: string; requiresToken: boolean; authToken?: string; androidPairing?: NodePairing }
type Removal = { nodes: string[]; canDelete: boolean }
const methods = [
  ['bareMetal', 'nodeSetup.actions.method.bareMetal'], ['bareMetalBackground', 'nodeSetup.actions.method.bareMetalBackground'],
  ['bareMetalInstall', 'nodeSetup.actions.method.bareMetalInstall'], ['windows', 'nodeSetup.actions.method.windows'],
  ['interactive', 'nodeSetup.actions.method.interactive'], ['docker', 'nodeSetup.actions.method.docker'],
  ['shell', 'nodeSetup.actions.method.shell'], ['windowsShell', 'nodeSetup.actions.method.windowsShell'],
] as const
const SERVICE_SCOPES = [['user', 'nodeSetup.actions.scope.user'], ['system', 'nodeSetup.actions.scope.system']] as const
const fieldClass = 'mt-1 w-full rounded-lg border border-fw-border bg-fw-canvas px-3 py-2 text-sm text-fw-text-strong'
const buttonClass = 'rounded-lg border border-fw-border px-3 py-2 text-sm hover:bg-fw-hover disabled:opacity-50'

export default function NodeActionsModal({ node, action, onClose, onNodesChanged }: {
  node: WebUiNodeTarget
  action: 'command' | 'delete'
  onClose: () => void
  onNodesChanged: () => Promise<void>
}) {
  useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const mounted = useRef(false)
  const requests = useRef(new Set<AbortController>())
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [address, setAddress] = useState('')
  const [launch, setLaunch] = useState<Launch>({})
  const [command, setCommand] = useState<Command | null>(null)
  const [removal, setRemoval] = useState<Removal | null>(null)
  const [cascade, setCascade] = useState(false)
  const [confirmReissue, setConfirmReissue] = useState(false)
  const [copied, setCopied] = useState('')
  const endpoint = `${API_BASE_PATH}/nodes/${encodeURIComponent(node.id)}`
  const request = useCallback(async (suffix: string, method: string, body?: object) => {
    const controller = new AbortController()
    requests.current.add(controller)
    try {
      const response = await fetch(endpoint + suffix, {
        method, cache: 'no-store', signal: controller.signal,
        ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || t('nodeSetup.error.request'))
      return result
    } finally { requests.current.delete(controller) }
  }, [endpoint])

  useEffect(() => {
    mounted.current = true
    const previousFocus = document.activeElement
    dialog.current?.showModal()
    const fallbackUrl = `${window.location.origin}${API_BASE_PATH.slice(0, -4)}`
    void (action === 'delete' ? request('/removal', 'GET') : request('/restart-command', 'POST', { fallbackUrl }))
      .then(result => {
        if (!mounted.current) return
        if (action === 'delete') setRemoval(result)
        else { setCommand(result); setLaunch(result.launchInfo); setAddress(result.baseUrl) }
      }).catch(failure => { if (mounted.current) setError(failure.message) })
      .finally(() => { if (mounted.current) setBusy(false) })
    return () => {
      mounted.current = false
      requests.current.forEach(controller => controller.abort())
      requests.current.clear()
      if (previousFocus instanceof HTMLElement) previousFocus.focus()
    }
  }, [action, request])

  const update = (key: string, value: string) => {
    setLaunch(current => ({ ...current, [key]: value }))
    setCommand(null); setCopied(''); setConfirmReissue(false)
  }
  const generate = async (reissue: boolean) => {
    setBusy(true); setError(''); setCopied('')
    try {
      const result = await request(reissue ? '/reissue-token' : '/restart-command', 'POST', { baseUrl: address, ...launch })
      if (mounted.current) {
        setCommand(result); setLaunch(result.launchInfo); setAddress(result.baseUrl); setConfirmReissue(false)
        if (reissue) await onNodesChanged()
      }
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.actions.error.command')) }
    finally { if (mounted.current) setBusy(false) }
  }
  const remove = async () => {
    setBusy(true); setError('')
    try {
      await request(cascade ? '?cascade=true' : '', 'DELETE')
      await onNodesChanged()
      if (mounted.current) onClose()
    } catch (failure) { if (mounted.current) setError(failure instanceof Error ? failure.message : t('nodeSetup.actions.error.delete')) }
    finally { if (mounted.current) setBusy(false) }
  }
  const copy = async (text: string, kind: string) => {
    setError(''); setCopied('')
    try { await navigator.clipboard.writeText(text); if (mounted.current) setCopied(kind) }
    catch { if (mounted.current) setError(t('nodeSetup.actions.error.copy')) }
  }
  const shell = launch.method === 'shell' || launch.method === 'windowsShell'
  // The Foxwarm Node desktop app starts itself and pairs through a link, not a command.
  const app = (launch.method || node.launch?.method) === 'app'
  const issued = !!command?.authToken
  const extraPaths: Array<[string, PlainMessageKey]> = launch.method === 'docker'
    ? [['stateDir', 'nodeSetup.actions.path.stateDir'], ['composeFile', 'nodeSetup.actions.path.composeFile'], ['envFile', 'nodeSetup.actions.path.envFile']]
    : launch.method === 'windows' || launch.method === 'interactive'
      ? [['stateDir', 'nodeSetup.actions.path.stateDir'], ['sourceDir', 'nodeSetup.actions.path.sourceDir']] : []

  return createPortal(<dialog ref={dialog} data-node-actions aria-labelledby="node-actions-title"
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}
    className="m-auto max-h-[92vh] w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-2xl border border-fw-border bg-fw-surface p-5 text-fw-text shadow-xl backdrop:bg-black/50">
    <div className="mb-4 flex items-start justify-between gap-3">
      <div className="min-w-0"><h2 id="node-actions-title" className="text-lg font-semibold text-fw-text-strong">{action === 'delete' ? t('nodeSetup.actions.delete') : app ? t('nodeSetup.actions.reconnect') : t('nodeSetup.actions.start')}</h2><p className="break-all font-mono text-sm text-fw-text-muted">{node.id}</p></div>
      <button type="button" aria-label={t('nodeSetup.actions.close')} onClick={onClose} className="rounded p-1 hover:bg-fw-hover"><X size={20} /></button>
    </div>
    {error ? <p role="alert" className="mb-3 text-sm text-fw-danger">{error}</p> : null}
    {busy ? <p role="status" className="mb-3 text-sm text-fw-text-muted">{t('nodeSetup.loading')}</p> : null}
    {action === 'delete' ? <div className="space-y-4">
      <p className="text-sm">{t('nodeSetup.actions.deleteIntro')}</p>
      {removal && removal.nodes.length > 1 ? <>
        <p className="text-sm">{t('nodeSetup.actions.children')}</p>
        <ul className="max-h-48 overflow-y-auto break-all font-mono text-xs">{removal.nodes.slice(1).map(id => <li key={id}>{id}</li>)}</ul>
        {removal.canDelete ? <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={cascade} onChange={event => setCascade(event.target.checked)} />{t('nodeSetup.actions.cascade')}</label> : null}
      </> : null}
      {removal && !removal.canDelete ? <p className="text-sm text-fw-warning">{t('nodeSetup.actions.managed')}</p> : null}
      <div className="flex justify-end gap-2"><button className={buttonClass} onClick={onClose}>{t('nodeSetup.actions.cancel')}</button><button className={`${buttonClass} text-fw-danger`} disabled={busy || !removal?.canDelete || (removal.nodes.length > 1 && !cascade)} onClick={() => void remove()}>{t('nodeSetup.actions.delete')}</button></div>
    </div> : <div className="space-y-4">
      {app ? <>
        <p className="text-sm">{t('nodeSetup.actions.appStart')}</p>
        <fieldset disabled={busy || issued} className="disabled:opacity-70">
          <label className="block text-sm">{t('nodeSetup.mainAddress')}<input aria-label={t('nodeSetup.mainAddress')} className={fieldClass} value={address} onChange={event => { setAddress(event.target.value); setConfirmReissue(false) }} /></label>
        </fieldset>
        {issued && command?.androidPairing ? <>
          <p className="text-sm text-fw-warning">{t('nodeSetup.actions.appReissued')}</p>
          <NodeAppPairing pairing={command.androidPairing} />
        </> : null}
      </> : <>
      <fieldset disabled={busy || issued} className="space-y-3 disabled:opacity-70">
        <label className="block text-sm">{t('nodeSetup.actions.launchMethod')}<Select aria-label={t('nodeSetup.actions.launchMethod')} className={fieldClass} value={launch.method || ''} onChange={method => { setLaunch({ method, installDir: method === 'windows' ? 'C:\\foxwarm-node' : '/opt/foxwarm-node' }); setCommand(null); setCopied(''); setConfirmReissue(false) }} options={methods.map(([value, label]) => ({ value, label: t(label) }))} /></label>
        <label className="block text-sm">{t('nodeSetup.mainAddress')}<input aria-label={t('nodeSetup.mainAddress')} className={fieldClass} value={address} onChange={event => { setAddress(event.target.value); setCommand(null); setConfirmReissue(false) }} /></label>
        {!shell ? <label className="block text-sm">{t('nodeSetup.installDir')}<input aria-label={t('nodeSetup.installDir')} className={fieldClass} value={launch.installDir || ''} onChange={event => update('installDir', event.target.value)} /></label> : null}
        {launch.method === 'bareMetalInstall' ? <label className="block text-sm">{t('nodeSetup.actions.serviceScope')}<Select aria-label={t('nodeSetup.actions.serviceScope')} className={fieldClass} value={launch.serviceScope || 'user'} onChange={value => update('serviceScope', value)} options={SERVICE_SCOPES.map(([value, label]) => ({ value, label: t(label) }))} /></label> : null}
        {extraPaths.length ? <details><summary className="cursor-pointer text-sm text-fw-text-muted">{t('nodeSetup.actions.customPaths')}</summary>{extraPaths.map(([key, label]) => <label key={key} className="mt-2 block text-sm">{t(label)}<input aria-label={t(label)} className={fieldClass} value={launch[key] || ''} placeholder={t('nodeSetup.actions.launcherDefault')} onChange={event => update(key, event.target.value)} /></label>)}</details> : null}
        {!command ? <button type="button" className={buttonClass} onClick={() => void generate(false)}>{t('nodeSetup.updateCommand')}</button> : null}
      </fieldset>
      {command?.command ? <>
        <p className="text-sm text-fw-text-muted">{launch.serviceScope === 'system' ? t('nodeSetup.actions.runHintSystem') : t('nodeSetup.actions.runHint')}</p>
        {issued ? <p className="text-sm text-fw-warning">{t('nodeSetup.actions.tokenReplaced')}</p> : null}
        <pre data-node-start-command className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-fw-canvas p-3 text-xs">{command.command}</pre>
        <button type="button" className={buttonClass} onClick={() => void copy(command.command!, 'command')}>{copied === 'command' ? t('nodeSetup.copied') : t('nodeSetup.copyCommand')}</button>
        {issued ? <div><label className="block text-sm">{t('nodeSetup.actions.newToken')}<input aria-label={t('nodeSetup.actions.newTokenField')} readOnly className={`${fieldClass} font-mono`} value={command.authToken} /></label><button type="button" className={`${buttonClass} mt-2`} onClick={() => void copy(command.authToken!, 'token')}>{copied === 'token' ? t('nodeSetup.copied') : t('nodeSetup.actions.copyToken')}</button></div> : null}
      </> : shell ? <p className="text-sm text-fw-text-muted">{t('nodeSetup.actions.shellReissue')}</p> : null}
      </>}
      {!issued ? <div className="border-t border-fw-border pt-3">
        {confirmReissue ? <><p className="mb-3 text-sm">{t('nodeSetup.actions.reissueConfirm', { node: node.id })}</p><div className="flex flex-wrap gap-2"><button className={buttonClass} disabled={busy} onClick={() => setConfirmReissue(false)}>{t('nodeSetup.actions.cancel')}</button><button className={`${buttonClass} text-fw-danger`} disabled={busy} onClick={() => void generate(true)}>{app ? t('nodeSetup.actions.appReissueAndShow') : t('nodeSetup.actions.reissueAndShow')}</button></div></>
          : <><p className="mb-2 text-sm text-fw-text-muted">{app ? t('nodeSetup.actions.appLost') : shell ? t('nodeSetup.actions.shellReplace') : t('nodeSetup.actions.lost')}</p><button className={buttonClass} disabled={busy || !command} onClick={() => setConfirmReissue(true)}>{app ? t('nodeSetup.actions.appReissue') : t('nodeSetup.actions.reissue')}</button></>}
      </div> : null}
    </div>}
  </dialog>, document.body)
}
