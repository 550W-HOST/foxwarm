import { useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, ChevronRight, CircleAlert, KeyRound, Lock, RotateCw, TriangleAlert, X } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { createUniqueSecret, secretReference } from '../setupModels'
import {
  adapters, channelError, channelNames, credentials, fields, idProblem, labels, methods, nextName, setupRequest,
  type Adapter, type ChannelChanges, type ChannelReceipt, type ChannelStatus, type Field, type Instance, type Method, type Values,
} from '../setupChannels'
import { useBackdropDismiss } from './backdropDismiss'
import { OverlayOwnerVisible } from './menuPositioning'
import ChannelMark from './ChannelMark'
import Select from './Select'

export type ChannelAction = { kind: 'pick' } | {
  kind: 'form' | 'toggle' | 'qr'
  type: Adapter
  instance?: Instance
  row?: ChannelStatus
}
export type ChannelSave = (baseline: string, write: () => Promise<ChannelReceipt>) => Promise<ChannelReceipt>
interface Props {
  action: ChannelAction
  channels: ChannelStatus[]
  sharedAccess: string[]
  baseline: string
  callback: boolean
  guard: 'management.channels.changed' | 'management.channels.dirty' | null
  saving: boolean
  save: ChannelSave
  openFile?: () => void
  /** The picker's title: the Add button's label. */
  addTitle?: string
  open: (action: ChannelAction) => void
  close: () => void
  onSaved: (id: string, data: ChannelReceipt) => void
}
const advice = {
  telegram: 'management.channels.telegramHint', matrix: 'management.channels.matrixHint', weixin: 'management.channels.weixinHint',
  wework: 'management.channels.weworkHint', qqbot: 'management.channels.qqbotHint',
} as const
const methodNames = { socket: 'management.channels.socket', hook: 'management.channels.hook', callback: 'management.channels.callback' } as const
const examples: Values = { homeserver: 'https://matrix.example.org', botUserId: '@bot:example.org', appId: '20123456', listenPort: '8080', listenPath: '/wecom' }
const userExamples = { telegram: '10000001', matrix: '@alex:example.org', wework: 'alex', qqbot: 'user_openid', weixin: 'user-id' }

function Warning({ children, error }: { children: ReactNode; error?: boolean }) {
  return <div role="alert" className={`channel-banner ${error ? 'bg-fw-danger-surface border-fw-danger-border text-fw-danger' : 'bg-fw-warning-surface border-fw-warning-border text-fw-warning'}`}>
    {error ? <CircleAlert size={16} /> : <TriangleAlert size={16} />}<span>{children}</span>
  </div>
}

type SecretChoice = { mode: 'new' | 'select' | 'created'; value: string }
type Store = { locked: boolean; names: string[]; used: string[] }
function proposedName(id: string, field: Field, store: Store) {
  const safe = id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 30)
  return nextName(`channel.${safe}.${field.toLowerCase()}`, store.used)
}
function Credential({ field, id, existing, choice, change, store }: {
  field: Field; id: string; existing?: string; choice?: SecretChoice; change: (next?: SecretChoice) => void; store: Store
}) {
  const { t } = useI18n()
  const keep = existing && !choice
  const select = choice?.mode === 'select'
  const created = choice?.mode === 'created'
  const name = `channel-${field}`
  return <div className="field" data-channel-credential={field}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label htmlFor={name}>{t(labels[field])}</label>
      {!keep && <div className="flex gap-3">
        {!created && store.names.length > 0 && <button type="button" className="link" onClick={() => change({ mode: select ? 'new' : 'select', value: '' })}>{t(select ? 'management.channels.useNew' : 'management.channels.useExisting')}</button>}
        {existing && <button type="button" className="link" onClick={() => change()}>{t('management.channels.undo')}</button>}
      </div>}
    </div>
    {keep || created ? <div className="kept"><KeyRound size={15} /><span>{created ? t('management.channels.secretCreated', { name: choice.value })
      : existing === 'literal:' ? t('management.channels.inFile') : existing}</span>
      <button type="button" id={name} className="link" onClick={() => change({ mode: 'new', value: '' })}>{t('management.channels.change')}</button>
    </div> : select ? <Select id={name} className="input" value={choice.value} onChange={value => change({ mode: 'select', value })}
      options={[{ label: t('management.channels.selectSecret'), value: '', disabled: true }, ...store.names.map(value => ({ value, label: value }))]} />
      : <>
        <input className="input" type="password" id={name} required autoComplete="new-password" value={choice?.value ?? ''} onChange={e => change({ mode: 'new', value: e.target.value })} />
        {store.locked ? <Warning>{t('management.channels.locked')}</Warning> : <small className="flex items-start gap-1"><Lock className="mt-0.5 shrink-0" size={12} />{t('management.channels.newSecret', { name: proposedName(id, field, store) })}</small>}
      </>}
  </div>
}

async function qrImage(value: string) {
  const text = value.trim()
  if (/^data:image\//i.test(text)) return text
  if (/^[A-Za-z0-9+/=\s]+$/.test(text) && text.replace(/\s/g, '').length > 80) return `data:image/png;base64,${text.replace(/\s/g, '')}`
  const qrcode = await import('qrcode')
  return qrcode.toDataURL(text, { margin: 2, width: 256 })
}

function WeixinLogin({ id, editId, saving, check, clearCheckError, inherited, replacing }: {
  clearCheckError: () => void
  id: string; inherited: boolean; replacing: boolean; editId?: (id: string) => string; saving: boolean; check: (key: string) => Promise<ChannelReceipt | undefined>
}) {
  const { t } = useI18n()
  const [changing, setChanging] = useState(false)
  const [newId, setNewId] = useState(id)
  const [attempt, retry] = useState(0)
  const [code, setCode] = useState<{ key: string; src: string } | null>(null)
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<'scan' | 'pending' | 'expired'>('scan')
  useEffect(() => {
    let current = true
    setError('')
    setCode(null)
    setPhase('scan')
    void setupRequest<{ sessionKey: string; qrcodeUrl: string }>('weixin/login/start', { channelId: id })
      .then(async data => {
        if (!data.qrcodeUrl?.trim() || !data.sessionKey) throw new Error(t('management.channels.weixin.noCode'))
        const src = await qrImage(data.qrcodeUrl)
        if (current) setCode({ key: data.sessionKey, src })
      })
      .catch(err => { if (current) setError(err.message) })
    return () => { current = false }
  }, [id, attempt, t])
  const refresh = () => { clearCheckError(); setCode(null); retry(n => n + 1) }
  const wait = async () => {
    if (!code || saving) return
    const data = await check(code.key)
    if (data && !data.connected) setPhase(data.expired ? 'expired' : 'pending')
  }
  const expired = phase === 'expired'
  return <>
    <div data-setup-weixin className="body text-center">
      {changing ? <div className="field">
        <label htmlFor="channel-id">{t('management.channels.id')}</label>
        <input className="input" id="channel-id" value={newId} onChange={event => { setNewId(event.target.value); setError('') }} />
        {error && <Warning error>{error}</Warning>}
      </div> : <>
        <div className="flex items-center justify-center gap-2 text-[13px] text-fw-text-muted">
          <span className="shrink-0">{t('management.channels.id')}</span><code className="text-fw-text-strong">{id}</code>
          {editId && <button className="link shrink-0" disabled={saving} onClick={() => { setChanging(true); setNewId(id); setError('') }}>{t('management.channels.change')}</button>}
        </div>
        <div className="mx-auto my-4 flex size-48 flex-col items-center justify-center gap-3 rounded-lg bg-fw-surface-sunken text-fw-text-muted">
          {expired || error ? <><CircleAlert size={26} /><strong>{expired ? t('management.channels.weixin.expired') : t('management.channels.weixin.noCode')}</strong></>
            : code ? <img className="size-full rounded-lg bg-white object-contain p-1" src={code.src} alt={t('management.channels.weixin.qr')} /> : t('common.loading')}
        </div>
        {error ? <Warning error>{error}</Warning> : !expired && code && <p role="status" className="text-fw-text-strong">{saving ? t('management.channels.weixin.checking') : phase === 'pending' ? t('management.channels.weixin.pending') : t('management.channels.weixin.scan')}</p>}
        {inherited && <Warning>{t('management.channels.inherited', { id: 'weixin' })}</Warning>}
        <p className="mt-3 text-[13px] leading-5 text-pretty text-fw-text-muted">{replacing && <>{t('management.channels.weixin.replace')} </>}{t('management.channels.weixin.confirm')}</p>
      </>}
    </div>
    <footer>{changing ? <>
      <button className="channel-button" onClick={() => { setChanging(false); setError(''); if (!code) refresh() }}>{t('common.cancel')}</button>
      <button className="channel-button primary" onClick={() => {
        const problem = editId?.(newId.trim())
        if (problem) return setError(problem)
        setChanging(false); refresh()
      }}>{t('management.channels.weixin.newCode')}</button>
    </> : <>
      <button className="channel-button" onClick={refresh} disabled={saving || (!code && !error)}><RotateCw size={14} />{t('management.channels.weixin.newCode')}</button>
      {!expired && !error && <button className="channel-button primary" data-channel-check disabled={saving || !code} onClick={() => void wait()}>{t('management.channels.weixin.check')}</button>}
    </>}</footer>
  </>
}

export default function ChannelDialog({ action, baseline, callback, channels, sharedAccess, guard, saving, save, open, openFile, addTitle, close, onSaved }: Props) {
  const { t, locale } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const visible = useContext(OverlayOwnerVisible)
  const { kind } = action
  const { type, instance, row } = action.kind === 'pick' ? { type: null } : action
  const initialId = instance?.id ?? nextName(type ?? '', channels.map(row => row.channelId).concat(channels.some(row => row.type === type) && type ? [type] : []))
  const [id, setId] = useState(initialId)
  const [method, setMethod] = useState<Method>(instance?.method ?? 'socket')
  const [values, setValues] = useState<Values>({})
  const [choices, setChoices] = useState<Partial<Record<Field, SecretChoice>>>({})
  const [mention, setMention] = useState(instance?.mention ?? true)
  const initialUsers = instance?.users.join('\n') ?? ''
  const [users, setUsers] = useState(initialUsers)
  const [store, setStore] = useState<Store | null>(null)
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState<'back' | 'close' | null>(null)
  const disabled = row?.enabled === false
  const needsStore = (kind === 'form' && type !== 'weixin') || kind === 'qr'
  const touched = kind === 'form' && (id !== initialId || Object.keys(values).length > 0 || Object.values(choices).some(Boolean)
    || users !== initialUsers || mention !== (instance?.mention ?? true) || method !== (instance?.method ?? 'socket'))
  const exit = (where: 'back' | 'close' = 'close') => {
    if (saving) return
    if (discard) return setDiscard(null)
    if (touched) return setDiscard(where)
    if (where === 'back') open({ kind: 'pick' })
    else close()
  }
  const backdrop = useBackdropDismiss(() => exit())
  useLayoutEffect(() => {
    const element = dialog.current!
    if (!visible) return
    element.showModal()
    element.querySelector('h2')?.focus({ preventScroll: true })
    return () => element.close()
  }, [visible])
  useEffect(() => {
    if (!needsStore || guard || store) return
    let current = true
    void setupRequest<{ locked: boolean; secrets: { name: string; isSet: boolean }[]; missing: { name: string }[] }>('secrets')
      .then(data => {
        if (current) setStore({ locked: data.locked, names: data.secrets.filter(s => s.isSet).map(s => s.name), used: [...data.secrets, ...data.missing].map(s => s.name) })
      })
      .catch(err => { if (current) setError(err.message) })
    return () => { current = false }
  }, [guard, needsStore, store])

  const name = type ? t(channelNames[type]) : ''
  const withLeadingSpace = (text: string) => locale === 'zh-CN' && /^[a-z]/i.test(text) ? ` ${text}` : text
  const titleName = withLeadingSpace(name)
  const title = discard ? t('management.channels.discardTitle') : kind === 'pick' ? addTitle ?? t('management.channels.add')
    : kind === 'qr' ? t(row?.configured ? 'management.channels.weixin.reconnect' : 'management.channels.weixin.title')
    : kind === 'toggle' ? t(disabled ? 'management.channels.enableTitle' : 'management.channels.disableTitle', { name: titleName })
    : t(instance ? 'management.channels.editTitle' : 'management.channels.newTitle', { name: titleName })
  const access = type !== 'wework' || method !== 'hook'
  const allowed = [...new Set(users.split('\n').map(line => line.trim()).filter(Boolean))]
  const removed = instance?.users.some(user => !allowed.includes(user))
  const required = type ? fields[type === 'wework' ? method : type] : []
  const actualId = instance?.id ?? id.trim()
  const run = async (write: () => Promise<ChannelReceipt>) => {
    if (saving || guard) return
    setError('')
    try {
      const data = await save(baseline, write)
      if (kind !== 'qr' || data.connected) onSaved(actualId, data)
      return data
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  const apply = (changes: ChannelChanges) => setupRequest<ChannelReceipt>('config', { channelId: actualId, baseYaml: baseline, changes })
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!type || saving || guard) return
    const problem = !instance && idProblem(actualId, channels)
    if (problem) return setError(problem)
    const changes: ChannelChanges = instance ? {} : { type, enabled: true }
    const socket = type === 'wework' && method === 'socket'
    const target: ChannelChanges = socket ? { enabled: true } : changes
    if (socket) changes.aibot = { websocket: target }
    if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'activate') changes.enabled = true
    if (access && users !== initialUsers) changes.allowedUsers = allowed
    if (type === 'qqbot' && mention !== (instance?.mention ?? true)) changes.requireMention = mention
    for (const key of required) {
      if (credentials.has(key)) {
        if (choices[key]?.value.trim() || (!choices[key] && instance?.values[key])) continue
      } else {
        const value = (values[key] ?? instance?.values[key] ?? '').trim()
        if (value) {
          if (value !== instance?.values[key]) target[key] = key === 'listenPort' ? Number(value) : value
          continue
        }
      }
      return setError(t('management.channels.required', { field: withLeadingSpace(t(labels[key])) }))
    }
    void run(async () => {
      for (const key of required) {
        const choice = choices[key]
        if (!choice || !store) continue
        if (choice.mode !== 'new') {
          target[key] = secretReference(choice.value)
          continue
        }
        if (store.locked) throw new Error(t('management.channels.locked'))
        const result = await createUniqueSecret(API_BASE_PATH, proposedName(actualId, key, store), choice.value.trim())
        if (!result.ok) throw new Error(result.locked ? t('management.channels.locked') : result.error)
        // If a subsequent field or the config save fails, retries reuse this reference.
        setChoices(previous => ({ ...previous, [key]: { mode: 'created', value: result.name } }))
        setStore(previous => previous && ({ ...previous, names: [...previous.names, result.name], used: [...previous.used, result.name] }))
        target[key] = result.reference
      }
      return apply(changes)
    })
  }
  const cancel = <button className="channel-button" type="button" disabled={saving} onClick={() => exit()}>{t('common.cancel')}</button>
  return createPortal(<dialog className="channel-dialog" ref={dialog} data-channel-dialog={kind} aria-labelledby="channel-title" {...backdrop}
    onCancel={event => { event.preventDefault(); exit() }}>
    <header>
      {!instance && type && !discard && <button className="channel-icon -ml-2" aria-label={t('common.back')} data-tooltip disabled={saving} onClick={() => exit('back')}><ArrowLeft size={18} /></button>}
      {type && <ChannelMark kind={type} />}
      <div className="min-w-0"><h2 id="channel-title" tabIndex={-1}>{title}</h2>
        {instance && kind === 'form' && <code className="block truncate text-[13px] text-fw-text-muted" title={id}>{id}</code>}
      </div>
      <button className="channel-icon -mr-1.5 ml-auto" aria-label={t('common.close')} data-tooltip disabled={saving} onClick={() => exit()}><X size={19} /></button>
    </header>
    {guard && touched && !discard && <div className="px-5 pt-3"><Warning>{t(guard)}</Warning></div>}
    {error && !discard && !guard && <div className="max-h-[25dvh] overflow-auto px-5 pt-3"><Warning error>{error}</Warning></div>}
    {discard ? <>
      <div className="body">{t('management.channels.discardText')}</div>
      <footer><button className="channel-button" onClick={() => setDiscard(null)}>{t('management.channels.keepEditing')}</button>
        <button className="channel-button danger" onClick={() => discard === 'back' ? open({ kind: 'pick' }) : close()}>{t('management.channels.discard')}</button></footer>
    </> : guard && !touched ? <>
      <div className="body">{t(guard)}</div>
      <footer>{guard === 'management.channels.changed'
        ? <button className="channel-button primary" onClick={close}>{t('common.close')}</button>
        : <>{cancel}{openFile && <button className="channel-button primary" onClick={() => { close(); openFile() }}>{t('management.channels.openFile')}</button>}</>}
      </footer>
    </> : !type ? <div className="chooser">{adapters.map(key => <button key={key} data-channel-pick={key} onClick={() => open({ kind: key === 'weixin' ? 'qr' : 'form', type: key })}>
      <ChannelMark kind={key} /><span className="flex-1"><strong>{t(channelNames[key])}</strong>
        <small>{t(key === 'wework' && !callback ? 'management.channels.weworkHostedHint' : advice[key])}</small></span><ChevronRight size={17} className="text-fw-text-muted" />
    </button>)}</div> : kind === 'toggle' ? <>
      <div className="body"><p>{t(disabled ? 'management.channels.enableBody' : 'management.channels.disableBody', { id })}</p>
        <small className="mt-3">{t('management.channels.restarts')}</small></div>
      <footer>{cancel}<button data-channel-confirm className={`channel-button ${disabled ? 'primary' : 'danger'}`} disabled={saving} onClick={() => void run(() => apply({ enabled: disabled }))}>
        {saving ? t('common.saving') : t(disabled ? 'management.channels.enable' : 'management.channels.disable')}</button></footer>
    </> : needsStore && !store ? <div className="body">{error ? cancel : t('common.loading')}</div>
      : kind === 'qr' ? store?.locked ? <div className="body"><Warning>{t('management.channels.locked')}</Warning></div>
      : <WeixinLogin id={id} saving={saving} clearCheckError={() => setError('')} replacing={!!row?.configured} inherited={id !== type && sharedAccess.includes(type)} editId={instance ? undefined : next => {
        const problem = idProblem(next, channels)
        if (!problem) setId(next)
        return problem
      }} check={sessionKey => run(() => setupRequest<ChannelReceipt>('weixin/login/wait', { channelId: id, sessionKey, storeToken: true }))} />
      : <form className="flex min-h-0 flex-col" autoComplete="off" onSubmit={submit}>
        <fieldset disabled={saving} className="body flex flex-col gap-4">
          {row?.enabled && row.lastError && row.configured && <Warning error>{channelError(row)}</Warning>}
          {!instance && <div className="field"><label htmlFor="channel-id">{t('management.channels.id')}</label>
            <input className="input" id="channel-id" required spellCheck={false} value={id} onChange={e => { setId(e.target.value); setError('') }} /></div>}
          {type === 'wework' && <div className="field">
            <label htmlFor="channel-method">{t('management.channels.method')}</label>
            {instance ? <span>{t(methodNames[method])}</span> : <Select id="channel-method" className="input" value={method} onChange={key => { setMethod(key as Method); setError('') }}
              options={methods.filter(key => key !== 'callback' || callback).map(value => ({ value, label: t(methodNames[value]) }))} />}
            {method !== 'socket' && <small>{t(method === 'hook' ? 'management.channels.hookNote' : 'management.channels.callbackNote')}</small>}
          </div>}
          {required.map(key => credentials.has(key) && store ? <Credential field={key} key={key} id={actualId} store={store}
            existing={instance?.values[key]} choice={choices[key]} change={choice => { setChoices(previous => ({ ...previous, [key]: choice })); setError('') }} />
            : <div className="field" key={key}>
              <label htmlFor={`channel-${key}`}>{t(labels[key])}</label>
              <input className="input" id={`channel-${key}`} required type={key === 'homeserver' ? 'url' : key === 'listenPort' ? 'number' : 'text'} min={1} max={65535}
                spellCheck={false} value={values[key] ?? instance?.values[key] ?? ''} placeholder={examples[key]} onChange={e => { setValues({ ...values, [key]: e.target.value }); setError('') }} />
              {key === 'homeserver' && <small>{t('management.channels.room')}</small>}
              {key === 'homeserver' && instance?.values.accessToken && !choices.accessToken && values.homeserver !== undefined && values.homeserver.trim() !== instance.values.homeserver && <Warning>{t('management.channels.newServer')}</Warning>}
            </div>)}
          {type === 'qqbot' && <label className="flex cursor-pointer items-center gap-2"><input type="checkbox" className="size-4 accent-fw-accent" checked={mention} onChange={e => setMention(e.target.checked)} />{t('management.channels.mention')}</label>}
          {access && <div className="field border-t border-fw-border pt-4">
            <div className="flex items-center justify-between gap-2"><label htmlFor="channel-users">{t('management.channels.users')}</label><small>{t('management.channels.optional')}</small></div>
            <textarea className="input" rows={2} id="channel-users" spellCheck={false} value={users} placeholder={userExamples[type]} onChange={e => setUsers(e.target.value)} />
            <small>{t('management.channels.usersHelp')}</small>
            {instance?.allowAll ? <Warning>{t('management.channels.allowAll')}</Warning> : !users.trim() && <small>{t('management.channels.usersEmpty')}</small>}
            {instance?.otherAccess && <Warning>{t('management.channels.otherAccess')}</Warning>}
            {type !== actualId && sharedAccess.includes(type) && <Warning>{t('management.channels.inherited', { id: type })}</Warning>}
            {removed && <Warning>{t('management.channels.removed')}</Warning>}
          </div>}
        </fieldset>
        <footer><small>{t('management.channels.restarts')}</small><div className="flex flex-wrap justify-end gap-2">{cancel}
          <button type="submit" data-channel-save disabled={!!guard || saving || (!!instance && !touched)} className={`channel-button ${disabled ? '' : 'primary'}`}>
            {saving ? t('common.saving') : instance ? t('common.save') : t('management.channels.addEnable')}</button>
          {disabled && <button type="submit" value="activate" className="channel-button primary" disabled={!!guard || saving}>{t('management.channels.saveEnable')}</button>}
        </div></footer>
      </form>}
  </dialog>, document.body)
}
