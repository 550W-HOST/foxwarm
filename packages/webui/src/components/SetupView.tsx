import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { CheckCircle2, FileCode2, RefreshCw, XCircle } from 'lucide-react'
import { confirmDiscardModels, protectModelsDraft } from '../management/modelsDraft'
import { AppearanceSearch, ManagementSectionActions, type ManagementTarget } from '../management/ManagementRuntime'
import { ManagementOffers, managementAvailability, type ManagementAvailability } from '../management/offered'
import type { ManagementSection, SetupSectionId } from '../management/sections'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  addModelsToProviderInYaml,
  addProviderToYaml,
  applyRedundantCleanupInYaml,
  defaultModelsYaml,
  effectiveValuesIdentical,
  inspectModelsYaml,
  removeModelFieldInYaml,
  removeModelFromProviderInYaml,
  removeProviderFieldInYaml,
  removeProviderFromYaml,
  setAliasInYaml,
  setDefaultModelInYaml,
  setModelFieldInYaml,
  updateProviderSettingsInYaml,
  type AddProviderInput,
  type EffectivePreview,
  type PricingNote,
  type ProviderSettingsPatch,
  type RedundantSetting,
  type ServicesCatalog,
} from '../setupModels'
import ModelsOverview from './ModelsOverview'
import ModelSheet from './ModelSheet'
import ProviderSettingsDialog from './ProviderSettingsDialog'
import AddProviderDialog from './AddProviderDialog'
import { FoxwarmMark } from './FoxwarmMark'
import { refreshModelOptions } from '../modelOptionsLoader'
import { APP_CONFIG_YAML_MODEL_URI, HOSTED_APP_CONFIG_YAML_MODEL_URI, MODELS_YAML_MODEL_URI } from '../yamlDocumentUris'
import SimpleCodeEditor from './SimpleCodeEditor'
import ThemeManager from './ThemeManager'
import LanguageSettings from './LanguageSettings'
import FoxLoaderPreview from './FoxLoaderPreview'
import NotificationSettings from './NotificationSettings'
import SecretsPanel from './SecretsPanel'
import ToolAuthorizationPanel from './ToolAuthorizationPanel'
import McpServersPanel from './McpServersPanel'
import WebUiBrandingSettings from './WebUiBrandingSettings'
import type { WebUiBranding } from '../webUiBranding'
import PlatformModelsSection from './PlatformModelsSection'
import SetupLoadState from './SetupLoadState'
import MembersPanel from './MembersPanel'
import AgentTransfersPanel from './AgentTransfersPanel'
import { parseTransferCapability } from '../agentTransfers'
import { preloadYamlEditor } from '../codeEditor/loader'

type SetupStatus = {
  oobe: boolean
  models: {
    exists: boolean
    path: string
    templatePath: string
    providerCount: number
    defaultModel: string | null
    rawYaml?: string
    providers?: unknown[]
    hasPlaceholderSecrets: boolean
    placeholderProviders: string[]
    /** Hosted: names in the tenant's file that platform models reserve. */
    platformNameCollisions?: string[]
  }
  config: {
    appConfigPath: string
    rawYaml?: string
    channelsYaml: string
    channelCount: number
  }
  channels: Array<{
    channelId: string
    type: string
    running: boolean
    configured: boolean
    enabled: boolean
    managed: boolean
    lastError?: string
  }>
  capabilities?: {
    claudeCode?: { available: boolean } | null
    managedChannels?: boolean
    externalChannelMessage?: string
    /** Administrator Agent transfers; absent where the installation doesn't offer them. */
    agentTransfers?: unknown
  }
}

export interface SetupViewProps {
  onMcpFailures?: (failed: number) => void
  onAvailability?: (availability: ManagementAvailability) => void
  /** The settings sections to render, each placed where the Management runtime shows it. */
  targets?: ManagementTarget<SetupSectionId>[]
  /** Shows another Management section, such as the config file from Channels. */
  navigate?: (section: ManagementSection) => void
  /** First run: only the Models step, on its own surface. */
  forced?: boolean
  onSetupChanged?: () => void
  /**
   * Receives each successful Models save receipt; a first-run save carries `firstSessionId`, and
   * `modeChoicePending` when the mode choice will create the first topic instead.
   */
  onModelsSaved?: (receipt: { firstSessionId?: unknown; modeChoicePending?: unknown; secretFallbackNotice?: string }) => void
  /** First run only: show the Foxwarm mark above the title (a window frame's title row shows it instead). */
  showBrand?: boolean
  focusModelsRequest?: number
  onFocusModelsRequestHandled?: (request: number) => void
  webUiSettings?: WebUiBranding
  onBrandingSaved?: (value: WebUiBranding) => void
}

const DEFAULT_MODELS_YAML = defaultModelsYaml()

const DEFAULT_CONFIG_YAML = `# Foxwarm settings.
# bot:
#   name: foxwarm
#   httpPort: 3001
#   httpHost: 0.0.0.0
#
# channels:
#   telegram:
#     type: telegram
#     enabled: true
#     botToken: "123456:telegram-token"
#     mainAttachUser: "your-telegram-user-id"
#     allowedUsers:
#       - "your-telegram-user-id"
#
#   weixin:
#     type: weixin
#     enabled: true
#     baseUrl: "https://ilinkai.weixin.qq.com"
#     token: "token-from-webui-login"
#     allowAllUsers: false
`

function configEditorText(config: SetupStatus['config'] | undefined) {
  const yaml = config?.rawYaml ?? config?.channelsYaml
  return yaml?.trim() ? yaml : DEFAULT_CONFIG_YAML
}

function StatusPill({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ${ok ? 'bg-fw-success-surface text-fw-success dark:bg-fw-success-surface-strong/40 dark:text-fw-success' : 'bg-fw-warning-surface text-fw-warning dark:bg-fw-warning-surface-strong/40 dark:text-fw-warning'}`}>
      {ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
      {label}
    </span>
  )
}

type SaveResult = { kind: 'success' | 'error'; message: string }
type ModelsView = 'overview' | 'yaml'

function SaveFeedback({ section, result }: { section: 'models' | 'config'; result: SaveResult | null }) {
  if (!result) return null
  const isError = result.kind === 'error'
  return (
    <div
      role={isError ? 'alert' : 'status'}
      aria-live={isError ? 'assertive' : 'polite'}
      data-save-feedback={section}
      className={`min-w-0 basis-full break-words text-sm sm:basis-auto ${isError ? 'text-fw-danger dark:text-fw-danger' : 'text-fw-success dark:text-fw-success'}`}
    >
      {result.message}
    </div>
  )
}

function normalizeWeixinQrPayload(value: string): { imageSrc: string | null; raw: string } {
  const trimmed = value.trim()
  if (!trimmed) return { imageSrc: null, raw: '' }
  if (/^data:image\//i.test(trimmed)) return { imageSrc: trimmed, raw: trimmed }
  if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.replace(/\s/g, '').length > 80) {
    return { imageSrc: `data:image/png;base64,${trimmed.replace(/\s/g, '')}`, raw: trimmed }
  }
  return { imageSrc: null, raw: trimmed }
}

/**
 * The settings sections of the Management center (Models, Channels, MCP, Tool authorization,
 * Secrets, Members, Agent transfers, Config file, Appearance, Notifications), and the first-run
 * Models step. One instance owns `/setup/status`, the Models and config YAML drafts and their
 * saves, and renders each requested section; a section mounts its panel when first requested.
 */
export default function SetupView({ targets = [], navigate, onAvailability, onMcpFailures, forced = false, onSetupChanged, onModelsSaved, showBrand = true, focusModelsRequest = 0, onFocusModelsRequestHandled, webUiSettings, onBrandingSaved }: SetupViewProps) {
  const { t } = useI18n()
  const isActive = (section: SetupSectionId) => forced ? section === 'models' : targets.some(target => target.section === section && target.active)
  const modelsActive = isActive('models')
  const modelsOwner = forced ? 'first-run' : targets.find(target => target.section === 'models')?.owner
  const appearanceActive = isActive('appearance')
  const [appearanceFocus, setAppearanceFocus] = useContext(AppearanceSearch)
  useEffect(() => {
    if (!appearanceActive || !appearanceFocus) return
    const selector = {
      instanceName: '#webui-instance-name', tabIcon: '#webui-tab-icon',
      theme: '[data-theme-color-mode][aria-pressed="true"]', language: '[data-language-option][aria-pressed="true"]',
    }[appearanceFocus]
    const field = document.querySelector<HTMLElement>(`#setup-panel-appearance ${selector}`)
    if (!field) return
    field.scrollIntoView({ block: 'center' })
    field.focus({ preventScroll: true })
    setAppearanceFocus(null)
  }, [appearanceActive, appearanceFocus, setAppearanceFocus, webUiSettings])
  const configActive = isActive('config')
  const authorizationActive = isActive('authorization')
  const [modelsEditorFocusRequest, setModelsEditorFocusRequest] = useState(0)
  const [modelsView, setModelsView] = useState<ModelsView>('overview')
  const modelsViewRef = useRef<ModelsView>('overview')
  modelsViewRef.current = modelsView
  const [servicesCatalog, setServicesCatalog] = useState<ServicesCatalog | null>(null)
  const [servicesCatalogLoaded, setServicesCatalogLoaded] = useState(false)
  const [effectiveState, setEffectiveState] = useState<{ yaml: string; data: EffectivePreview } | null>(null)
  const [effectiveLoading, setEffectiveLoading] = useState(false)
  const [effectiveError, setEffectiveError] = useState<string | null>(null)
  const [cleanupBusy, setCleanupBusy] = useState(false)
  const [cleanupError, setCleanupError] = useState<string | null>(null)
  const [savedModelsYaml, setSavedModelsYaml] = useState<string | null>(null)
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null)
  const [addProviderOpen, setAddProviderOpen] = useState(false)
  const [addModelsProviderKey, setAddModelsProviderKey] = useState<string | null>(null)
  const [providerSettingsKey, setProviderSettingsKey] = useState<string | null>(null)
  const [secretNotice, setSecretNotice] = useState<string | null>(null)
  const effectiveGenerationRef = useRef(0)
  const firstRunYamlEditedRef = useRef(false)
  const [status, setStatus] = useState<SetupStatus | null>(null)
  const { platform, platformFailed, refreshPlatform, members } = useContext(ManagementOffers)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Refresh belongs to the section that owns the button. Other open files can have edits.
  const [panelRefresh, setPanelRefresh] = useState<Partial<Record<SetupSectionId, number>>>({})
  const refreshSection = (section: SetupSectionId) => {
    if (section === 'models' && !confirmDiscardModels()) return
    if (section === 'models' || section === 'config' || section === 'channels') {
      void loadStatus({ hydrateModels: !status || section === 'models', hydrateConfig: !status || section === 'config' })
    } else {
      setPanelRefresh(current => ({ ...current, [section]: (current[section] || 0) + 1 }))
    }
  }
  const refreshAction = (section: SetupSectionId) => (
    <button type="button" data-setup-refresh disabled={section === 'models' && savingModels} onClick={() => refreshSection(section)} title={t('management.refresh')} aria-label={t('management.refresh')}
      className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-fw-border text-fw-text-muted hover:bg-fw-hover hover:text-fw-text">
      <RefreshCw className="h-4 w-4" />
    </button>
  )

  // The defaults are the starting text only when the server reports the file absent or empty:
  // Models and Config render nothing editable until the first status load succeeds.
  const [rawModelsYaml, setRawModelsYaml] = useState(DEFAULT_MODELS_YAML)
  const [configYaml, setConfigYaml] = useState(DEFAULT_CONFIG_YAML)
  const [savingModels, setSavingModels] = useState(false)
  const [savingConfig, setSavingConfig] = useState(false)
  const [modelsSaveResult, setModelsSaveResult] = useState<SaveResult | null>(null)
  const [configSaveResult, setConfigSaveResult] = useState<SaveResult | null>(null)
  const [weixinBusy, setWeixinBusy] = useState(false)
  const [weixinSessionKey, setWeixinSessionKey] = useState('')
  const [weixinQrSrc, setWeixinQrSrc] = useState('')
  const [weixinMessage, setWeixinMessage] = useState<string | null>(null)
  const modelsSectionRef = useRef<HTMLElement | null>(null)
  const transferCapability = forced ? null : parseTransferCapability(status?.capabilities)
  const rawModelsYamlRef = useRef(rawModelsYaml)
  const configYamlRef = useRef(configYaml)
  const modelsRevisionRef = useRef(0)
  const configRevisionRef = useRef(0)
  const modelsSaveGenerationRef = useRef(0)
  const configSaveGenerationRef = useRef(0)
  const savingModelsRef = useRef(false)
  const savingConfigRef = useRef(false)
  const loadGenerationRef = useRef(0)

  rawModelsYamlRef.current = rawModelsYaml
  configYamlRef.current = configYaml
  const modelsOutline = useMemo(() => inspectModelsYaml(rawModelsYaml), [rawModelsYaml])
  const hasUnsavedModels = savedModelsYaml !== null && rawModelsYaml !== savedModelsYaml

  const platformCollisions = status?.models.platformNameCollisions ?? []

  const updateModelsYaml = (nextValue: string) => {
    if (rawModelsYamlRef.current === nextValue) return
    rawModelsYamlRef.current = nextValue
    modelsRevisionRef.current += 1
    setRawModelsYaml(nextValue)
    setModelsSaveResult(null)
  }

  useLayoutEffect(() => {
    if (modelsOwner && hasUnsavedModels) return protectModelsDraft(modelsOwner)
  }, [modelsOwner, hasUnsavedModels])

  useEffect(() => {
    // A neighboring settings section can keep this shared owner mounted after Models closes.
    // Return just this document to its saved text; switching or moving it keeps an owner.
    if (!modelsOwner && savedModelsYaml !== null && hasUnsavedModels) {
      updateModelsYaml(savedModelsYaml)
    }
  }, [modelsOwner, savedModelsYaml, hasUnsavedModels])

  const updateConfigYaml = (nextValue: string) => {
    if (configYamlRef.current === nextValue) return
    configYamlRef.current = nextValue
    configRevisionRef.current += 1
    setConfigYaml(nextValue)
    setConfigSaveResult(null)
  }

  const loadStatus = async ({
    clearSaveResults = true,
    hydrateModels = true,
    hydrateConfig = true,
    expectedModelsRevision = modelsRevisionRef.current,
    expectedConfigRevision = configRevisionRef.current,
  }: {
    clearSaveResults?: boolean
    hydrateModels?: boolean
    hydrateConfig?: boolean
    expectedModelsRevision?: number
    expectedConfigRevision?: number
  } = {}) => {
    const loadGeneration = ++loadGenerationRef.current
    if (clearSaveResults && hydrateModels) {
      modelsSaveGenerationRef.current += 1
      setSavingModels(false)
      setModelsSaveResult(null)
    }
    if (clearSaveResults && hydrateConfig) {
      configSaveGenerationRef.current += 1
      setSavingConfig(false)
      setConfigSaveResult(null)
    }
    setLoading(true)
    setError(null)
    if (status && !forced) refreshPlatform?.()
    try {
      const [res, servicesRes] = await Promise.all([
        fetch(`${API_BASE_PATH}/setup/status`),
        fetch(`${API_BASE_PATH}/setup/models/services`).catch(() => null),
      ])
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `Failed to load setup status (${res.status})`)
      if (loadGeneration !== loadGenerationRef.current) return
      onAvailability?.(managementAvailability(data))
      if (servicesRes && servicesRes.ok) {
        const svcData = await servicesRes.json().catch(() => null)
        if (svcData && Array.isArray(svcData.services)) {
          setServicesCatalog(svcData as ServicesCatalog)
          setServicesCatalogLoaded(true)
        }
      } else {
        setServicesCatalogLoaded(false)
      }
      setStatus(data)
      if (hydrateModels && modelsRevisionRef.current === expectedModelsRevision) {
        const raw = data.models?.rawYaml
        // Platform-only tenants start an empty catalog. An empty installed file starts
        // on the same template as before. Both need a baseline for the first edit.
        const initial = !data.models?.exists && !data.oobe && !forced ? 'providers: {}\n' : DEFAULT_MODELS_YAML
        const yaml = typeof raw === 'string' && raw.trim() ? raw : initial
        updateModelsYaml(yaml)
        setSavedModelsYaml(yaml)
        if (!inspectModelsYaml(yaml).ok) setModelsView('yaml')
      }
      if (hydrateConfig && configRevisionRef.current === expectedConfigRevision) {
        updateConfigYaml(configEditorText(data.config))
      }
    } catch (err) {
      if (loadGeneration === loadGenerationRef.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (loadGeneration === loadGenerationRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    void loadStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (modelsActive || configActive || authorizationActive) preloadYamlEditor()
  }, [modelsActive, configActive, authorizationActive])

  useEffect(() => {
    // Wait for the saved configuration before focusing the Models section.
    if (focusModelsRequest <= 0 || !modelsActive || !status) return
    // The owner clears this one-shot request after it is consumed, so a later remount or ordinary Setup activation cannot replay it.
    onFocusModelsRequestHandled?.(focusModelsRequest)
    if (modelsViewRef.current === 'yaml') setModelsEditorFocusRequest((current) => current + 1)
    requestAnimationFrame(() => modelsSectionRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
  }, [modelsActive, focusModelsRequest, onFocusModelsRequestHandled, status])

  // Debounced effective-value preview for Overview, bound to the exact YAML text it was computed from.
  useEffect(() => {
    if (!status || !modelsActive || forced || modelsView !== 'overview') {
      effectiveGenerationRef.current += 1
      setEffectiveLoading(false)
      return
    }
    setCleanupError(null)
    if (!modelsOutline.ok) {
      effectiveGenerationRef.current += 1
      setEffectiveLoading(false)
      setEffectiveError(null)
      return
    }
    const submittedYaml = rawModelsYaml
    const gen = ++effectiveGenerationRef.current
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      setEffectiveLoading(true)
      try {
        const res = await fetch(`${API_BASE_PATH}/setup/models/effective`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ yaml: submittedYaml }),
          signal: controller.signal,
        })
        const data = await res.json().catch(() => ({}))
        if (gen !== effectiveGenerationRef.current) return
        if (!res.ok) {
          setEffectiveError(typeof data.error === 'string' ? data.error : `Preview failed (${res.status})`)
        } else {
          setEffectiveState({ yaml: submittedYaml, data: data as EffectivePreview })
          setEffectiveError(null)
        }
      } catch (err) {
        if (controller.signal.aborted || gen !== effectiveGenerationRef.current) return
        setEffectiveError(err instanceof Error ? err.message : String(err))
      } finally {
        if (gen === effectiveGenerationRef.current) setEffectiveLoading(false)
      }
    }, 180)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [modelsActive, forced, modelsOutline.ok, modelsView, rawModelsYaml, status])

  const saveModels = async (overrideYaml?: string, extraReceipt?: { secretFallbackNotice?: string }) => {
    if (savingModelsRef.current) return
    savingModelsRef.current = true
    const saveGeneration = ++modelsSaveGenerationRef.current
    if (overrideYaml !== undefined) {
      updateModelsYaml(overrideYaml)
    }
    const submittedRevision = modelsRevisionRef.current
    const submittedYaml = overrideYaml ?? rawModelsYamlRef.current
    setSavingModels(true)
    setModelsSaveResult(null)
    setError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/setup/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The locale selects the language of the first-run welcome message.
        body: JSON.stringify({ yaml: submittedYaml, locale: navigator.language }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `Failed to save models (${res.status})`)
      refreshModelOptions()
      onModelsSaved?.(extraReceipt?.secretFallbackNotice ? { ...data, secretFallbackNotice: extraReceipt.secretFallbackNotice } : data)
      if (saveGeneration !== modelsSaveGenerationRef.current) return
      const submissionIsCurrent = modelsRevisionRef.current === submittedRevision && rawModelsYamlRef.current === submittedYaml
      // The submitted text is now on disk even if typing continued while the save ran.
      setSavedModelsYaml(submittedYaml)
      if (submissionIsCurrent) {
        const placeholders = Array.isArray(data.models?.placeholderProviders) ? data.models.placeholderProviders.filter((item: unknown): item is string => typeof item === 'string') : []
        setModelsSaveResult({
          kind: 'success',
          message: placeholders.length > 0
            ? t('setup.models.savedPlaceholders', { providers: placeholders.join(', ') })
            : t('setup.models.saved'),
        })
      }
      await loadStatus({ clearSaveResults: false, hydrateConfig: false, expectedModelsRevision: submittedRevision })
      onSetupChanged?.()
    } catch (err) {
      if (saveGeneration === modelsSaveGenerationRef.current
        && modelsRevisionRef.current === submittedRevision
        && rawModelsYamlRef.current === submittedYaml) {
        setModelsSaveResult({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
      }
    } finally {
      savingModelsRef.current = false
      if (saveGeneration === modelsSaveGenerationRef.current) setSavingModels(false)
    }
  }

  const saveConfig = async () => {
    if (savingConfigRef.current) return
    savingConfigRef.current = true
    const saveGeneration = ++configSaveGenerationRef.current
    const submittedRevision = configRevisionRef.current
    const submittedYaml = configYamlRef.current
    setSavingConfig(true)
    setConfigSaveResult(null)
    setError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/setup/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yaml: submittedYaml }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `Failed to save config (${res.status})`)
      if (saveGeneration !== configSaveGenerationRef.current) return
      const submissionIsCurrent = configRevisionRef.current === submittedRevision && configYamlRef.current === submittedYaml
      if (submissionIsCurrent) {
        const startedChannels = (data.reload?.started || []).join(', ')
        const message = data.notApplied?.length ? t('management.config.partial')
          : data.restartRequired?.length ? t('management.config.restart')
          : startedChannels ? t('management.config.refreshed', { channels: startedChannels })
          : data.reload?.available === false ? t('management.config.later')
          : t('management.config.saved')
        setConfigSaveResult({ kind: 'success', message })
        if (typeof data.rawYaml === 'string') updateConfigYaml(data.rawYaml)
      }
      await loadStatus({ clearSaveResults: false, hydrateModels: false, expectedConfigRevision: submittedRevision })
      onSetupChanged?.()
    } catch (err) {
      if (saveGeneration === configSaveGenerationRef.current
        && configRevisionRef.current === submittedRevision
        && configYamlRef.current === submittedYaml) {
        setConfigSaveResult({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
      }
    } finally {
      savingConfigRef.current = false
      if (saveGeneration === configSaveGenerationRef.current) setSavingConfig(false)
    }
  }

  const handleEditorSaveShortcut = (event: React.KeyboardEvent<HTMLDivElement>, section: 'models' | 'config') => {
    if (!isActive(section)
      || event.key.toLowerCase() !== 's'
      || (!event.ctrlKey && !event.metaKey)
      || event.altKey
      || event.shiftKey) return
    event.preventDefault()
    if (event.repeat || event.nativeEvent.isComposing) return
    if (section === 'models') void saveModels()
    else void saveConfig()
  }

  const startWeixinLogin = async () => {
    setWeixinBusy(true)
    setWeixinMessage(null)
    setError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/setup/weixin/login/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `Failed to start Weixin login (${res.status})`)
      setWeixinSessionKey(data.sessionKey || '')
      const rawQr = data.qrcodeUrl || ''
      const normalized = normalizeWeixinQrPayload(rawQr)
      if (normalized.imageSrc) {
        setWeixinQrSrc(normalized.imageSrc)
      } else if (normalized.raw) {
        const qrcode = await import('qrcode')
        setWeixinQrSrc(await qrcode.toDataURL(normalized.raw, { margin: 1, width: 256 }))
      } else {
        setWeixinQrSrc('')
      }
      setWeixinMessage(t('management.channels.weixin.scan'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setWeixinBusy(false)
    }
  }

  const waitWeixinLogin = async () => {
    if (!weixinSessionKey) return
    setWeixinBusy(true)
    setError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/setup/weixin/login/wait`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionKey: weixinSessionKey }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `Failed to check Weixin login (${res.status})`)
      const channelSavedMessage = data.notApplied?.length
        ? t('management.channels.weixin.savedPartly')
        : t('management.channels.weixin.saved')
      setWeixinMessage(data.connected
        ? `${t('management.channels.weixin.connected', { user: data.userId || t('management.channels.weixin.user') })} ${channelSavedMessage}`
        : t('management.channels.weixin.pending'))
      if (data.connected) {
        // An untouched template for an empty file can take the saved channel too.
        await loadStatus({ hydrateModels: false, hydrateConfig: configYamlRef.current === configEditorText(status?.config) })
        onSetupChanged?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setWeixinBusy(false)
    }
  }

  const effectivePreview = effectiveState?.data ?? null
  const effectiveMatchesYaml = effectiveState?.yaml === rawModelsYaml && !effectiveError
  const isEffectiveCurrent = effectiveMatchesYaml && !effectiveLoading

  const catalogServices = servicesCatalog?.services ?? []
  const catalogKnownModels = servicesCatalog?.models ?? []
  const platformKeys = useMemo(() => platform?.models.map(model => model.key) ?? [], [platform])
  const reservedProviders = platformKeys.map(key => key.split('/')[0])
  const allEntryKeys = [...(modelsOutline.ok ? modelsOutline.allEntryKeys : []), ...reservedProviders]
  const existingServiceIds = useMemo(() => {
    if (!modelsOutline.ok) return []
    const ids = new Set<string>()
    for (const pKey of modelsOutline.providerOrder) {
      const raw = modelsOutline.providers[pKey]
      if (raw?.service) ids.add(raw.service)
      const eff = effectivePreview?.providers[pKey]
      if (eff?.kind === 'concrete' && eff.service) ids.add(eff.service)
    }
    return [...ids]
  }, [effectivePreview, modelsOutline])

  const selectedLeaf = useMemo(
    () => (selectedModelKey ? effectivePreview?.models.find((m) => m.key === selectedModelKey) ?? null : null),
    [effectivePreview, selectedModelKey]
  )

  const handleApplyCleanup = async (items: readonly RedundantSetting[]): Promise<boolean> => {
    if (!isEffectiveCurrent || !effectiveState || rawModelsYamlRef.current !== effectiveState.yaml) {
      return false
    }
    const baselineYaml = effectiveState.yaml
    const baselinePreview = effectiveState.data
    const candidateYaml = applyRedundantCleanupInYaml(baselineYaml, items)
    if (candidateYaml === baselineYaml) {
      setCleanupError(t('setup.models.cleanupUnsafeRefused'))
      return false
    }
    setCleanupBusy(true)
    setCleanupError(null)
    try {
      const res = await fetch(`${API_BASE_PATH}/setup/models/effective`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ yaml: candidateYaml, includeRedundant: false }),
      })
      const verified = (await res.json().catch(() => null)) as EffectivePreview | null
      if (
        !res.ok ||
        !verified ||
        rawModelsYamlRef.current !== baselineYaml ||
        !effectiveValuesIdentical(baselinePreview, verified)
      ) {
        setCleanupError(t('setup.models.cleanupUnsafeRefused'))
        return false
      }
      updateModelsYaml(candidateYaml)
      return true
    } catch {
      setCleanupError(t('setup.models.cleanupUnsafeRefused'))
      return false
    } finally {
      setCleanupBusy(false)
    }
  }

  const handleRemovePricingNote = (note: PricingNote) => {
    if (!isEffectiveCurrent) return
    if (note.scope === 'provider') {
      updateModelsYaml(removeProviderFieldInYaml(rawModelsYamlRef.current, note.providerKey, note.field))
    } else if (note.modelId) {
      updateModelsYaml(removeModelFieldInYaml(rawModelsYamlRef.current, note.providerKey, note.modelId, note.field))
    }
  }

  const handleAddProviderComplete = async (input: AddProviderInput, fallbackNotice?: string) => {
    setSecretNotice(fallbackNotice ?? null)
    if (forced) {
      const baseYaml = firstRunYamlEditedRef.current ? rawModelsYamlRef.current : ''
      const nextYaml = addProviderToYaml(baseYaml, input)
      await saveModels(nextYaml, fallbackNotice ? { secretFallbackNotice: fallbackNotice } : undefined)
      return
    }
    updateModelsYaml(addProviderToYaml(rawModelsYamlRef.current, input))
    setAddProviderOpen(false)
  }

  const modelsSave = (
    <div className={forced ? 'mt-4 flex shrink-0 flex-wrap items-center gap-3' : `flex w-full items-center gap-3 border-t border-fw-border py-2.5 ${modelsView === 'overview' ? 'mx-auto max-w-5xl' : ''}`}>
      <button
        disabled={savingModels}
        onClick={() => void saveModels()}
        className="shrink-0 rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:opacity-60"
      >
        {savingModels ? t('setup.models.saving') : forced ? t('setup.models.saveAndContinue') : t('setup.models.save')}
      </button>
      <div className={forced ? 'contents' : 'min-w-0 flex-1'}>
        {hasUnsavedModels && (!forced || !modelsSaveResult) && (
          <span data-models-unsaved className="block text-xs font-medium text-fw-warning">
            {t('setup.models.unsaved')}
          </span>
        )}
        <SaveFeedback section="models" result={modelsSaveResult} />
      </div>
    </div>
  )

  const modelsBody = (
    <div className={modelsView === 'yaml' && !forced ? 'foxwarm-setup-editor-section' : 'mx-auto flex w-full max-w-5xl flex-col'}>
      <div className={`flex shrink-0 flex-wrap items-start gap-3 ${forced ? 'justify-end' : 'justify-between'}`}>
        {!forced && <div className="min-w-0">
          {platform && <h2 className="text-base font-semibold text-fw-text-strong">{t('platformModels.ownTitle')}</h2>}
          <p className="mt-1 text-sm text-fw-text">{modelsView === 'overview'
            ? platform ? t('platformModels.ownSubtitle') : t('setup.models.subtitleOverview')
            : t('setup.models.subtitleYaml')}</p>
          {platformCollisions.length > 0 && <p data-platform-collisions role="note" className="mt-2 text-sm text-fw-warning">{t('platformModels.collisions', { names: platformCollisions.join(', ') })}</p>}
        </div>}
        {forced ? (
          <button
            type="button"
            data-models-view={modelsView === 'overview' ? 'yaml' : 'overview'}
            onClick={() => {
              setModelsView(modelsView === 'overview' ? 'yaml' : 'overview')
              setModelsSaveResult(null)
            }}
            className="text-xs font-medium text-fw-text-muted hover:text-fw-accent hover:underline"
          >
            {modelsView === 'overview'
              ? t('setup.firstRun.editYamlInstead')
              : t('setup.firstRun.backToServices')}
          </button>
        ) : (
          <ManagementSectionActions>
          <div role="group" aria-label={t('setup.models.viewGroupLabel')} className="inline-flex shrink-0 rounded-lg border border-fw-border p-0.5 dark:border-fw-border">
            {(['overview', 'yaml'] as const).map((view) => (
              <button
                key={view}
                type="button"
                aria-pressed={modelsView === view}
                data-models-view={view}
                onClick={() => {
                  setModelsView(view)
                  setModelsSaveResult(null)
                }}
                className={`rounded-md px-3 py-1 text-sm font-medium ${modelsView === view ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface' : 'text-fw-text hover:bg-fw-hover'}`}
              >
                {view === 'overview' ? t('setup.models.viewOverview') : t('setup.models.viewYaml')}
              </button>
            ))}
          </div>
          {refreshAction('models')}
          </ManagementSectionActions>
        )}
      </div>

      {secretNotice && (
        <div className="mt-3 rounded-lg border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-xs text-fw-warning">
          {secretNotice}
        </div>
      )}

      {/* First run keeps AddProviderDialog mounted across YAML switches so draft input is preserved;
          no Ctrl+S shortcut here so typing never bypasses the wizard. */}
      {forced ? (
        <div className={modelsView === 'overview' ? 'mt-5' : 'hidden'}>
          <AddProviderDialog
            mode="inline"
            services={catalogServices}
            knownModels={catalogKnownModels}
            allEntryKeys={firstRunYamlEditedRef.current ? allEntryKeys : []}
            existingServiceIds={firstRunYamlEditedRef.current ? existingServiceIds : []}
            busy={savingModels}
            onAddProvider={handleAddProviderComplete}
          />
          {modelsSaveResult && (
            <div className="mt-3">
              <SaveFeedback section="models" result={modelsSaveResult} />
            </div>
          )}
        </div>
      ) : (
        modelsView === 'overview' && (
          <div onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'models')}>
            <ModelsOverview
              platformKeys={platformKeys}
              outline={modelsOutline}
              effective={effectivePreview}
              effectiveCurrent={isEffectiveCurrent}
              effectiveLoading={effectiveLoading}
              effectiveError={effectiveError}
              cleanupBusy={cleanupBusy}
              cleanupError={cleanupError}
              services={catalogServices}
              onOpenYaml={() => setModelsView('yaml')}
              onOpenAddProvider={() => setAddProviderOpen(true)}
              onOpenAddModels={(pKey) => setAddModelsProviderKey(pKey)}
              onOpenProviderSettings={(pKey) => setProviderSettingsKey(pKey)}
              onSelectModel={(leafKey) => setSelectedModelKey(leafKey)}
              onRemoveModel={(pKey, modelId) =>
                updateModelsYaml(removeModelFromProviderInYaml(rawModelsYamlRef.current, pKey, modelId))
              }
              onChangeDefaultModel={(modelKey) =>
                updateModelsYaml(setDefaultModelInYaml(rawModelsYamlRef.current, modelKey))
              }
              onChangeAdvisorModel={(modelKey) =>
                updateModelsYaml(setAliasInYaml(rawModelsYamlRef.current, 'advisor', modelKey))
              }
              onSetAlias={(aliasKey, targetKey) =>
                updateModelsYaml(setAliasInYaml(rawModelsYamlRef.current, aliasKey, targetKey))
              }
              onRemoveAlias={(aliasKey) =>
                updateModelsYaml(setAliasInYaml(rawModelsYamlRef.current, aliasKey, null))
              }
              onApplyCleanup={handleApplyCleanup}
              onRemovePricingNote={handleRemovePricingNote}
            />
          </div>
        )
      )}

      <div className={`${modelsView === 'yaml' ? '' : 'hidden'} mt-4 min-h-72 ${forced ? 'h-[60vh]' : 'flex-1'}`} onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'models')}>
        <SimpleCodeEditor
          value={rawModelsYaml}
          onChange={(next) => {
            if (forced) firstRunYamlEditedRef.current = true
            updateModelsYaml(next)
          }}
          language="yaml"
          height="100%"
          modelUri={MODELS_YAML_MODEL_URI}
          focusRequest={modelsEditorFocusRequest}
          ariaLabel="Models YAML editor"
        />
      </div>

      {forced && modelsView === 'yaml' && modelsSave}

      {/* Modals for Overview */}
      {selectedLeaf && (
        <ModelSheet
          leaf={selectedLeaf}
          provider={
            effectivePreview?.providers[selectedLeaf.providerKey]?.kind === 'concrete'
              ? (effectivePreview.providers[selectedLeaf.providerKey] as Extract<
                  EffectivePreview['providers'][string],
                  { kind: 'concrete' }
                >)
              : null
          }
          asOf={effectivePreview?.asOf || servicesCatalog?.asOf || ''}
          knownModels={catalogKnownModels}
          editability={modelsOutline.ok ? modelsOutline.modelEditability[selectedLeaf.key] : undefined}
          fieldEditability={modelsOutline.ok ? modelsOutline.modelFieldEditability[selectedLeaf.key] : undefined}
          effectiveCurrent={isEffectiveCurrent}
          onSetField={(field, value) =>
            updateModelsYaml(setModelFieldInYaml(rawModelsYamlRef.current, selectedLeaf.providerKey, selectedLeaf.modelId, field, value))
          }
          onRemoveField={(field) =>
            updateModelsYaml(removeModelFieldInYaml(rawModelsYamlRef.current, selectedLeaf.providerKey, selectedLeaf.modelId, field))
          }
          onOpenYaml={() => setModelsView('yaml')}
          onClose={() => setSelectedModelKey(null)}
        />
      )}

      {addProviderOpen && (
        <AddProviderDialog
          mode="modal"
          services={catalogServices}
          knownModels={catalogKnownModels}
          allEntryKeys={allEntryKeys}
          existingServiceIds={existingServiceIds}
          onAddProvider={handleAddProviderComplete}
          onClose={() => setAddProviderOpen(false)}
        />
      )}

      {/* Returning to Models rechecks the same YAML. Keep the draft and disable Add until it settles. */}
      {addModelsProviderKey && effectiveMatchesYaml && modelsOutline.ok && modelsOutline.providers[addModelsProviderKey] && effectivePreview?.providers[addModelsProviderKey]?.kind === 'concrete' && (
        <AddProviderDialog
          mode="modal"
          busy={effectiveLoading}
          services={catalogServices}
          knownModels={catalogKnownModels}
          allEntryKeys={allEntryKeys}
          existingServiceIds={existingServiceIds}
          existingProvider={{
            key: addModelsProviderKey,
            raw: modelsOutline.providers[addModelsProviderKey],
            resolvedServiceDeclared:
              effectivePreview.providers[addModelsProviderKey].kind === 'concrete'
                ? effectivePreview.providers[addModelsProviderKey].serviceDeclared
                : null,
            resolvedBaseUrl:
              effectivePreview.providers[addModelsProviderKey].kind === 'concrete'
                ? effectivePreview.providers[addModelsProviderKey].baseUrl
                : null,
            resolvedProviderType:
              effectivePreview.providers[addModelsProviderKey].kind === 'concrete'
                ? effectivePreview.providers[addModelsProviderKey].providerType
                : undefined,
          }}
          onAddModels={(pKey, models) => {
            updateModelsYaml(addModelsToProviderInYaml(rawModelsYamlRef.current, pKey, models))
            setAddModelsProviderKey(null)
          }}
          onClose={() => setAddModelsProviderKey(null)}
        />
      )}

      {providerSettingsKey && modelsOutline.ok && modelsOutline.providers[providerSettingsKey] && (
        <ProviderSettingsDialog
          providerKey={providerSettingsKey}
          rawProvider={modelsOutline.providers[providerSettingsKey]}
          effectiveProviderType={
            effectivePreview?.providers[providerSettingsKey]?.kind === 'concrete'
              ? effectivePreview.providers[providerSettingsKey].providerType
              : undefined
          }
          effectiveServiceId={
            effectivePreview?.providers[providerSettingsKey]?.kind === 'concrete'
              ? effectivePreview.providers[providerSettingsKey].service
              : undefined
          }
          services={catalogServices}
          catalogLoaded={servicesCatalogLoaded}
          onApply={(patch: ProviderSettingsPatch, fallbackNotice?: string) => {
            if (fallbackNotice) setSecretNotice(fallbackNotice)
            updateModelsYaml(updateProviderSettingsInYaml(rawModelsYamlRef.current, providerSettingsKey, patch))
            setProviderSettingsKey(null)
          }}
          onRemove={() => {
            updateModelsYaml(removeProviderFromYaml(rawModelsYamlRef.current, providerSettingsKey))
            setProviderSettingsKey(null)
          }}
          onOpenYaml={() => {
            setProviderSettingsKey(null)
            setModelsView('yaml')
          }}
          onClose={() => setProviderSettingsKey(null)}
        />
      )}
    </div>
  )

  // First run: only the Models step, on its own surface without the Management navigation.
  if (forced) {
    return (
      <div data-setup-first-run className="foxwarm-setup-root flex h-full min-h-0 flex-col overflow-y-auto bg-fw-canvas">
        <div className="mx-auto flex w-full max-w-2xl flex-col px-4 py-8 sm:px-6 md:py-12">
          {showBrand && (
            <div className="flex items-center gap-2 text-lg font-semibold text-fw-text-strong">
              <FoxwarmMark className="h-7 w-7 shrink-0" />
              <span>Foxwarm</span>
            </div>
          )}
          <h1 id="setup-first-run-title" className={`${showBrand ? 'mt-6' : ''} text-2xl font-semibold text-fw-text-strong`}>{t('setup.firstRun.title')}</h1>
          <p className="mt-2 text-sm text-fw-text">{t('setup.firstRun.subtitle')}</p>
          {status && error && <div className="mt-4 rounded-xl border border-fw-danger-border bg-fw-danger-surface p-4 text-sm text-fw-danger">{error}</div>}
          <section ref={modelsSectionRef} id="setup-panel-models" aria-labelledby="setup-first-run-title" data-setup-section="models" className="mt-6 flex flex-col">
            {status ? modelsBody : <SetupLoadState error={loading ? null : error} onRetry={() => void loadStatus()} />}
          </section>
        </div>
      </div>
    )
  }

  const loadState = <SetupLoadState error={loading ? null : error} onRetry={() => void loadStatus()} />
  const statusError = status && error ? <div className="mb-4 rounded-xl border border-fw-danger-border bg-fw-danger-surface p-4 text-sm text-fw-danger dark:border-fw-danger-border/60 dark:bg-fw-danger-surface-strong/30 dark:text-fw-danger">{error}</div> : null
  const configLink = (
    <button type="button" data-setup-edit-config aria-label={t('management.channels.editConfig')} title={t('management.channels.editConfig')} onClick={() => navigate?.('config')} className="inline-flex items-center gap-1.5 rounded-md border border-fw-border px-2.5 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover">
      <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" /><span className="management-action-label">{t('management.channels.editConfig')}</span>
    </button>
  )

  const channels = !status ? loadState : <div className="space-y-6">
    <ManagementSectionActions>{configLink}{refreshAction('channels')}</ManagementSectionActions>
    {statusError}
    {status.channels?.length > 0 ? (
      <div data-setup-channels className="overflow-hidden rounded-lg border border-fw-border-muted">
        {status.channels.map((channel) => (
          <div key={channel.channelId} data-setup-channel={channel.channelId} className="border-t border-fw-border-muted px-3 py-2.5 text-sm first:border-t-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-fw-text-strong">{channel.channelId}</span>
              {channel.type !== channel.channelId && <span className="text-fw-text-muted">{channel.type}</span>}
              {channel.enabled ? <>
                <StatusPill ok={channel.running} label={channel.running ? t('management.channels.running') : t('management.channels.stopped')} />
                <StatusPill ok={channel.configured} label={channel.configured ? t('management.channels.configured') : t('management.channels.needsSetup')} />
              </> : <span className="rounded-full bg-fw-surface-sunken px-2.5 py-1 text-xs font-medium text-fw-text-muted">{t('management.channels.disabled')}</span>}
            </div>
            {channel.lastError && <div className="mt-1 text-xs text-fw-danger dark:text-fw-danger">{channel.lastError}</div>}
          </div>
        ))}
      </div>
    ) : <p className="text-sm text-fw-text-muted">{t('management.channels.empty')}</p>}

    {status.capabilities?.managedChannels === false ? (
      <p className="border-t border-fw-border pt-5 text-sm text-fw-text dark:border-fw-border-muted">
        {status.capabilities.externalChannelMessage || t('management.channels.unavailable')}
      </p>
    ) : <section data-setup-weixin className="border-t border-fw-border pt-5 dark:border-fw-border-muted">
      <h2 className="font-medium text-fw-text-strong">{t('management.channels.weixin.title')}</h2>
      <p className="mt-1 text-sm text-fw-text">{t('management.channels.weixin.text')}</p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button disabled={weixinBusy} onClick={() => void startWeixinLogin()} className="rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:opacity-60">{weixinBusy ? t('management.channels.weixin.working') : t('management.channels.weixin.start')}</button>
        <button disabled={weixinBusy || !weixinSessionKey} onClick={() => void waitWeixinLogin()} className="rounded-lg border border-fw-border px-4 py-2 text-sm font-medium text-fw-text hover:bg-fw-hover disabled:opacity-60 dark:border-fw-border dark:text-fw-text-strong dark:hover:bg-fw-hover">{t('management.channels.weixin.check')}</button>
      </div>
      {weixinMessage && <div className="mt-3 text-sm text-fw-text">{weixinMessage}</div>}
      {weixinQrSrc && <img src={weixinQrSrc} alt={t('management.channels.weixin.qr')} className="mt-4 h-56 w-56 rounded-lg border border-fw-border bg-fw-surface object-contain p-2 dark:border-fw-border" />}
    </section>}
  </div>

  const config = !status ? loadState : <div className="foxwarm-setup-editor-section">
    <ManagementSectionActions>{refreshAction('config')}</ManagementSectionActions>
    {statusError}
    <p className="shrink-0 text-sm text-fw-text">{t('management.config.description')}</p>
    <div className="mt-4 min-h-72 flex-1" onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'config')}>
      <SimpleCodeEditor value={configYaml} onChange={updateConfigYaml} language="yaml" height="100%" modelUri={status.capabilities?.claudeCode === null ? HOSTED_APP_CONFIG_YAML_MODEL_URI : APP_CONFIG_YAML_MODEL_URI} ariaLabel={t('management.config.editor')} />
    </div>
    <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2">
      <button disabled={savingConfig} onClick={() => void saveConfig()} className="rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:opacity-60">{savingConfig ? t('management.config.saving') : t('management.config.save')}</button>
      <SaveFeedback section="config" result={configSaveResult} />
    </div>
  </div>

  // Each section scrolls on its own; editors fill the section's height.
  const sectionClass = 'min-h-0 flex-1 overflow-y-auto p-4 md:p-5'
  const fillClass = `${sectionClass} flex flex-col`
  const renderSection = (section: SetupSectionId) => {
    switch (section) {
      case 'models':
        return <section ref={modelsSectionRef} id="setup-panel-models" data-setup-section="models" className="flex min-h-0 flex-1 flex-col">
          <div data-models-scroll className={`${fillClass} [scrollbar-gutter:stable]`}>
            {statusError}
            {platform && <PlatformModelsSection usage={platform} />}
            {platformFailed && !platform && <div role="alert" className="mb-6 shrink-0 rounded-lg border border-fw-danger-border bg-fw-danger-surface p-3 text-sm text-fw-danger">{t('platformModels.loadFailed')}</div>}
            {status ? modelsBody : loadState}
          </div>
          {status && <footer data-models-save-bar className="shrink-0 overflow-hidden bg-fw-canvas px-4 [scrollbar-gutter:stable] md:px-5">
            {modelsSave}
          </footer>}
        </section>
      case 'channels':
        return <section data-setup-section="channels" className={sectionClass}><div className="mx-auto w-full max-w-5xl">{channels}</div></section>
      case 'config':
        return <section id="setup-panel-config" data-setup-section="config" className={fillClass}>{config}</section>
      case 'authorization':
        return <section id="setup-panel-authorization" data-setup-section="authorization" className={fillClass}>
          <ManagementSectionActions>{refreshAction('authorization')}</ManagementSectionActions>
          <ToolAuthorizationPanel active={authorizationActive} refreshRequest={panelRefresh.authorization || 0} />
        </section>
      case 'mcp':
        return <section id="setup-panel-mcp" data-setup-section="mcp" className={sectionClass}>
          <ManagementSectionActions>{refreshAction('mcp')}</ManagementSectionActions>
          <div className="mx-auto w-full max-w-5xl"><McpServersPanel refreshRequest={panelRefresh.mcp} onFailures={onMcpFailures} /></div>
        </section>
      case 'secrets':
        return <section id="setup-panel-secrets" data-setup-section="secrets" className={sectionClass}>
          <ManagementSectionActions>{refreshAction('secrets')}</ManagementSectionActions>
          <div className="mx-auto w-full max-w-5xl"><SecretsPanel refreshRequest={panelRefresh.secrets} /></div>
        </section>
      case 'members':
        if (members === undefined) return <SetupLoadState error={null} onRetry={() => {}} />
        if (!members) return <p className="p-5 text-sm text-fw-text-muted">{t('management.members.unavailable')}</p>
        return <section id="setup-panel-members" data-setup-section="members" className={sectionClass}>
          <ManagementSectionActions>{refreshAction('members')}</ManagementSectionActions>
          <div className="mx-auto w-full max-w-5xl"><MembersPanel refreshRequest={panelRefresh.members || 0} /></div>
        </section>
      case 'transfers':
        return <section id="setup-panel-transfers" data-setup-section="transfers" className={sectionClass}>
          <ManagementSectionActions>{transferCapability && refreshAction('transfers')}</ManagementSectionActions>
          <div className="mx-auto w-full max-w-5xl">{transferCapability ? <AgentTransfersPanel active={isActive('transfers')} capability={transferCapability} refreshRequest={panelRefresh.transfers || 0} /> : status ? <p className="text-sm text-fw-text-muted">{t('management.transfers.unavailable')}</p> : loadState}</div>
        </section>
      case 'notifications':
        return <section id="setup-panel-notifications" data-setup-section="notifications" className={sectionClass}><div className="mx-auto w-full max-w-5xl"><NotificationSettings /></div></section>
      case 'appearance':
        return <section id="setup-panel-appearance" data-setup-section="appearance" className={sectionClass}>
          <div className="mx-auto w-full max-w-3xl space-y-7">
            {webUiSettings && onBrandingSaved && <WebUiBrandingSettings value={webUiSettings} onSaved={onBrandingSaved} />}
            {appearanceActive && <section>
              <h2 className="mb-3 text-base font-semibold text-fw-text-strong">{t('appearance.thisDevice')}</h2>
              <LanguageSettings />
              <ThemeManager />
              <FoxLoaderPreview />
            </section>}
          </div>
        </section>
    }
  }

  return <>{targets.map(target => target.render(<div className="foxwarm-setup-root flex h-full min-h-0 flex-col bg-fw-canvas">{renderSection(target.section)}</div>))}</>
}
