import { useMemo, useState, type ReactNode } from 'react'
import { Check, CircleAlert, CircleCheck, Ellipsis, FileCode2, PauseCircle, Pencil, Plus, Power, ScanLine, TriangleAlert, X } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { ManagementSectionActions } from '../management/ManagementRuntime'
import { adapters, channelError, channelNames, editableInstance, inspectChannels, labels, type Adapter, type ChannelReceipt, type ChannelStatus } from '../setupChannels'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import ChannelMark from './ChannelMark'
import ChannelDialog, { type ChannelAction, type ChannelSave } from './ChannelDialog'
import './channels.css'

interface Props {
  channels: ChannelStatus[]
  sharedAccess: string[]
  rawYaml: string
  dirty: boolean
  saving: boolean
  callback: boolean
  unavailable?: string
  /** Opens the config file; absent where it isn't offered (simple mode's Settings). */
  openFile?: () => void
  /** Simple mode's Settings: chat apps only (no built-in WebUI row) and its own wording. */
  simple?: boolean
  refresh: ReactNode
  save: ChannelSave
}

function Receipt({ id, data, dismiss }: { id: string; data: ChannelReceipt; dismiss: () => void }) {
  const { t } = useI18n()
  const failed = data.reload?.statuses?.filter(row => row.enabled && (!row.running || row.lastError)).map(row => row.channelId) ?? []
  const restart = data.restartRequired ?? []
  const partial = data.notApplied?.some(setting => !restart.includes(setting))
  const warning = partial || failed.length || data.reload?.available === false || restart.length
  return <div role="status" data-channel-saved={id} className={`channel-banner mb-3 ${warning ? 'text-fw-warning bg-fw-warning-surface border-fw-warning-border' : 'text-fw-success bg-fw-success-surface border-fw-success-border'}`}>
    {warning ? <TriangleAlert size={16} /> : <Check size={16} />}
    <span className="min-w-0 flex-1">{failed.length ? t('management.channels.partial', { channels: failed.join(', ') })
      : partial ? t('management.config.partial') : data.reload?.available === false ? t('management.config.later')
        : t('management.channels.saved', { id })}
      {restart.length > 0 && <> {t('management.channels.pendingRestart', { settings: restart.join(', ') })}</>}
    </span>
    <button aria-label={t('common.close')} data-tooltip onClick={dismiss}><X size={16} /></button>
  </div>
}

function ChannelRow({ row, node, callback, multiple, openFile, open }: {
  row: ChannelStatus; node: unknown; callback: boolean; multiple: boolean; openFile?: () => void; open?: (action: ChannelAction) => void
}) {
  const { t, locale } = useI18n()
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const { channelId: id, type, running, configured, enabled, lastError } = row
  const builtin = id === 'webui'
  const known = adapters.includes(type as Adapter)
  const name = builtin ? 'WebUI' : known ? t(channelNames[type as Adapter]) : type
  const instance = open && editableInstance(row, node, callback)
  const editable = instance && { type: instance.type, instance, row }
  const needs = !configured && known && !builtin
  const login = type === 'weixin'
  const disabled = !builtin && !enabled
  const broken = !disabled && !needs && !!lastError
  const problem = broken || !running || needs
  const state = disabled ? t('management.channels.disabled') : needs ? t('management.channels.needsSetup')
    : broken ? running ? t('management.channels.error') : t('management.channels.failed')
    : running ? t('management.channels.running') : t('management.channels.stopped')
  const reason = needs && instance?.missing.length ? t('management.channels.missing', {
    fields: instance.missing.map(field => t(labels[field])).join(locale === 'zh-CN' ? '、' : ', '),
  }) : !disabled ? channelError(row) : null
  const Icon = disabled ? PauseCircle : broken ? CircleAlert : needs ? TriangleAlert : running ? CircleCheck : PauseCircle
  const tone = disabled ? 'text-fw-text-muted' : broken ? 'text-fw-danger' : problem ? 'text-fw-warning' : 'text-fw-success'
  const showId = !builtin && (multiple || id !== name && id !== type && !(type === 'qqbot' && id === 'qq'))
  const signIn = login && (needs || broken)
  const primary = signIn ? 'qr' : disabled && !needs ? 'toggle' : 'form'
  const actionLabel = signIn ? t(needs ? 'management.channels.weixin.signIn' : 'management.channels.weixin.again') : needs ? t('management.channels.setUp')
    : disabled ? t('management.channels.enable') : problem ? t('management.channels.review') : t('management.channels.edit')
  const entries: ContextMenuEntry[] = []
  if (open && editable) {
    if (primary !== 'form' && !(login && needs)) entries.push({ key: 'edit', icon: <Pencil size={15} />, label: t('management.channels.edit'), onSelect: () => open({ kind: 'form', ...editable }) })
    if (login && primary !== 'qr') entries.push({ key: 'qr', icon: <ScanLine size={15} />, label: t('management.channels.weixin.again'), onSelect: () => open({ kind: 'qr', ...editable }) })
    if (openFile) entries.push({ key: 'config', icon: <FileCode2 size={15} />, label: t('management.channels.editConfig'), onSelect: openFile })
    if (!disabled) entries.push({ key: 'disable', icon: <Power size={15} />, label: t('management.channels.disable'), onSelect: () => open({ kind: 'toggle', ...editable }) })
  }
  return <li data-setup-channel={id} className="channel-row">
    <div className="channel-identity">
      <ChannelMark kind={builtin ? 'webui' : type} />
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-px [overflow-wrap:anywhere]">
        <strong className="text-sm font-semibold text-fw-text-strong">{name}</strong>
        {showId && <code className="w-full text-xs text-fw-text-muted">{id}</code>}
        {builtin && <span className="rounded border border-fw-border px-1.5 text-[11px] leading-[18px] text-fw-text-muted">{t('management.channels.builtin')}</span>}
      </div>
    </div>
    <div className="channel-health">
      <span className={`flex items-center gap-1.5 text-[13px] font-medium leading-5 ${tone}`}><Icon size={15} aria-hidden="true" />{state}</span>
      {reason && <p>{reason}</p>}
    </div>
    {!builtin && <div className="channel-actions">
      {open && editable ? <>
        <button data-channel-action={primary} className={`channel-button ${needs && !disabled ? 'highlight' : ''}`} onClick={() => open({ kind: primary, ...editable })}>{actionLabel}</button>
        {/* Without the config file (simple mode's Settings), a disabled channel can have nothing more. */}
        {entries.length > 0 && <>
          <button data-channel-action="more" aria-label={t('management.channels.more', { id })} data-tooltip className="channel-icon" aria-haspopup="menu" aria-expanded={!!trigger} onClick={e => setTrigger(trigger ? null : e.currentTarget)}><Ellipsis size={18} /></button>
          <ContextMenu open={!!trigger} anchor={trigger} trigger={trigger} preferredPlacement="bottom-end" entries={entries} focusOnOpen onClose={() => { setTrigger(null); trigger?.focus({ preventScroll: true }) }} />
        </>}
      </> : node !== undefined && openFile && <button className="channel-button" onClick={openFile}>{t('management.section.config')}</button>}
    </div>}
  </li>
}

export default function ChannelsPanel({ channels, sharedAccess, rawYaml, dirty, saving, callback, unavailable, openFile, simple = false, refresh, save }: Props) {
  const { t } = useI18n()
  const listed = useMemo(() => simple ? channels.filter(row => row.channelId !== 'webui') : channels, [channels, simple])
  const { writable, byId } = useMemo(() => inspectChannels(rawYaml), [rawYaml])
  const [dialog, setDialog] = useState<{ action: ChannelAction; baseline: string } | null>(null)
  const [receipt, setReceipt] = useState<{ id: string; data: ChannelReceipt } | null>(null)
  const open = (action: ChannelAction) => {
    setReceipt(null)
    setDialog({ action, baseline: rawYaml })
  }
  const fileLabel = t('management.channels.editConfig')
  const addLabel = t(simple ? 'simple.settings.connectChatApp' : 'management.channels.add')
  return <div className="channel-list-wrap">
    <ManagementSectionActions>
      {openFile && <button data-setup-edit-config aria-label={fileLabel} data-tooltip onClick={openFile} className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium text-fw-text hover:bg-fw-hover">
        <FileCode2 size={15} aria-hidden="true" /><span className="management-action-label">{fileLabel}</span>
      </button>}
      {!unavailable && writable && <button data-channel-add className="channel-button primary" aria-label={addLabel} data-tooltip disabled={saving} onClick={() => open({ kind: 'pick' })}>
        <Plus size={16} /><span className="management-action-label">{addLabel}</span>
      </button>}
      {refresh}
    </ManagementSectionActions>
    {(dirty || !writable) && <div className="channel-banner mb-3 border-fw-warning-border bg-fw-warning-surface text-fw-warning">
      <TriangleAlert size={16} /><span className="flex-1">{t(dirty ? 'management.channels.dirty' : 'management.channels.fileOnly')}</span>
      {openFile && <button className="font-medium hover:underline" onClick={openFile}>{t('management.channels.openFile')}</button>}
    </div>}
    {receipt && <Receipt {...receipt} dismiss={() => setReceipt(null)} />}
    {/* Where a chat's messages go: a new conversation for each chat (ResolveChannelAsync). */}
    {!unavailable && <p data-channels-destination className="mb-3 text-sm text-fw-text-muted">{t(simple ? 'management.channels.newTopic' : 'management.channels.newSession')}</p>}
    {listed.length ? <ul data-setup-channels aria-label={t('management.section.channels')} className="overflow-hidden rounded-lg border border-fw-border">
      {listed.map(row => <ChannelRow key={row.channelId} row={row} node={byId.get(row.channelId)} callback={callback}
        multiple={listed.some(other => other !== row && other.type === row.type)} openFile={openFile} open={!unavailable && writable ? open : undefined} />)}
    </ul> : <p data-channels-empty className="text-sm text-fw-text-muted">{t(simple ? 'simple.settings.chatAppsEmpty' : 'management.channels.empty')}</p>}
    {unavailable && <p className="mt-4 text-sm text-fw-text">{unavailable}</p>}
    {dialog && <ChannelDialog key={dialog.action.kind} {...dialog} channels={channels} sharedAccess={sharedAccess} callback={callback} saving={saving} save={save}
      guard={dialog.baseline !== rawYaml ? 'management.channels.changed' : dirty ? 'management.channels.dirty' : null}
      openFile={openFile} addTitle={simple ? addLabel : undefined} open={open} close={() => setDialog(null)}
      onSaved={(id, data) => { setReceipt({ id, data }); setDialog(null) }} />}
  </div>
}
