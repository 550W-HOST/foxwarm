import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { KeyRound, Plus } from 'lucide-react'
import { ManagementSectionActions } from '../management/sectionActions'
import EmptyState from './EmptyState'
import FormDialog from './FormDialog'
import { API_BASE_PATH } from '../config'
import { formatEventTime, t, type PlainMessageKey } from '../i18n'
import { useI18n } from '../i18n/react'
import { useLiveEntry } from './LiveCalls'
import { useConfirm } from './ConfirmDialog'

type Usage = { kind: 'provider' | 'channel' | 'mcp' | 'setting'; id: string }
type Secret = {
  name: string
  description: string
  isSet: boolean
  redactable: boolean
  updatedAt: number
  setAt?: number | null
  retiredVersions: number
  retainedUntil?: number | null
  usages: Usage[]
  owner?: { kind: 'instance' } | { kind: 'agent'; agent: string }
}
type Exposure = { label: string; count: number; lastSeenAt: number; lastSource: string; lastSessionId?: string | null }
type Payload = {
  locked: boolean
  lockMessage?: string | null
  keyFile: string
  minimumRedactableLength: number
  retiredRetentionDays: number
  secrets: Secret[]
  missing: Array<{ name: string; usages: Usage[] }>
  exposures: Exposure[]
}

// Control styles follow the other Setup panels (Models form, Browser appearance).
const inputClass = 'w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:opacity-70'
const labelClass = 'block text-sm font-medium text-fw-text-strong'
const hintClass = 'mt-1 text-xs text-fw-text-muted'
const sectionClass = 'border-t border-fw-border pt-5 dark:border-fw-border-muted'
const headingClass = 'text-fw-ui font-semibold text-fw-text-strong'
const SECRET_SYNTAX = '${secret:NAME}'
const listClass = 'mt-4 overflow-hidden rounded-lg border border-fw-border bg-fw-surface'
const rowClass = 'flex flex-wrap items-start gap-x-4 gap-y-3 border-t border-fw-border px-4 py-3 first:border-t-0'
const nameClass = 'break-all font-mono text-sm font-medium text-fw-text-strong'
const metaClass = 'mt-1 text-xs text-fw-text-muted'
const buttonBase = 'inline-flex shrink-0 items-center justify-center rounded-lg text-sm font-medium disabled:cursor-not-allowed'
const secondaryButtonClass = `${buttonBase} border border-fw-border px-3 py-1.5 text-fw-text hover:bg-fw-hover disabled:opacity-50`
const dangerButtonClass = `${buttonBase} border border-fw-border px-3 py-1.5 text-fw-text hover:border-fw-danger-border hover:bg-fw-danger-surface hover:text-fw-danger disabled:opacity-50`
const primaryButtonClass = `${buttonBase} bg-fw-accent px-4 py-2 text-fw-accent-text hover:bg-fw-accent disabled:opacity-60`
const formSecondaryButtonClass = `${buttonBase} border border-fw-border px-3 py-2 text-fw-text hover:bg-fw-hover disabled:opacity-50`
const alertClass = 'mt-4 rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-sm text-fw-danger'
const usageKinds = { provider: 'secrets.usage.provider', channel: 'secrets.usage.channel', mcp: 'secrets.usage.mcp', setting: 'secrets.usage.setting' } as const
const sources: Record<string, PlainMessageKey> = {
  'tool-output': 'secrets.source.toolOutput',
  'tool-call': 'secrets.source.toolCall',
  input: 'secrets.source.input',
  history: 'secrets.source.history',
  'model-request': 'secrets.source.modelRequest',
  embedding: 'secrets.source.embedding',
}

function exposureSource(source: string) {
  if (source.endsWith('-reasoning')) return t('secrets.source.reasoning')
  return source in sources ? t(sources[source]) : source
}

async function request(path: string, init?: RequestInit) {
  const response = await fetch(`${API_BASE_PATH}/setup/secrets${path}`, init)
  const data = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(data.error || t('secrets.error.request', { status: response.status }))
  return data
}

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const when = (value?: number | null) => value ? formatEventTime(value) : ''
const usageText = (usages: Usage[]) => usages
  .map(usage => usage.kind in usageKinds ? t(usageKinds[usage.kind], { id: usage.id }) : `${usage.kind} ${usage.id}`)
  .join(t('secrets.usageSeparator'))

function SecretRow({ secret, minimum, locked, refresh }: { secret: Secret; minimum: number; locked: boolean; refresh: () => Promise<void> }) {
  const { t } = useI18n()
  const [mode, setMode] = useState<'value' | 'description' | null>(null)
  const [value, setValue] = useState('')
  const [description, setDescription] = useState(secret.description)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const path = `/${encodeURIComponent(secret.name)}`
  const perform = async (action: () => Promise<string | undefined>) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      const warning = await action()
      setMode(null)
      setValue('')
      setNotice(warning ?? null)
      await refresh()
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('secrets.error.update')) }
    finally { setBusy(false) }
  }
  const replace = () => perform(async () => {
    const result = await request(path, json('PUT', { value }))
    return result.warning
  })
  const describe = () => perform(async () => { await request(path, json('PUT', { description })); return undefined })
  const { confirm, dialog } = useConfirm()
  const remove = async () => {
    if (!await confirm({ title: t('secrets.deleteTitle'), body: <><p className="font-medium text-fw-text-strong">{secret.name}</p><p className="mt-1 text-fw-text-muted">{t('secrets.deleteConfirm')}</p></>, confirmLabel: t('secrets.delete') })) return
    void perform(async () => { await request(path, { method: 'DELETE' }); return undefined })
  }
  const forget = () => perform(async () => { await request(`${path}/forget-retired`, json('POST', {})); return undefined })
  const edit = (next: 'value' | 'description') => {
    setDescription(secret.description)
    setNotice(null)
    setMode(next)
  }
  const cancel = () => { setMode(null); setValue(''); setError(null) }
  return <li className={rowClass} aria-label={t('secrets.rowLabel', { name: secret.name })} data-secret={secret.name}>
    <div className="min-w-0 flex-1 basis-64">
      <div className={nameClass}>{secret.name}</div>
      {secret.owner?.kind === 'agent' && <p className={metaClass}>{t('secrets.ownedBy', { agent: secret.owner.agent })}</p>}
      {secret.description && <p className="mt-0.5 break-words text-sm text-fw-text">{secret.description}</p>}
      <p className={metaClass}>
        {secret.isSet ? t('secrets.updated', { time: when(secret.setAt ?? secret.updatedAt) }) : <span className="text-fw-warning">{t('secrets.noValue')}</span>}
        {' · '}{secret.usages.length > 0 ? t('secrets.usedBy', { usages: usageText(secret.usages) }) : t('secrets.notUsed')}
      </p>
      {secret.isSet && !secret.redactable && <p className="mt-1 text-xs text-fw-warning">{t('secrets.tooShort', { minimum })}</p>}
      {secret.retiredVersions > 0 && <p className={metaClass}>{t('secrets.retired', { time: when(secret.retainedUntil) })}</p>}
    </div>
    {!mode && <div className="flex flex-wrap gap-2">
      <button type="button" data-secret-action="replace" className={secondaryButtonClass} disabled={busy || locked} onClick={() => edit('value')}>{secret.isSet ? t('secrets.replaceValue') : t('secrets.setValue')}</button>
      <button type="button" data-secret-action="describe" className={secondaryButtonClass} disabled={busy} onClick={() => edit('description')}>{t('secrets.editDescription')}</button>
      {secret.retiredVersions > 0 && <button type="button" data-secret-action="forget" className={secondaryButtonClass} disabled={busy} onClick={() => void forget()}>{t('secrets.forgetPrevious')}</button>}
      {secret.isSet && <button type="button" data-secret-action="delete" className={dangerButtonClass} disabled={busy} onClick={() => { void remove() }}>{t('secrets.delete')}…</button>}
    </div>}
    {mode === 'value' && <form className="flex basis-full flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); void replace() }}>
      <input type="password" className={`${inputClass} min-w-48 flex-1`} value={value} onChange={event => setValue(event.target.value)} placeholder={t('secrets.newValue')} aria-label={t('secrets.newValueFor', { name: secret.name })} autoComplete="new-password" autoFocus />
      <button type="submit" className={primaryButtonClass} disabled={busy || !value}>{t('common.save')}</button>
      <button type="button" className={formSecondaryButtonClass} disabled={busy} onClick={cancel}>{t('common.cancel')}</button>
    </form>}
    {mode === 'description' && <form className="flex basis-full flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); void describe() }}>
      <input className={`${inputClass} min-w-48 flex-1`} value={description} onChange={event => setDescription(event.target.value)} aria-label={t('secrets.descriptionFor', { name: secret.name })} autoFocus />
      <button type="submit" className={primaryButtonClass} disabled={busy}>{t('common.save')}</button>
      <button type="button" className={formSecondaryButtonClass} disabled={busy} onClick={cancel}>{t('common.cancel')}</button>
    </form>}
    {error && <p role="alert" className="basis-full break-words text-sm text-fw-danger">{error}</p>}
    {/* A short value's warning is already shown on the row itself. */}
    {notice && secret.redactable && <p role="status" className="basis-full break-words text-sm text-fw-warning">{notice}</p>}
    {dialog}
  </li>
}

/** Setup's Secrets panel. A changed `refreshRequest` (the Setup Refresh action) reloads it. */
export default function SecretsPanel({ refreshRequest = 0, headerActions }: {
  refreshRequest?: number
  /** The section's other header controls (Refresh), drawn before Add secret. */
  headerActions?: ReactNode
}) {
  const { t, rich } = useI18n()
  const [data, setData] = useState<Payload | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [description, setDescription] = useState('')
  const [adding, setAdding] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [addNotice, setAddNotice] = useState<string | null>(null)
  const mounted = useRef(true)
  const valueRef = useRef<HTMLInputElement>(null)
  const reloadLive = useLiveEntry()?.reload
  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const next = await request('')
      if (mounted.current) { setData(next); setError(null); reloadLive?.() }
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : t('secrets.error.load'))
    } finally { if (mounted.current) setLoading(false) }
  }, [reloadLive])
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => { void refresh() }, [refresh, refreshRequest])
  const add = async () => {
    setAdding(true)
    setAddError(null)
    setAddNotice(null)
    try {
      const result = await request(`/${encodeURIComponent(name.trim())}`, json('PUT', { value, ...(description.trim() ? { description: description.trim() } : {}) }))
      setName('')
      setValue('')
      setDescription('')
      setAddOpen(false)
      setAddNotice(result.warning ?? null)
      await refresh()
    } catch (cause) { setAddError(cause instanceof Error ? cause.message : t('secrets.error.save')) }
    finally { setAdding(false) }
  }
  const dismiss = async (label: string) => {
    try { await request('/exposures/clear', json('POST', { label })); await refresh() }
    catch (cause) { setError(cause instanceof Error ? cause.message : t('secrets.error.dismiss')) }
  }
  // Opens Add secret, with the name filled in for a missing secret.
  const openAdd = (missing?: string) => {
    if (missing !== undefined) setName(missing)
    setAddError(null)
    setAddNotice(null)
    setAddOpen(true)
  }
  const closeAdd = () => { setAddOpen(false); setAddError(null); setName(''); setValue(''); setDescription('') }
  const nameFilled = !!name.trim()
  const hasRows = !!data && (data.missing.length > 0 || data.secrets.length > 0)
  const addButton = (className: string) => <button type="button" data-secret-add className={className} aria-label={t('secrets.add.title')} title={t('secrets.add.title')} disabled={!data || data.locked} onClick={() => openAdd()}>
    <Plus className="h-4 w-4" aria-hidden="true" /><span className="management-action-label">{t('secrets.add.title')}</span>
  </button>
  return <div className="flex flex-col gap-6" data-setup-secrets>
    <ManagementSectionActions>{headerActions}{addButton('fw-button fw-button-primary fw-button-compact')}</ManagementSectionActions>
    <section aria-label={t('secrets.sectionLabel')}>
      <p className="text-sm text-fw-text">{rich('secrets.description', { syntax: <code className="font-mono">{SECRET_SYNTAX}</code> })}</p>
      {data?.locked && <p role="alert" className={alertClass}>{t('secrets.locked', { reason: data.lockMessage || t('secrets.unavailable') })}</p>}
      {error && <p role="alert" className={alertClass}>{error}</p>}
      {!data && loading && <p role="status" className="mt-4 text-sm text-fw-text-muted">{t('secrets.loading')}</p>}
      {addNotice && <p role="status" className="mt-4 break-words text-sm text-fw-warning">{addNotice}</p>}
      {data && !hasRows && <div data-secrets-empty><EmptyState icon={<KeyRound />} title={t('secrets.empty')} action={data.locked ? undefined : addButton('fw-button fw-button-primary')} /></div>}
      {data && hasRows && <ul className={listClass}>
        {data.missing.map(item => <li key={item.name} className={rowClass} aria-label={t('secrets.rowLabel', { name: item.name })} data-missing-secret={item.name}>
          <div className="min-w-0 flex-1 basis-64">
            <div className={nameClass}>{item.name}</div>
            <p className={metaClass}><span className="text-fw-warning">{t('secrets.missing')}</span> · {t('secrets.usedBy', { usages: usageText(item.usages) })}</p>
          </div>
          <button type="button" data-missing-secret-set className={secondaryButtonClass} disabled={data.locked} onClick={() => openAdd(item.name)}>{t('secrets.setValue')}</button>
        </li>)}
        {data.secrets.map(secret => <SecretRow key={secret.name} secret={secret} minimum={data.minimumRedactableLength} locked={data.locked} refresh={refresh} />)}
      </ul>}
    </section>

    {addOpen && data && <FormDialog data-secret-add-dialog title={t('secrets.add.title')} submitLabel={t('secrets.add.save')} busy={adding}
      canSubmit={!data.locked && nameFilled && !!value} error={addError} onSubmit={() => { void add() }} onClose={closeAdd}>
      <div>
        <label className={labelClass} htmlFor="setup-secret-name">{t('secrets.add.name')}</label>
        <input id="setup-secret-name" {...(nameFilled ? {} : { 'data-autofocus': true })} className={`${inputClass} mt-1 font-mono`} value={name} onChange={event => setName(event.target.value)} placeholder="openai-key" autoComplete="off" spellCheck={false} />
        <p className={hintClass}>{t('secrets.add.nameHint')}</p>
      </div>
      <div>
        <label className={labelClass} htmlFor="setup-secret-value">{t('secrets.add.value')}</label>
        <input ref={valueRef} id="setup-secret-value" {...(nameFilled ? { 'data-autofocus': true } : {})} type="password" className={`${inputClass} mt-1`} value={value} onChange={event => setValue(event.target.value)} autoComplete="new-password" />
      </div>
      <div>
        <label className={labelClass} htmlFor="setup-secret-description">{t('secrets.add.description')}</label>
        <input id="setup-secret-description" className={`${inputClass} mt-1`} value={description} onChange={event => setDescription(event.target.value)} placeholder={t('secrets.add.optional')} autoComplete="off" />
      </div>
    </FormDialog>}

    {data && data.exposures.length > 0 && <section className={sectionClass} aria-label={t('secrets.exposures.title')}>
      <h2 className={headingClass}>{t('secrets.exposures.title')}</h2>
      <p className="mt-1 text-sm text-fw-text">{t('secrets.exposures.description')}</p>
      <ul className={listClass}>
        {data.exposures.map(item => <li key={item.label} className={`${rowClass} items-center`} data-secret-exposure={item.label}>
          <div className="min-w-0 flex-1 basis-64">
            <div className={nameClass}>{item.label}</div>
            <p className="mt-1 break-words text-fw-small text-fw-text-muted">
              {item.count > 1 && <>{t('secrets.exposures.times', { count: item.count })} · </>}
              {t('secrets.exposures.latest', {
                source: item.lastSessionId ? t('secrets.exposures.inSession', { source: exposureSource(item.lastSource), session: item.lastSessionId }) : exposureSource(item.lastSource),
                time: when(item.lastSeenAt),
              })}
            </p>
          </div>
          <button type="button" className={secondaryButtonClass} onClick={() => void dismiss(item.label)}>{t('secrets.exposures.dismiss')}</button>
        </li>)}
      </ul>
    </section>}

    {data && <p className={`${sectionClass} break-words text-sm text-fw-text-muted`}>{rich('secrets.keyFile', { file: <span className="break-all font-mono">{data.keyFile}</span> })}</p>}
  </div>
}
