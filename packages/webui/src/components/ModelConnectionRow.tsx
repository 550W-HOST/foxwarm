import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Code2, Eye, EyeOff, KeyRound, Loader2 } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { checkProvider } from '../providerFailure'
import ProviderFailureText from './ProviderFailureText'
import {
  buildModelTestRequest,
  createLatestGuard,
  createUniqueSecret,
  extractHostDisplay,
  hasConnectionOverride,
  isConfigHttpUrl,
  isSecretReference,
  otherSecretUsages,
  replaceSecretValue,
  secretNameForModel,
  secretNameFromReference,
  type EffectiveModelLeaf,
  type KnownServiceRow,
  type EffectiveProvider,
  type ModelConnectionFields,
  type ModelConnectionPatch,
  type RawProviderInfo,
} from '../setupModels'
import { ApiKeyChip, modelInlineFieldClass, SourcePill } from './modelUiHelpers'

type TestState = { kind: 'idle' } | { key: string; kind: 'testing' | 'ok' } | { key: string; kind: 'error'; message: string; detail: string }

interface ModelConnectionRowProps {
  leaf: EffectiveModelLeaf
  provider: Extract<EffectiveProvider, { kind: 'concrete' }> | null
  rawProvider?: RawProviderInfo
  services: readonly KnownServiceRow[]
  connection?: ModelConnectionFields
  canMutate: boolean
  /** A connection field uses a YAML anchor, alias or merge key, so only YAML can change it. */
  locked: boolean
  effectiveCurrent: boolean
  rowClass: string
  fromCellClass: string
  actionCellClass: string
  onApply: (patch: ModelConnectionPatch, secretFallbackNotice?: string) => void
  onOpenYaml: () => void
}

export default function ModelConnectionRow({
  leaf,
  provider,
  rawProvider,
  services,
  connection,
  canMutate,
  locked,
  effectiveCurrent,
  rowClass,
  fromCellClass,
  actionCellClass,
  onApply,
  onOpenYaml,
}: ModelConnectionRowProps) {
  const { t } = useI18n()
  const overridden = hasConnectionOverride(connection)
  const rowRef = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  const pendingEditFocusRef = useRef(false)

  // Leaving the inline connection edit with Apply or Cancel returns focus to the row's edit button.
  useLayoutEffect(() => {
    if (!pendingEditFocusRef.current || editing) return
    const active = document.activeElement
    if (active && active !== document.body && active !== rowRef.current?.closest('[role="dialog"]')
      && active.closest<HTMLElement>('[data-sheet-row]')?.dataset.sheetRow !== 'connection') {
      pendingEditFocusRef.current = false
      return
    }
    const button = rowRef.current?.querySelector<HTMLButtonElement>('[data-sheet-edit="connection"]')
    if (button && !button.disabled) {
      pendingEditFocusRef.current = false
      button.focus({ preventScroll: true })
    }
  })
  const [urlDraft, setUrlDraft] = useState('')
  const [keyDraft, setKeyDraft] = useState('')
  const [keyTouched, setKeyTouched] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [saveAsSecret, setSaveAsSecret] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ message: string; detail?: string } | null>(null)
  // A saved key is shown as such until the user asks to replace it.
  const [keepSavedKey, setKeepSavedKey] = useState(false)
  const [test, setTest] = useState<TestState>({ kind: 'idle' })
  // A submit or test that finishes after Cancel, close or a newer one must not touch the draft or the status.
  const [submitGuard] = useState(createLatestGuard)
  const [testGuard] = useState(createLatestGuard)
  useEffect(
    () => () => {
      submitGuard.invalidate()
      testGuard.invalidate()
    },
    [submitGuard, testGuard]
  )

  // Main merges `<<` keys before resolving; Setup can't rebuild that connection, so it doesn't test it.
  const testable = !connection?.merged
  const testBody = useMemo(
    () =>
      provider && testable
        ? buildModelTestRequest({
            providerKey: leaf.providerKey,
            modelId: leaf.modelId,
            upstreamModelId: leaf.upstreamModelId,
            rawProvider: rawProvider ?? {},
            effectiveProvider: provider,
            connection,
          })
        : null,
    [provider, testable, leaf.providerKey, leaf.modelId, leaf.upstreamModelId, rawProvider, connection]
  )
  // A result belongs to the exact request it sent; any change to URL, key, headers or model hides it.
  const testKey = testBody ? JSON.stringify(testBody) : ''
  useEffect(() => {
    testGuard.invalidate()
  }, [testKey, testGuard])
  const shownTest: TestState = test.kind !== 'idle' && test.key === testKey ? test : { kind: 'idle' }

  const providerUrl = provider?.baseUrl ?? rawProvider?.baseUrl ?? ''
  // Includes keys Main fills in from app settings, and references it couldn't resolve.
  const providerHasKey = Boolean(provider?.hasKey || rawProvider?.apiKey?.trim())

  const cancelEdit = () => {
    submitGuard.invalidate()
    setBusy(false)
    pendingEditFocusRef.current = true
    setEditing(false)
  }

  const startEdit = () => {
    submitGuard.invalidate()
    setBusy(false)
    setUrlDraft(connection?.baseUrl ?? '')
    const saved = isSecretReference(connection?.apiKey)
    setKeepSavedKey(saved)
    setKeyDraft(saved ? '' : connection?.apiKey ?? '')
    setKeyTouched(false)
    setShowKey(false)
    setSaveAsSecret(true)
    setError(null)
    setEditing(true)
  }

  const apply = async () => {
    if (!canMutate || busy) return
    const url = urlDraft.trim()
    if (url && !isConfigHttpUrl(url)) {
      setError({ message: t('setup.models.sheet.connectionUrlInvalid') })
      return
    }
    const token = submitGuard.begin()
    let key = keyDraft.trim()
    let notice: string | undefined
    if (keyTouched && saveAsSecret && key && !isSecretReference(key)) {
      setBusy(true)
      // This model's own secret keeps its name; one that anything else uses is left alone.
      const ownName = secretNameForModel(leaf.providerKey, leaf.modelId)
      const saved = secretNameFromReference(connection?.apiKey)
      const own = saved !== null && saved.startsWith(ownName) && (await otherSecretUsages(API_BASE_PATH, saved, leaf.providerKey))?.length === 0
      if (!submitGuard.isCurrent(token)) return
      const stored = own
        ? await replaceSecretValue(API_BASE_PATH, saved, key)
        : await createUniqueSecret(API_BASE_PATH, ownName, key)
      if (!submitGuard.isCurrent(token)) return
      setBusy(false)
      if (stored.ok) {
        key = stored.reference
        setTest({ kind: 'idle' })
      } else if (stored.locked) {
        notice = t('setup.models.add.secretFallbackNotice')
      } else {
        setError({ message: stored.error, detail: stored.detail })
        return
      }
    }
    const patch: ModelConnectionPatch = {}
    if (url !== (connection?.baseUrl ?? '')) patch.baseUrl = url || null
    if (keyTouched && key !== (connection?.apiKey ?? '').trim()) patch.apiKey = key || null
    pendingEditFocusRef.current = true
    setEditing(false)
    if (patch.baseUrl !== undefined || patch.apiKey !== undefined) onApply(patch, notice)
  }

  const runTest = async () => {
    if (!testBody || !effectiveCurrent) return
    const key = testKey
    const token = testGuard.begin()
    setTest({ key, kind: 'testing' })
    const checked = await checkProvider('test', testBody, services)
    const next: TestState = checked.ok ? { key, kind: 'ok' } : { key, kind: 'error', message: checked.failure.message, detail: checked.failure.detail }
    if (testGuard.isCurrent(token)) setTest(next)
  }

  const inherited = <span className="text-fw-text-muted">{t('setup.models.sheet.connectionInherited')}</span>
  const lineLabel = 'w-16 shrink-0 text-fw-text-muted'

  const value = editing ? (
    <div className="space-y-2.5">
      <label className="block text-xs text-fw-text-muted">
        <span>{t('setup.models.providerDialog.baseUrl')}</span>
        <input
          type="url"
          data-sheet-connection-url
          value={urlDraft}
          onChange={(e) => {
            setUrlDraft(e.target.value)
            setError(null)
          }}
          onKeyDown={(e) => e.key === 'Enter' && void apply()}
          autoFocus
          placeholder={providerUrl || 'https://api.example.com/v1'}
          className={`${modelInlineFieldClass} mt-0.5 w-full font-mono`}
        />
      </label>
      <div className="text-xs text-fw-text-muted">
        <label htmlFor="model-sheet-connection-key">{t('setup.models.providerDialog.apiKey')}</label>
        {keepSavedKey ? (
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-fw-control text-fw-text">
            <span data-sheet-connection-key-saved className="inline-flex items-center gap-1.5"><KeyRound className="h-3.5 w-3.5 text-fw-text-muted" />{t('setup.models.key.saved')}</span>
            <button id="model-sheet-connection-key" type="button" data-sheet-connection-key-replace onClick={() => { setKeepSavedKey(false); setKeyTouched(true) }} className="fw-button fw-button-compact">
              {t('setup.models.key.replace')}
            </button>
          </div>
        ) : <div className="mt-0.5 flex gap-1.5">
          <input
            id="model-sheet-connection-key"
            data-sheet-connection-key
            type={showKey || isSecretReference(keyDraft) ? 'text' : 'password'}
            value={keyDraft}
            onChange={(e) => {
              setKeyDraft(e.target.value)
              setKeyTouched(true)
              setError(null)
            }}
            onKeyDown={(e) => e.key === 'Enter' && void apply()}
            placeholder={providerHasKey ? t('setup.models.sheet.connectionKeyInherited') : t('setup.models.add.apiKeyPlaceholder')}
            className={`${modelInlineFieldClass} min-w-0 flex-1 font-mono`}
          />
          <button
            type="button"
            onClick={() => setShowKey((v) => !v)}
            className="inline-flex h-[30px] items-center gap-1 rounded-md border border-fw-border px-2 text-xs font-medium text-fw-text hover:bg-fw-hover"
          >
            {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            {showKey ? t('setup.models.add.hide') : t('setup.models.add.show')}
          </button>
        </div>}
        {keyTouched && keyDraft.trim() && !isSecretReference(keyDraft) && (
          <label className="mt-1.5 inline-flex items-center gap-2 text-xs text-fw-text">
            <input type="checkbox" checked={saveAsSecret} onChange={(e) => setSaveAsSecret(e.target.checked)} />
            <KeyRound className="h-3.5 w-3.5 text-fw-text-muted" />
            <span>{t('setup.models.add.saveAsSecret')}</span>
          </label>
        )}
      </div>
      {urlDraft.trim() && !keepSavedKey && !keyDraft.trim() && providerHasKey && (
        <p data-sheet-connection-forwards className="text-xs text-fw-warning">
          {t('setup.models.sheet.connectionKeyForwarded', { provider: leaf.providerKey })}
        </p>
      )}
      {error && (
        <div role="alert" className="text-xs text-fw-danger">
          <ProviderFailureText {...error} />
        </div>
      )}
    </div>
  ) : !testable ? (
    <div data-sheet-connection-merged className="break-all text-fw-text-strong">
      {extractHostDisplay(leaf.baseUrl || providerUrl) || '—'}
    </div>
  ) : overridden ? (
    <div className="space-y-1.5 text-xs">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className={lineLabel}>{t('setup.models.providerDialog.baseUrl')}</span>
        {connection?.baseUrl ? (
          <span data-sheet-connection-url-value className="min-w-0 break-all font-mono text-fw-text-strong">
            {(effectiveCurrent && leaf.baseUrl) || extractHostDisplay(connection.baseUrl)}
          </span>
        ) : (
          inherited
        )}
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <span className={lineLabel}>{t('setup.models.providerDialog.apiKey')}</span>
        {connection?.apiKey !== undefined ? (
          <ApiKeyChip apiKey={connection.apiKey} missingSecrets={leaf.missingSecrets} />
        ) : (
          inherited
        )}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          data-sheet-connection-test
          disabled={shownTest.kind === 'testing' || !effectiveCurrent || !testBody}
          onClick={() => void runTest()}
          className="rounded-md border border-fw-border px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50"
        >
          {t('setup.models.sheet.test')}
        </button>
        <span data-sheet-connection-status={shownTest.kind} role="status" className="inline-flex min-w-0 items-center gap-1.5">
          {shownTest.kind === 'testing' && (
            <>
              <Loader2 className="h-3 w-3 animate-spin text-fw-text-muted" />
              <span className="text-fw-text-muted">{t('setup.models.testingConnection')}</span>
            </>
          )}
          {shownTest.kind === 'ok' && (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full bg-fw-success" />
              <span className="text-fw-success">{t('setup.models.statusConnected')}</span>
            </>
          )}
          {shownTest.kind === 'error' && (
            <>
              <span className="h-2 w-2 shrink-0 rounded-full bg-fw-danger" />
              <span className="min-w-0 text-fw-danger"><ProviderFailureText message={shownTest.message} detail={shownTest.detail} /></span>
            </>
          )}
        </span>
      </div>
    </div>
  ) : (
    <div className="break-all text-fw-text-strong">{extractHostDisplay(leaf.baseUrl || providerUrl) || '—'}</div>
  )

  const action = locked ? (
    <button
      type="button"
      data-sheet-field-yaml="connection"
      onClick={onOpenYaml}
      className="inline-flex items-center gap-1 rounded-md border border-fw-warning-border bg-fw-warning-surface px-2 py-1 text-xs font-medium text-fw-warning hover:opacity-90"
    >
      <Code2 className="h-3 w-3" />
      {t('setup.models.openYaml')}
    </button>
  ) : editing ? (
    <div className="flex items-center justify-end gap-1.5">
      <button
        type="button"
        data-sheet-connection-apply
        disabled={!canMutate || busy}
        onClick={() => void apply()}
        className="rounded-md bg-fw-accent px-2.5 py-1 text-xs font-medium text-fw-accent-text disabled:opacity-50"
      >
        {t('setup.models.sheet.apply')}
      </button>
      <button
        type="button"
        onClick={cancelEdit}
        className="rounded-md border border-fw-border px-2 py-1 text-xs text-fw-text hover:bg-fw-hover"
      >
        {t('setup.models.sheet.cancel')}
      </button>
    </div>
  ) : (
    <div className="flex items-center justify-end gap-1.5">
      <button
        type="button"
        data-sheet-edit="connection"
        aria-label={t('setup.models.sheet.actionSetting', {
          action: overridden ? t('setup.models.sheet.change') : t('setup.models.sheet.setForModel'),
          setting: t('setup.models.sheet.connection'),
        })}
        disabled={!canMutate}
        onClick={startEdit}
        className="rounded-md border border-fw-border px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:opacity-50"
      >
        {overridden ? t('setup.models.sheet.change') : t('setup.models.sheet.setForModel')}
      </button>
      {overridden && (
        <button
          type="button"
          data-sheet-reset="connection"
          disabled={!canMutate}
          onClick={() => onApply({ baseUrl: null, apiKey: null })}
          className="rounded-md border border-fw-border px-2 py-1 text-xs text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong disabled:opacity-50"
        >
          {t('setup.models.sheet.reset')}
        </button>
      )}
    </div>
  )

  return (
    <div ref={rowRef} className={rowClass} data-sheet-row="connection">
      <div className="font-medium text-fw-text-strong">{t('setup.models.sheet.connection')}</div>
      <div className={editing || (overridden && testable) ? 'min-w-0 max-md:col-span-full' : 'min-w-0'}>{value}</div>
      <div className={fromCellClass}>{testable && <SourcePill source={overridden ? 'model' : 'provider'} />}</div>
      <div className={actionCellClass}>{action}</div>
    </div>
  )
}
