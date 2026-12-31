import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import ChannelsPanel from './ChannelsPanel'
import type { ChannelSave } from './ChannelDialog'
import type { ChannelStatus } from '../setupChannels'
import { confirmDiscardModels, protectModelsDraft } from '../management/modelsDraft'
import { ManagementFocus, ManagementSectionActions, type ManagementTarget } from '../management/ManagementRuntime'
import { ManagementOffers, managementAvailability, type ManagementAvailability } from '../management/offered'
import type { ManagementSection, SetupSectionId } from '../management/sections'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  addModelsToProviderInYaml,
  addProviderToYaml,
  applyRedundantCleanupInYaml,
  canReplaceProviderKey,
  deleteSecret,
  defaultModelsYaml,
  effectiveValuesIdentical,
  inspectModelsYaml,
  removeModelFieldInYaml,
  removeModelFromProviderInYaml,
  removeProviderFieldInYaml,
  removeProviderFromYaml,
  replaceSecretValue,
  secretNameForModel,
  secretNameForProvider,
  secretNameFromReference,
  setAliasInYaml,
  setSessionDefaultInYaml,
  setModelConnectionInYaml,
  setModelFieldInYaml,
  setPlatformContextLimitInYaml,
  updateProviderSettingsInYaml,
  type AddProviderInput,
  type EffectivePreview,
  type PricingNote,
  type RedundantSetting,
  type ServicesCatalog,
} from '../setupModels'
import ModelsOverview from './ModelsOverview'
import ModelSheet from './ModelSheet'
import ProviderSettingsDialog from './ProviderSettingsDialog'
import AddProviderDialog from './AddProviderDialog'
import {
  canWriteKeyInYaml,
  createKeySecret,
  draftSecretPlaces,
  fetchSecretPlaces,
  keyAddresses,
  keyReplacementPlan,
  keysStay,
  modelListingGuard,
  otherKeys,
  otherSecretPlaces,
  placesKey,
  targetConnection,
  targetId,
  writeKeyInYaml,
  type KeyConnection,
  type KeyTarget,
} from '../providerKeys'
import type { ProviderCheck } from '../providerFailure'
import ReplaceKeyDialog, { type KeyReplacement, type KeyReplacementResult } from './ReplaceKeyDialog'
import { CHATGPT_SERVICE } from '../chatGptAccount'
import { FoxwarmMark } from './FoxwarmMark'
import { refreshModelOptions } from '../modelOptionsLoader'
import { APP_CONFIG_YAML_MODEL_URI, HOSTED_APP_CONFIG_YAML_MODEL_URI, HOSTED_MODELS_YAML_MODEL_URI, MODELS_YAML_MODEL_URI } from '../yamlDocumentUris'
import SimpleCodeEditor from './SimpleCodeEditor'
import ThemeManager from './ThemeManager'
import LanguageSettings from './LanguageSettings'
import FoxLoaderPreview from './FoxLoaderPreview'
import NotificationSettings from './NotificationSettings'
import SecretsPanel from './SecretsPanel'
import ToolAuthorizationPanel from './ToolAuthorizationPanel'
import McpServersPanel from './McpServersPanel'
import WebUiBrandingSettings from './WebUiBrandingSettings'
import SpaceTimeZoneSettings from './SpaceTimeZoneSettings'
import InterfaceModeSettings from './InterfaceModeSettings'
import type { WebUiBranding } from '../webUiBranding'
import PlatformModelsSection from './PlatformModelsSection'
import ModelKeysCard from './ModelKeysCard'
import DefaultModelImpactDetails, { type DefaultModelImpact } from './DefaultModelImpact'
import { useConfirm } from './ConfirmDialog'
import NoticeToast, { noticeActionClass } from './NoticeToast'
import SegmentedControl from './SegmentedControl'
import ApprovalRulesList from './ApprovalRulesList'
import { useModelsSource, writeModelsSource } from '../platformUsage'
import SetupLoadState from './SetupLoadState'
import SaveBar from './SaveBar'
import RestartSteps, { type RestartGuide } from './RestartSteps'
import MembersPanel from './MembersPanel'
import ConnectionsPanel from './ConnectionsPanel'
import AgentTransfersPanel from './AgentTransfersPanel'
import { parseTransferCapability } from '../agentTransfers'
import { preloadYamlEditor } from '../codeEditor/loader'
import { yamlErrorPosition, yamlSaveError, type YamlErrorPosition } from '../yamlSaveError'
import type { ManagementFocusTarget } from '../pageCatalog'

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
    ignoredPlatformContextLimits?: string[]
  }
  config: {
    appConfigPath: string
    rawYaml?: string
    channelsYaml: string
    channelCount: number
  }
  channels: ChannelStatus[]
  sharedChannelAccess: string[]
  /** How to restart this installation; absent where its operator does. */
  restart?: RestartGuide | null
  capabilities?: {
    /** False in hosted mode, whose configuration has no local runtimes. */
    localRuntimes?: boolean
    managedChannels?: boolean
    weworkCallback?: boolean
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
  /** Simple mode's Settings: no instance identity and no way into the config file. */
  simple?: boolean
}

const DEFAULT_MODELS_YAML = defaultModelsYaml()
/** Search results whose setting is in Models. */
const MODELS_FOCUS_TARGETS: ReadonlySet<ManagementFocusTarget> = new Set(['defaultModel', 'childModel', 'effort', 'advisor', 'aliases'])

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

function configEditorText(config: { rawYaml?: string; channelsYaml?: string } | undefined) {
  const yaml = config?.rawYaml ?? config?.channelsYaml
  return yaml?.trim() ? yaml : DEFAULT_CONFIG_YAML
}

type SaveResult = { kind: 'success' | 'error'; message: string; conflict?: boolean; restart?: boolean }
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

/**
 * The settings sections of the Management center (Models, Channels, MCP, Tool authorization,
 * Secrets, Members, Agent transfers, Config file, Appearance, Notifications), and the first-run
 * Models step. One instance owns `/setup/status`, the Models and config YAML drafts and their
 * saves, and renders each requested section; a section mounts its panel when first requested.
 */
export default function SetupView({ targets = [], navigate, onAvailability, onMcpFailures, forced = false, onSetupChanged, onModelsSaved, showBrand = true, focusModelsRequest = 0, onFocusModelsRequestHandled, webUiSettings, onBrandingSaved, simple = false }: SetupViewProps) {
  const { t } = useI18n()
  const { confirm, dialog: defaultModelConfirm } = useConfirm()
  const { confirm: confirmConfig, dialog: configConfirmDialog } = useConfirm()
  const isActive = (section: SetupSectionId) => forced ? section === 'models' : targets.some(target => target.section === section && target.active)
  const modelsActive = isActive('models')
  const modelsOwner = forced ? 'first-run' : targets.find(target => target.section === 'models')?.owner
  const appearanceActive = isActive('appearance')
  const configActive = isActive('config')
  const authorizationActive = isActive('authorization')
  const [modelsEditorFocusRequest, setModelsEditorFocusRequest] = useState(0)
  const [modelsView, setModelsView] = useState<ModelsView>('overview')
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
  const [replaceKeyTarget, setReplaceKeyTarget] = useState<KeyTarget | null>(null)
  const [attention, setAttention] = useState<{ providerKey: string; check?: ProviderCheck | null } | null>(null)
  // Connections whose keys the user entered for their address or agreed to send there.
  const [confirmedKeys, setConfirmedKeys] = useState<readonly KeyConnection[]>([])
  const handleAttentionHandled = useCallback(() => setAttention(null), [])
  const [secretNotice, setSecretNotice] = useState<string | null>(null)
  const effectiveGenerationRef = useRef(0)
  const firstRunYamlEditedRef = useRef(false)
  const [status, setStatus] = useState<SetupStatus | null>(null)
  const { platform, platformFailed, refreshPlatform, members, connections, connectionsFailed, retryConnections } = useContext(ManagementOffers)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Refresh belongs to the section that owns the button. Other open files can have edits.
  const [panelRefresh, setPanelRefresh] = useState<Partial<Record<SetupSectionId, number>>>({})
  const refreshSection = (section: SetupSectionId) => {
    if (section === 'models' && !confirmDiscardModels()) return
    if (section === 'config') { void reloadConfig(); return }
    if (section === 'models' || section === 'channels') {
      if (savingConfigRef.current && section !== 'models') return
      void loadStatus({
        clearSaveResults: section !== 'channels',
        hydrateModels: !status || section === 'models',
        hydrateConfig: !status,
      })
    } else {
      setPanelRefresh(current => ({ ...current, [section]: (current[section] || 0) + 1 }))
    }
  }
  const refreshAction = (section: SetupSectionId) => (
    <button type="button" data-setup-refresh disabled={section === 'models' && savingModels} onClick={() => refreshSection(section)} data-tooltip aria-label={t('management.refresh')}
      className="fw-button fw-button-compact fw-button-icon">
      <RefreshCw className="h-4 w-4" />
    </button>
  )

  // The defaults are the starting text only when the server reports the file absent or empty:
  // Models and Config render nothing editable until the first status load succeeds.
  const [rawModelsYaml, setRawModelsYaml] = useState(DEFAULT_MODELS_YAML)
  const [configYaml, setConfigYaml] = useState(DEFAULT_CONFIG_YAML)
  const [configBaseline, setConfigBaseline] = useState<string | null>(null)
  const [savingModels, setSavingModels] = useState(false)
  const [savingConfig, setSavingConfig] = useState(false)
  const [modelsSaveResult, setModelsSaveResult] = useState<SaveResult | null>(null)
  const [configSaveResult, setConfigSaveResult] = useState<SaveResult | null>(null)
  // A failed save with a source position moves that editor's cursor to the error.
  const [modelsErrorAt, setModelsErrorAt] = useState<YamlErrorPosition | null>(null)
  const [configErrorAt, setConfigErrorAt] = useState<YamlErrorPosition | null>(null)
  const modelsSectionRef = useRef<HTMLElement | null>(null)
  const modelsSaveBarRef = useRef<HTMLElement | null>(null)
  const restoreModelsBarFocusRef = useRef(false)
  const transferCapability = forced ? null : parseTransferCapability(status?.capabilities)
  const rawModelsYamlRef = useRef(rawModelsYaml)
  const configYamlRef = useRef(configYaml)
  const configDirty = configBaseline !== null && configYaml !== configEditorText({ rawYaml: configBaseline })
  const configDirtyRef = useRef(configDirty)
  const modelsRevisionRef = useRef(0)
  const configRevisionRef = useRef(0)
  const modelsSaveGenerationRef = useRef(0)
  const configSaveGenerationRef = useRef(0)
  const savingModelsRef = useRef(false)
  const savingConfigRef = useRef(false)
  const loadGenerationRef = useRef(0)

  rawModelsYamlRef.current = rawModelsYaml
  configYamlRef.current = configYaml
  configDirtyRef.current = configDirty
  const hasPlatform = !!platform
  const modelsOutline = useMemo(() => inspectModelsYaml(rawModelsYaml, hasPlatform), [rawModelsYaml, hasPlatform])
  const savedOutline = useMemo(() => (savedModelsYaml === null ? null : inspectModelsYaml(savedModelsYaml, hasPlatform)), [savedModelsYaml, hasPlatform])
  const savedAddresses = useMemo(() => keyAddresses(savedModelsYaml), [savedModelsYaml])
  const addresses = useMemo(() => keyAddresses(savedModelsYaml, confirmedKeys), [savedModelsYaml, confirmedKeys])
  const stays = useCallback((connection: KeyConnection) => keysStay(connection, addresses), [addresses])
  const confirmKeys = (...connections: Array<KeyConnection | null>) =>
    setConfirmedKeys((current) => [...current, ...connections.filter((connection) => connection !== null)])
  /** The draft would send a key to an address it isn't used at, and the user hasn't agreed to that. */
  const keyMoved = (target: KeyTarget): boolean => {
    const connection = targetConnection(modelsOutline, target)
    return !!connection && !stays(connection)
  }
  const keepKey = (target: KeyTarget) => confirmKeys(targetConnection(modelsOutline, target))
  const createSecret = (baseName: string, value: string) => createKeySecret(baseName, value, [savedModelsYaml, rawModelsYamlRef.current])
  // Completion in the YAML editor lists models while typing and follows the same rule.
  useEffect(() => {
    modelListingGuard.allows = stays
    return () => { modelListingGuard.allows = () => true }
  }, [stays])
  const hasUnsavedModels = savedModelsYaml !== null && rawModelsYaml !== savedModelsYaml

  const platformCollisions = status?.models.platformNameCollisions ?? []
  // With platform models, Models shows either the platform's catalog or the tenant's own models
  // file. The draft, the YAML editor and its undo history stay mounted in both views.
  const modelsSource = useModelsSource()
  const showOwnModels = forced || !platform || modelsSource === 'own'
  const modelsYamlShown = showOwnModels && modelsView === 'yaml'
  const modelsYamlShownRef = useRef(modelsYamlShown)
  modelsYamlShownRef.current = modelsYamlShown

  const updateModelsYaml = (nextValue: string) => {
    if (rawModelsYamlRef.current === nextValue) return
    rawModelsYamlRef.current = nextValue
    modelsRevisionRef.current += 1
    setRawModelsYaml(nextValue)
    setModelsSaveResult(null)
  }

  // Saving or discarding disables the focused SaveBar button; keep focus in the bar.
  useLayoutEffect(() => {
    if (!restoreModelsBarFocusRef.current || savingModels) return
    const active = document.activeElement
    if (active && active !== document.body) {
      if (active.closest('[data-confirm-dialog]')) return
      if (!active.closest('[data-models-save-bar]')) {
        restoreModelsBarFocusRef.current = false
        return
      }
    }
    restoreModelsBarFocusRef.current = false
    const bar = modelsSaveBarRef.current
    if (!bar) return
    const save = bar.querySelector<HTMLButtonElement>('[data-save-bar-save]:not(:disabled)')
    ;(save ?? bar).focus({ preventScroll: true })
  })

  useLayoutEffect(() => {
    if (modelsOwner && hasUnsavedModels) return protectModelsDraft(modelsOwner)
  }, [modelsOwner, hasUnsavedModels])

  useEffect(() => {
    // A neighboring settings section can keep this shared owner mounted after Models closes.
    // Return just this document to its saved text; switching or moving it keeps an owner.
    if (!modelsOwner && savedModelsYaml !== null && hasUnsavedModels) {
      modelsSaveGenerationRef.current += 1
      setSavingModels(false)
      updateModelsYaml(savedModelsYaml)
    }
  }, [modelsOwner, savedModelsYaml, hasUnsavedModels])

  // Leaving Models keeps the draft, so it only says that nothing is saved yet: once per draft text.
  const [draftNotice, setDraftNotice] = useState(false)
  const noticedModelsRef = useRef<string | null>(null)
  const modelsActiveRef = useRef(modelsActive)
  modelsActiveRef.current = modelsActive
  useEffect(() => {
    if (!hasUnsavedModels) noticedModelsRef.current = null
    if (!hasUnsavedModels || modelsActive) {
      setDraftNotice(false)
      return
    }
    if (!modelsOwner || forced || savingModels || noticedModelsRef.current === rawModelsYaml) return
    // Moving Models between panes hides it for a moment; only a lasting absence is leaving.
    const timer = window.setTimeout(() => {
      noticedModelsRef.current = rawModelsYaml
      setDraftNotice(true)
    }, 150)
    return () => window.clearTimeout(timer)
  }, [modelsActive, modelsOwner, hasUnsavedModels, rawModelsYaml, savingModels, forced])

  useEffect(() => () => { modelsSaveGenerationRef.current += 1 }, [])

  const updateConfigYaml = (nextValue: string) => {
    if (configYamlRef.current === nextValue) return
    configYamlRef.current = nextValue
    configRevisionRef.current += 1
    setConfigYaml(nextValue)
    setConfigSaveResult(null)
  }

  const resetConfig = (config: SetupStatus['config']) => {
    setConfigBaseline(config.rawYaml ?? '')
    updateConfigYaml(configEditorText(config))
  }

  // Platform-only tenants start an empty catalog. An empty installed file starts
  // on the same template as before. Both need a baseline for the first edit.
  const installedModelsYaml = (data: Partial<SetupStatus>): string => {
    const raw = data.models?.rawYaml
    if (typeof raw === 'string' && raw.trim()) return raw
    return !data.models?.exists && !data.oobe && !forced ? 'providers: {}\n' : DEFAULT_MODELS_YAML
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
      if (!res.ok) throw new Error(data.error || t('setup.error.loadStatus', { status: res.status }))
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
      if (loadGeneration !== loadGenerationRef.current) return
      setStatus(data)
      if (hydrateModels && modelsRevisionRef.current === expectedModelsRevision) {
        const yaml = installedModelsYaml(data)
        updateModelsYaml(yaml)
        setSavedModelsYaml(yaml)
        if (!inspectModelsYaml(yaml).ok) setModelsView('yaml')
      }
      // Pair the draft with the config.rawYaml it was read from. A clean editor follows any
      // status refresh; an edited draft keeps its text and its original baseline until an
      // explicit reload or a successful save replaces them.
      if ((hydrateConfig || !configDirtyRef.current) && configRevisionRef.current === expectedConfigRevision) {
        resetConfig(data.config)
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

  // Reloading the config file replaces an unsaved draft, so it asks first when there are edits.
  // The Config header Refresh and the conflict message's Reload both use this path.
  const reloadConfig = async () => {
    if (savingConfigRef.current) return
    if (configDirtyRef.current) {
      const confirmed = await confirmConfig({
        title: t('management.channels.discardTitle'),
        confirmLabel: t('management.channels.discard'),
        tone: 'danger',
      })
      if (!confirmed || savingConfigRef.current) return
    }
    await loadStatus({ clearSaveResults: true, hydrateModels: false, hydrateConfig: true })
  }

  useEffect(() => {
    if (modelsActive || configActive || authorizationActive) preloadYamlEditor()
  }, [modelsActive, configActive, authorizationActive])

  useEffect(() => {
    // Wait for the saved configuration before focusing the Models section.
    if (focusModelsRequest <= 0 || !modelsActive || !status) return
    // The owner clears this one-shot request after it is consumed, so a later remount or ordinary Setup activation cannot replay it.
    onFocusModelsRequestHandled?.(focusModelsRequest)
    if (modelsYamlShownRef.current) setModelsEditorFocusRequest((current) => current + 1)
    requestAnimationFrame(() => modelsSectionRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
  }, [modelsActive, focusModelsRequest, onFocusModelsRequestHandled, status])

  // A search result's setting: once its section shows it, scroll it into view and focus it.
  // Appearance waits for the settings it shows; Models leaves YAML for Overview when the file has
  // one, else gives up (a file it can't outline).
  const [focus, setFocusTarget] = useContext(ManagementFocus)
  // Consume a Node request once. The selector belongs to this visit, even if the editor
  // stays mounted in a hidden tab and keeps its draft for the next visit.
  const [authorizationView, setAuthorizationView] = useState<'policy' | 'rules'>('policy')
  const [authorizationNode, setAuthorizationNode] = useState<string>()
  const [approvalRule, setApprovalRule] = useState<{ id: string } | null>(null)
  useEffect(() => {
    if (!authorizationActive) { setAuthorizationNode(undefined); setApprovalRule(null) }
    else if (focus && typeof focus === 'object' && !('modelKey' in focus)) {
      if ('approvalRule' in focus) {
        setAuthorizationView('rules')
        setApprovalRule({ id: focus.approvalRule })
      } else {
        setAuthorizationView('policy')
        setAuthorizationNode(focus.authorizationNode)
      }
      setFocusTarget(null)
    }
  }, [authorizationActive, focus, setFocusTarget])
  const focusTarget = typeof focus === 'string' ? focus : null
  const focusSection = !focusTarget ? null : MODELS_FOCUS_TARGETS.has(focusTarget) ? 'models' : 'appearance'
  const focusSectionActive = focusSection === 'models' ? modelsActive : focusSection === 'appearance' && appearanceActive
  const modelsShown = !!status && (platform !== undefined || !!platformFailed)
  useEffect(() => {
    if (!focusTarget || !focusSectionActive) return
    const selector = {
      instanceName: '#webui-instance-name', tabIcon: '#webui-tab-icon', timeZone: '#webui-time-zone', interfaceMode: '[data-interface-mode][aria-pressed="true"]',
      theme: '[data-theme-color-mode][aria-pressed="true"]', language: '[data-language-option][aria-pressed="true"]',
      // Effort is set in the default model's picker.
      defaultModel: '[data-overview-default-model]', effort: '[data-overview-default-model]', childModel: '[data-overview-child-model]',
      advisor: '[data-overview-advisor-model]', aliases: '[data-model-aliases]',
    }[focusTarget]
    const field = document.querySelector<HTMLElement>(`#setup-panel-${focusSection} ${selector}`)
    if (!field) {
      if (focusSection !== 'models' || !modelsShown) return
      // The YAML view of a file Overview can show: show Overview (the same draft) and focus there.
      if (modelsYamlShown && modelsOutline.ok) { setModelsView('overview'); return }
      setFocusTarget(null)
      return
    }
    field.scrollIntoView({ block: 'center' })
    field.focus({ preventScroll: true })
    setFocusTarget(null)
  }, [focusTarget, focusSection, focusSectionActive, setFocusTarget, webUiSettings, modelsShown, modelsOutline, modelsYamlShown])

  // A conversation's refused key: show the provider it came from and open its key, ready to replace.
  const refusedModel = focus && typeof focus === 'object' && 'modelKey' in focus ? focus.modelKey : null
  useEffect(() => {
    if (!refusedModel || !modelsActive || !modelsShown) return
    setFocusTarget(null)
    if (!modelsOutline.ok) return
    const providerKey = refusedModel.slice(0, refusedModel.indexOf('/'))
    const raw = modelsOutline.providers[providerKey]
    if (!raw || raw.service === CHATGPT_SERVICE) return
    if (platform) writeModelsSource('own')
    setModelsView('overview')
    setAttention({ providerKey })
    // A model with a key of its own doesn't use the provider's.
    if (modelsOutline.modelConnections[refusedModel]?.apiKey) setReplaceKeyTarget({ providerKey, modelId: refusedModel.slice(providerKey.length + 1) })
    else if (canReplaceProviderKey(raw)) setReplaceKeyTarget({ providerKey })
  }, [refusedModel, modelsActive, modelsShown, modelsOutline, platform, setFocusTarget])

  // Debounced effective-value preview for Overview and the platform view's default model and
  // aliases, bound to the exact YAML text it was computed from.
  useEffect(() => {
    if (!status || !modelsActive || forced || modelsYamlShown) {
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
          setEffectiveError(yamlSaveError(data, t('setup.error.preview', { status: res.status })).message)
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
  }, [modelsActive, forced, modelsOutline.ok, modelsYamlShown, rawModelsYaml, status])

  // Every way to save the models file ends in saveModels, whichever control changed the default.
  const confirmDefaultModelChange = async (yaml: string, discarded: () => boolean): Promise<boolean> => {
    const res = await fetch(`${API_BASE_PATH}/setup/models/default-impact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yaml }),
    })
    // An invalid draft is refused by the save itself, whose error names the line.
    if (res.status === 400) return true
    if (!res.ok) throw new Error(t('setup.error.saveModels', { status: res.status }))
    const impact = await res.json() as DefaultModelImpact
    if (discarded()) return false
    if (!impact.changed || impact.sessions + impact.timers === 0) return true
    setSavingModels(false)
    // Saved from the notice: the confirmation belongs to the Models page.
    if (!modelsActiveRef.current) navigate?.('models')
    const confirmed = await confirm({
      title: t('setup.models.impact.title'),
      body: <DefaultModelImpactDetails impact={impact} />,
      confirmLabel: t('common.save'),
      tone: 'default',
    })
    if (confirmed) setSavingModels(true)
    return confirmed
  }

  const saveModels = async (overrideYaml?: string, extraReceipt?: { secretFallbackNotice?: string }): Promise<'failed' | void> => {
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
      // First run has no earlier default to move anything from.
      // A draft discarded while the check ran (closed, refreshed or unmounted) is not written.
      const discarded = () => saveGeneration !== modelsSaveGenerationRef.current
      if (!forced && !await confirmDefaultModelChange(submittedYaml, discarded)) return
      if (discarded()) return
      const res = await fetch(`${API_BASE_PATH}/setup/models`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The locale selects the language of the first-run welcome message.
        body: JSON.stringify({ yaml: submittedYaml, locale: navigator.language }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw yamlSaveError(data, t('setup.error.saveModels', { status: res.status }))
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
        // Only while the editor still holds the text that failed: its position means nothing in other text.
        const position = yamlErrorPosition(err)
        if (position) setModelsErrorAt(position)
      }
      return 'failed'
    } finally {
      savingModelsRef.current = false
      if (saveGeneration === modelsSaveGenerationRef.current) setSavingModels(false)
    }
  }

  /**
   * Saves a new key at once, apart from the rest of the draft. A saved key keeps its secret and gets
   * a new value. Otherwise the new key gets a secret of its own: a key written in the file, one
   * replaced only here, and one for another site or address, which the old key's users never see.
   * That change is one write to the saved file, together with the site, and is carried into the draft.
   */
  const replaceKey = async (target: KeyTarget, { value, onlyHere, service, check, others }: KeyReplacement): Promise<KeyReplacementResult> => {
    const connection = targetConnection(modelsOutline, target)
    if (savingModelsRef.current || savedModelsYaml === null || !connection) return { ok: false, error: t('setup.models.saving') }
    savingModelsRef.current = true
    setSavingModels(true)
    setModelsSaveResult(null)
    try {
      const plan = keyReplacementPlan(connection, targetConnection(savedOutline, target), savedAddresses)
      const existing = secretNameFromReference(connection.apiKey)
      // Another page may have saved since the dialog opened: then the user looks again before anything changes.
      const [current, places] = await Promise.all([
        fetch(`${API_BASE_PATH}/setup/status`).then(async (res) => ({ status: res.status, yaml: res.ok ? installedModelsYaml(await res.json()) : null })),
        existing && plan.inPlace ? fetchSecretPlaces(existing) : [],
      ])
      if (current.yaml === null) return { ok: false, error: t('setup.error.loadStatus', { status: current.status }) }
      if (!places) return { ok: false, error: t('setup.models.key.scopeFailed') }
      const draft = rawModelsYamlRef.current
      const othersNow = existing && plan.inPlace ? otherSecretPlaces([...places, ...draftSecretPlaces(draft, existing)], target) : []
      if (current.yaml !== savedModelsYaml || placesKey(othersNow) !== placesKey(others)) {
        const error = t('setup.models.key.changed')
        setSavedModelsYaml(current.yaml)
        if (draft === savedModelsYaml) {
          updateModelsYaml(current.yaml)
          if (!targetConnection(inspectModelsYaml(current.yaml, hasPlatform), target)) {
            setReplaceKeyTarget(null)
            setModelsSaveResult({ kind: 'error', message: error })
          }
        }
        return { ok: false, changed: true, error }
      }
      let receipt: Record<string, unknown> | null = null
      let draftOnly = false
      if (existing && plan.inPlace && !onlyHere && !service) {
        const stored = await replaceSecretValue(API_BASE_PATH, existing, value)
        if (!stored.ok) return { ok: false, error: stored.error, detail: stored.detail }
      } else {
        if (!canWriteKeyInYaml(rawModelsYamlRef.current, target)) return { ok: false, error: t('setup.models.providerDialog.sharedFieldsNotice') }
        const base = target.modelId === undefined ? secretNameForProvider(target.providerKey) : secretNameForModel(target.providerKey, target.modelId)
        const stored = await createSecret(base, value)
        if (!stored.ok && !stored.locked) return { ok: false, error: stored.error, detail: stored.detail }
        if (!stored.ok) setSecretNotice(t('setup.models.add.secretFallbackNotice'))
        const apiKey = stored.ok ? stored.reference : value
        const write = (yaml: string) => writeKeyInYaml(
          service ? updateProviderSettingsInYaml(yaml, target.providerKey, { service: service.id, serviceDefaultProtocol: service.providerType }) : yaml,
          target, apiKey)
        const nextSaved = plan.draftOnly ? savedModelsYaml : write(savedModelsYaml)
        if (nextSaved !== savedModelsYaml) {
          const res = await fetch(`${API_BASE_PATH}/setup/models`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ yaml: nextSaved, locale: navigator.language }),
          })
          const data = await res.json().catch(() => ({}))
          if (!res.ok) {
            const error = t('setup.error.saveModels', { status: res.status })
            // Only a clear refusal means that nothing refers to the new secret. After any other answer
            // the file may be saved, so the secret stays even if it turns out to be unused.
            if (stored.ok && res.status >= 400 && res.status < 500 && res.status !== 408) void deleteSecret(API_BASE_PATH, stored.name)
            return { ok: false, error, detail: yamlSaveError(data, error).message }
          }
          receipt = data
          setSavedModelsYaml(nextSaved)
        } else draftOnly = true
        const nextDraft = write(rawModelsYamlRef.current)
        updateModelsYaml(nextDraft)
        const replaced = targetConnection(inspectModelsYaml(nextDraft, hasPlatform), target)
        confirmKeys(replaced && { ...replaced, extraHeaders: undefined })
      }
      if (receipt) {
        refreshModelOptions()
        onModelsSaved?.(receipt)
      }
      await loadStatus({ clearSaveResults: false, hydrateModels: false, hydrateConfig: false })
      setModelsSaveResult({ kind: 'success', message: t(draftOnly ? 'setup.models.key.replacedDraft' : 'setup.models.key.replaced') })
      setReplaceKeyTarget(null)
      setAttention({ providerKey: target.providerKey, ...(target.modelId === undefined ? { check } : {}) })
      onSetupChanged?.()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: t('setup.failure.offline'), detail: error instanceof Error ? error.message : String(error) }
    } finally {
      savingModelsRef.current = false
      setSavingModels(false)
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
        body: JSON.stringify({ yaml: submittedYaml, baseYaml: configBaseline ?? '' }),
      })
      const data = await res.json().catch(() => ({}))
      if (res.status === 409) {
        if (saveGeneration === configSaveGenerationRef.current
          && configRevisionRef.current === submittedRevision
          && configYamlRef.current === submittedYaml) {
          setConfigSaveResult({ kind: 'error', conflict: true, message: t('management.config.conflict') })
        }
        return
      }
      if (!res.ok) throw yamlSaveError(data, t('setup.error.saveConfig', { status: res.status }))
      if (saveGeneration !== configSaveGenerationRef.current) return
      const submissionIsCurrent = configRevisionRef.current === submittedRevision && configYamlRef.current === submittedYaml
      const savedRawYaml = typeof data.rawYaml === 'string' ? data.rawYaml : submittedYaml
      // Typing during a successful save changes the draft, but not the bytes that reached disk.
      setConfigBaseline(savedRawYaml)
      if (submissionIsCurrent) {
        updateConfigYaml(configEditorText({ rawYaml: savedRawYaml }))
        const startedChannels = (data.reload?.started || []).join(', ')
        const message = data.notApplied?.length ? t('management.config.partial')
          : data.restartRequired?.length ? t('management.config.restart')
          : startedChannels ? t('management.config.refreshed', { channels: startedChannels })
          : data.reload?.available === false ? t('management.config.later')
          : t('management.config.saved')
        setConfigSaveResult({ kind: 'success', message, restart: !!data.restartRequired?.length })
      }
      await loadStatus({ clearSaveResults: false, hydrateModels: false, expectedConfigRevision: submittedRevision })
      onSetupChanged?.()
    } catch (err) {
      if (saveGeneration === configSaveGenerationRef.current
        && configRevisionRef.current === submittedRevision
        && configYamlRef.current === submittedYaml) {
        setConfigSaveResult({ kind: 'error', message: err instanceof Error ? err.message : String(err) })
        const position = yamlErrorPosition(err)
        if (position) setConfigErrorAt(position)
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

  const saveChannel: ChannelSave = async (baseline, write) => {
    if (savingConfigRef.current || baseline !== status?.config.rawYaml || configYamlRef.current !== configEditorText(status.config)) {
      throw new Error(t('management.channels.dirty'))
    }
    savingConfigRef.current = true
    setSavingConfig(true)
    const revision = configRevisionRef.current
    try {
      const receipt = await write()
      if (receipt.connected === false) return receipt
      // A QR confirmation also installs config. Refresh the shared owner, never a
      // newer file draft, and never hydrate a neighboring Models editor.
      await loadStatus({ clearSaveResults: false, hydrateModels: false, expectedConfigRevision: revision })
      onSetupChanged?.()
      return receipt
    } finally {
      savingConfigRef.current = false
      setSavingConfig(false)
    }
  }

  const effectivePreview = effectiveState?.data ?? null
  const effectiveMatchesYaml = effectiveState?.yaml === rawModelsYaml && !effectiveError
  const currentPreview = effectiveMatchesYaml ? effectivePreview : null
  const isEffectiveCurrent = effectiveMatchesYaml && !effectiveLoading

  const catalogServices = servicesCatalog?.services ?? []
  const catalogKnownModels = servicesCatalog?.models ?? []
  const platformKeys = useMemo(() => platform?.models.map(model => model.key) ?? [], [platform])
  // The YAML editor does not send drafts for preview. Match its literal keys locally while typing.
  const ignoredLimits = !hasUnsavedModels ? status?.models.ignoredPlatformContextLimits
    : effectiveMatchesYaml ? effectivePreview?.ignoredPlatformContextLimits
    : modelsOutline.ok && modelsOutline.platformContextLimits
      ? [...modelsOutline.platformContextLimits.keys()].filter(key => !platformKeys.includes(key)) : undefined
  const reservedProviders = platformKeys.map(key => key.split('/')[0])
  const allEntryKeys = [...(modelsOutline.ok ? modelsOutline.allEntryKeys : []), ...reservedProviders]
  const existingServiceIds = useMemo(() => {
    if (!modelsOutline.ok) return []
    const ids = new Set<string>()
    for (const pKey of modelsOutline.providerOrder) {
      const raw = modelsOutline.providers[pKey]
      if (raw?.service) ids.add(raw.service)
      const eff = currentPreview?.providers[pKey]
      if (eff?.kind === 'concrete' && eff.service) ids.add(eff.service)
    }
    return [...ids]
  }, [currentPreview, modelsOutline])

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
    const next = addProviderToYaml(rawModelsYamlRef.current, input)
    updateModelsYaml(next)
    confirmKeys(targetConnection(inspectModelsYaml(next, hasPlatform), { providerKey: input.providerKey }))
    setAddProviderOpen(false)
  }

  const replaceKeyDialog = () => {
    const target = replaceKeyTarget
    const connection = target && targetConnection(modelsOutline, target)
    if (!target || !connection || !modelsOutline.ok) return null
    const provider = modelsOutline.providers[target.providerKey]
    const saved = targetConnection(savedOutline, target)
    const plan = keyReplacementPlan(connection, saved, savedAddresses)
    const eff = currentPreview?.providers[target.providerKey]
    const leaf = target.modelId === undefined ? null : currentPreview?.models.find((model) => model.key === targetId(target))
    return (
      <ReplaceKeyDialog
        key={targetId(target)}
        target={target}
        connection={connection}
        resolved={eff?.kind !== 'concrete' ? null : { service: leaf ? leaf.service : eff.service, baseUrl: leaf ? leaf.baseUrl : eff.baseUrl, providerType: eff.providerType }}
        draft={rawModelsYaml}
        services={catalogServices}
        hasOtherKeys={otherKeys(modelsOutline, target.providerKey).length > 0}
        siteEditable={target.modelId === undefined && !plan.draftOnly && provider.providerEditability.editable && provider.fieldEditability.service?.editable !== false}
        inPlace={plan.inPlace}
        canSeparate={canWriteKeyInYaml(rawModelsYaml, target)
          && (plan.draftOnly || !saved || savedModelsYaml === null || canWriteKeyInYaml(savedModelsYaml, target))}
        keysStay={stays}
        onSave={(replacement) => replaceKey(target, replacement)}
        onOpenSettings={() => {
          setReplaceKeyTarget(null)
          setProviderSettingsKey(target.providerKey)
        }}
        onOpenYaml={() => {
          setReplaceKeyTarget(null)
          setProviderSettingsKey(null)
          setSelectedModelKey(null)
          setModelsView('yaml')
        }}
        onClose={() => setReplaceKeyTarget(null)}
      />
    )
  }

  const saveFromNotice = async () => {
    // The error shows beside Save on the Models page.
    if (await saveModels() === 'failed') navigate?.('models')
  }

  const modelsUnsaved = hasUnsavedModels && (!forced || !modelsSaveResult) && (
    <span data-models-unsaved className="inline-flex items-center gap-1.5 text-fw-small text-fw-text-muted">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-fw-warning" />{t('setup.models.unsaved')}
    </span>
  )
  // Management keeps Cancel and Save at the bottom right of the page, the draft state at the left.
  const modelsSave = !forced ? (
    <SaveBar dirty={hasUnsavedModels} saving={savingModels}
      onSave={() => { restoreModelsBarFocusRef.current = true; void saveModels() }}
      onCancel={() => { restoreModelsBarFocusRef.current = true; if (savedModelsYaml !== null) updateModelsYaml(savedModelsYaml) }}
      saveLabel={t('setup.models.save')} className={`border-fw-border ${modelsYamlShown ? '' : 'max-w-5xl'}`}
      status={modelsUnsaved || modelsSaveResult ? <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{modelsUnsaved}<SaveFeedback section="models" result={modelsSaveResult} /></div> : null} />
  ) : (
    <div className="mt-4 flex shrink-0 flex-wrap items-center gap-3">
      <button
        disabled={savingModels}
        onClick={() => void saveModels()}
        className="shrink-0 rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:opacity-60"
      >
        {savingModels ? t('setup.models.saving') : forced ? t('setup.models.saveAndContinue') : t('setup.models.save')}
      </button>
      <div className="contents">
        {modelsUnsaved}
        <SaveFeedback section="models" result={modelsSaveResult} />
      </div>
    </div>
  )

  // Default model and aliases: one card, shown by the platform view and by Overview.
  const keysCard = modelsOutline.ok ? (
    <ModelKeysCard
      outline={modelsOutline}
      platformKeys={platformKeys}
      preview={effectiveState}
      yaml={rawModelsYaml}
      onChangeDefault={(field, value) => updateModelsYaml(setSessionDefaultInYaml(rawModelsYamlRef.current, field, value))}
      onChangeAdvisorModel={(modelKey) => updateModelsYaml(setAliasInYaml(rawModelsYamlRef.current, 'advisor', modelKey))}
      onSetAlias={(aliasKey, targetKey) => updateModelsYaml(setAliasInYaml(rawModelsYamlRef.current, aliasKey, targetKey))}
      onRemoveAlias={(aliasKey) => updateModelsYaml(setAliasInYaml(rawModelsYamlRef.current, aliasKey, null))}
    />
  ) : null

  const modelsBody = (
    <div className={modelsYamlShown && !forced ? 'foxwarm-setup-editor-section' : forced ? 'mx-auto flex w-full max-w-5xl flex-col' : 'flex w-full max-w-5xl flex-col'}>
      <div className={`flex shrink-0 flex-wrap items-start gap-3 ${forced ? 'justify-end' : 'justify-between'}`}>
        {!forced && <div className="min-w-0">
          {platform && <SegmentedControl
            label={t('platformModels.sourceLabel')}
            value={showOwnModels ? 'own' : 'platform'}
            onChange={writeModelsSource}
            attribute="data-models-source"
            className="mb-2"
            options={[{ value: 'platform', label: t('platformModels.title') }, { value: 'own', label: t('platformModels.ownTitle') }]}
          />}
          {/* The section header already says what the page holds; own models without a platform need no second line. */}
          {(!showOwnModels || platform || modelsView !== 'overview') && <p className="mt-1 text-fw-ui text-fw-text">{!showOwnModels
            ? t('platformModels.subtitle')
            : modelsView === 'overview'
              ? t('platformModels.ownSubtitle')
              : t('setup.models.subtitleYaml')}</p>}
          {!!ignoredLimits?.length && <p data-ignored-context-limits role="note" className="mt-2 text-sm text-fw-warning">{t('platformModels.ignoredContext', { names: ignoredLimits.join(', ') })}</p>}
          {showOwnModels && platformCollisions.length > 0 && <p data-platform-collisions role="note" className="mt-2 text-sm text-fw-warning">{t('platformModels.collisions', { names: platformCollisions.join(', ') })}</p>}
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
          {/* Overview and YAML are two views of the tenant's own models file. */}
          {showOwnModels && <SegmentedControl
            label={t('setup.models.viewGroupLabel')}
            value={modelsView}
            size="compact"
            attribute="data-models-view"
            onChange={(view) => {
              setModelsView(view)
              setModelsSaveResult(null)
            }}
            options={[{ value: 'overview', label: t('setup.models.viewOverview') }, { value: 'yaml', label: t('setup.models.viewYaml') }]}
          />}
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
            createSecret={createSecret}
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
      ) : platform && !showOwnModels ? (
        <div onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'models')}>
          <PlatformModelsSection
            usage={platform}
            limits={modelsOutline.ok ? modelsOutline.platformContextLimits : null}
            onOpenYaml={() => { writeModelsSource('own'); setModelsView('yaml') }}
            onLimitChange={(key, value) => updateModelsYaml(setPlatformContextLimitInYaml(rawModelsYamlRef.current, key, value))}
          />
          {keysCard && <div className="mt-4">{keysCard}</div>}
        </div>
      ) : (
        modelsView === 'overview' && (
          <div onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'models')}>
            <ModelsOverview
              outline={modelsOutline}
              effective={effectivePreview}
              effectiveMatchesYaml={effectiveMatchesYaml}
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
              onReplaceKey={(providerKey) => setReplaceKeyTarget({ providerKey })}
              keyMoved={(providerKey) => keyMoved({ providerKey })}
              onKeepKey={(providerKey) => keepKey({ providerKey })}
              attention={attention}
              onAttentionHandled={handleAttentionHandled}
              onSelectModel={(leafKey) => setSelectedModelKey(leafKey)}
              onRemoveModel={(pKey, modelId) =>
                updateModelsYaml(removeModelFromProviderInYaml(rawModelsYamlRef.current, pKey, modelId))
              }
              keysCard={keysCard}
              platformModels={!!platform && platform.budgetUsd > 0 && platform.spentUsd < platform.budgetUsd}
              onApplyCleanup={handleApplyCleanup}
              onRemovePricingNote={handleRemovePricingNote}
            />
          </div>
        )
      )}

      <div className={`${modelsYamlShown ? '' : 'hidden'} mt-4 min-h-72 ${forced ? 'h-[60vh]' : 'flex-1'}`} onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'models')}>
        <SimpleCodeEditor
          value={rawModelsYaml}
          onChange={(next) => {
            if (forced) firstRunYamlEditedRef.current = true
            updateModelsYaml(next)
          }}
          language="yaml"
          height="100%"
          modelUri={platform ? HOSTED_MODELS_YAML_MODEL_URI : MODELS_YAML_MODEL_URI}
          focusRequest={modelsEditorFocusRequest}
          revealRequest={modelsErrorAt}
          ariaLabel={t('setup.models.yamlEditor')}
        />
      </div>

      {forced && modelsView === 'yaml' && modelsSave}

      {defaultModelConfirm}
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
          rawProvider={modelsOutline.ok ? modelsOutline.providers[selectedLeaf.providerKey] : undefined}
          connection={modelsOutline.ok ? modelsOutline.modelConnections[selectedLeaf.key] : undefined}
          asOf={effectivePreview?.asOf || servicesCatalog?.asOf || ''}
          services={catalogServices}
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
          keysStay={stays}
          createSecret={createSecret}
          onApplyConnection={(patch, fallbackNotice, keyConfirmed) => {
            if (fallbackNotice) setSecretNotice(fallbackNotice)
            const next = setModelConnectionInYaml(rawModelsYamlRef.current, selectedLeaf.providerKey, selectedLeaf.modelId, patch)
            updateModelsYaml(next)
            // The form asks about the key only: keys in headers still wait for an answer.
            const connection = keyConfirmed
              ? targetConnection(inspectModelsYaml(next, hasPlatform), { providerKey: selectedLeaf.providerKey, modelId: selectedLeaf.modelId }) : null
            confirmKeys(connection && { ...connection, extraHeaders: undefined })
          }}
          onReplaceKey={() => setReplaceKeyTarget({ providerKey: selectedLeaf.providerKey, modelId: selectedLeaf.modelId })}
          keyMoved={keyMoved({ providerKey: selectedLeaf.providerKey, modelId: selectedLeaf.modelId })}
          onKeepKey={() => keepKey({ providerKey: selectedLeaf.providerKey, modelId: selectedLeaf.modelId })}
          covered={replaceKeyTarget !== null}
          onOpenYaml={() => setModelsView('yaml')}
          onClose={() => setSelectedModelKey(null)}
        />
      )}

      {addProviderOpen && (
        <AddProviderDialog
          mode="modal"
          createSecret={createSecret}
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
          createSecret={createSecret}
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
          keyMoved={keyMoved({ providerKey: addModelsProviderKey })}
          onKeepKey={() => keepKey({ providerKey: addModelsProviderKey })}
          onClose={() => setAddModelsProviderKey(null)}
        />
      )}

      {providerSettingsKey && modelsOutline.ok && modelsOutline.providers[providerSettingsKey] && (
        <ProviderSettingsDialog
          providerKey={providerSettingsKey}
          rawProvider={modelsOutline.providers[providerSettingsKey]}
          effectiveProviderType={
            currentPreview?.providers[providerSettingsKey]?.kind === 'concrete'
              ? currentPreview.providers[providerSettingsKey].providerType
              : undefined
          }
          effectiveServiceId={
            currentPreview?.providers[providerSettingsKey]?.kind === 'concrete'
              ? currentPreview.providers[providerSettingsKey].service
              : undefined
          }
          services={catalogServices}
          catalogLoaded={servicesCatalogLoaded}
          otherKeys={otherKeys(modelsOutline, providerSettingsKey)}
          keysStay={stays}
          createSecret={createSecret}
          onApply={(patch, fallbackNotice, confirmed) => {
            if (fallbackNotice) setSecretNotice(fallbackNotice)
            const next = updateProviderSettingsInYaml(rawModelsYamlRef.current, providerSettingsKey, patch)
            updateModelsYaml(next)
            const outline = inspectModelsYaml(next, hasPlatform)
            const connection = targetConnection(outline, { providerKey: providerSettingsKey })
            if (connection) confirmKeys(
              confirmed.key ? { ...connection, extraHeaders: undefined } : null,
              ...(confirmed.others ? otherKeys(outline, providerSettingsKey).map((keys) => ({ ...connection, apiKey: undefined, extraHeaders: undefined, ...keys })) : []),
            )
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
          onReplaceKey={() => setReplaceKeyTarget({ providerKey: providerSettingsKey })}
          covered={replaceKeyTarget !== null}
          onClose={() => setProviderSettingsKey(null)}
        />
      )}

      {replaceKeyDialog()}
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
          <p className="mt-2 text-sm text-fw-text">{t(catalogServices.some(service => service.id === CHATGPT_SERVICE) ? 'setup.chatgpt.firstRunSubtitle' : 'setup.firstRun.subtitle')}</p>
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
  const channels = !status ? loadState : <>
    {statusError}
    <ChannelsPanel channels={status.channels} sharedAccess={status.sharedChannelAccess} rawYaml={status.config.rawYaml ?? ''}
      dirty={configDirty} saving={savingConfig} save={saveChannel}
      callback={status.capabilities?.weworkCallback === true}
      unavailable={status.capabilities?.managedChannels === false
        ? status.capabilities.externalChannelMessage || t('management.channels.unavailable') : undefined}
      openFile={simple ? undefined : () => navigate?.('config')} simple={simple} refresh={refreshAction('channels')} />
  </>

  const config = !status ? loadState : <div className="foxwarm-setup-editor-section">
    <ManagementSectionActions>{refreshAction('config')}</ManagementSectionActions>
    {statusError}
    <p className="shrink-0 text-sm text-fw-text">{t('management.config.description')}</p>
    <div className="mt-4 min-h-72 flex-1" onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'config')}>
      <SimpleCodeEditor value={configYaml} onChange={updateConfigYaml} revealRequest={configErrorAt} language="yaml" height="100%" modelUri={status.capabilities?.localRuntimes === false ? HOSTED_APP_CONFIG_YAML_MODEL_URI : APP_CONFIG_YAML_MODEL_URI} ariaLabel={t('management.config.editor')} />
    </div>
    {configSaveResult?.restart && status.restart ? <div data-config-restart className="mt-4 shrink-0 rounded-fw-md border border-fw-border bg-fw-surface p-3"><RestartSteps guide={status.restart} /></div> : null}
    <SaveBar className="mt-4 shrink-0" dirty={configDirty} saving={savingConfig} saveLabel={t('management.config.save')} onSave={() => void saveConfig()}
      onCancel={() => resetConfig(status.config)}
      status={configSaveResult ? <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <SaveFeedback section="config" result={configSaveResult} />
        {configSaveResult.conflict && <button type="button" data-config-reload disabled={savingConfig} onClick={() => void reloadConfig()} className="fw-button fw-button-compact">{t('sequence.reload')}</button>}
      </div> : undefined} />
    {configConfirmDialog}
  </div>

  const modelsReady = !!status && (platform !== undefined || !!platformFailed)
  // Each section scrolls on its own; editors fill the section's height.
  const sectionClass = 'min-h-0 flex-1 overflow-y-auto p-4 md:p-5'
  const fillClass = `${sectionClass} flex flex-col`
  const renderSection = (section: SetupSectionId) => {
    switch (section) {
      case 'models':
        return <section ref={modelsSectionRef} id="setup-panel-models" data-setup-section="models" className="flex min-h-0 flex-1 flex-col">
          <div data-models-scroll className={`${fillClass} [scrollbar-gutter:stable]`}>
            {statusError}
            {platformFailed && !platform && <div role="alert" className="mb-6 w-full max-w-5xl shrink-0 rounded-lg border border-fw-danger-border bg-fw-danger-surface p-3 text-sm text-fw-danger">{t('platformModels.loadFailed')}</div>}
            {/* Wait for the platform answer too, so a hosted tenant doesn't see its own models flash first. */}
            {modelsReady ? modelsBody : loadState}
          </div>
          {/* Both views share the same draft. The platform view shows Save after an edit. */}
          {modelsReady && (showOwnModels || hasUnsavedModels || savingModels || modelsSaveResult) && <footer ref={modelsSaveBarRef} tabIndex={-1} data-models-save-bar className="shrink-0 overflow-hidden bg-fw-canvas px-4 outline-none [scrollbar-gutter:stable] md:px-5">
            {modelsSave}
          </footer>}
        </section>
      case 'channels':
        return <section data-setup-section="channels" className={sectionClass}>{channels}</section>
      case 'config':
        return <section id="setup-panel-config" data-setup-section="config" className={fillClass}>{config}</section>
      case 'authorization':
        return <section id="setup-panel-authorization" data-setup-section="authorization" className={fillClass}>
          <ManagementSectionActions>
            <SegmentedControl label={t('approvals.rules.view')} size="compact" attribute="data-authorization-view" value={authorizationView} onChange={view => { setAuthorizationView(view); setApprovalRule(null) }}
              options={[{ value: 'policy', label: t('approvals.rules.policy') }, { value: 'rules', label: t('approvals.rules.list') }]} />
            {refreshAction('authorization')}
          </ManagementSectionActions>
          <div className={authorizationView === 'policy' ? 'contents' : 'hidden'}>
            <ToolAuthorizationPanel active={authorizationActive && authorizationView === 'policy'} refreshRequest={panelRefresh.authorization || 0} nodeId={authorizationNode} />
          </div>
          {authorizationActive && authorizationView === 'rules' && <ApprovalRulesList refreshRequest={panelRefresh.authorization || 0} target={approvalRule} />}
        </section>
      case 'mcp':
        return <section id="setup-panel-mcp" data-setup-section="mcp" className={sectionClass}>
          <div className="w-full max-w-5xl"><McpServersPanel refreshRequest={panelRefresh.mcp} onFailures={onMcpFailures} headerActions={refreshAction('mcp')} /></div>
        </section>
      case 'secrets':
        return <section id="setup-panel-secrets" data-setup-section="secrets" className={sectionClass}>
          <div className="w-full max-w-5xl"><SecretsPanel refreshRequest={panelRefresh.secrets} headerActions={refreshAction('secrets')} /></div>
        </section>
      case 'members':
        if (members === undefined) return <SetupLoadState error={null} onRetry={() => {}} />
        if (!members) return <p className="p-5 text-sm text-fw-text-muted">{t('management.members.unavailable')}</p>
        return <section id="setup-panel-members" data-setup-section="members" className={sectionClass}>
          <div className="w-full max-w-5xl"><MembersPanel headerActions={refreshAction('members')} refreshRequest={panelRefresh.members || 0} /></div>
        </section>
      case 'connections':
        if (connections === undefined) return <SetupLoadState error={connectionsFailed ? t('connections.loadFailed') : null} onRetry={() => retryConnections?.()} />
        if (!connections) return <p className="p-5 text-fw-control text-fw-text-muted">{t('management.connections.unavailable')}</p>
        return <section id="setup-panel-connections" data-setup-section="connections" className={sectionClass}>
          <div className="w-full max-w-5xl"><ConnectionsPanel headerActions={refreshAction('connections')} refreshRequest={panelRefresh.connections || 0} /></div>
        </section>
      case 'transfers':
        return <section id="setup-panel-transfers" data-setup-section="transfers" className={sectionClass}>
          <ManagementSectionActions>{transferCapability && refreshAction('transfers')}</ManagementSectionActions>
          <div className="w-full max-w-5xl">{transferCapability ? <AgentTransfersPanel active={isActive('transfers')} capability={transferCapability} refreshRequest={panelRefresh.transfers || 0} /> : status ? <p className="text-sm text-fw-text-muted">{t('management.transfers.unavailable')}</p> : loadState}</div>
        </section>
      case 'notifications':
        return <section id="setup-panel-notifications" data-setup-section="notifications" className={sectionClass}><div className="w-full max-w-[760px]"><NotificationSettings /></div></section>
      case 'appearance':
        return <section id="setup-panel-appearance" data-setup-section="appearance" className={sectionClass}>
          <div className="w-full max-w-[760px] space-y-7">
            {!simple && webUiSettings && onBrandingSaved && <WebUiBrandingSettings value={webUiSettings} onSaved={onBrandingSaved} />}
            <InterfaceModeSettings />
            <SpaceTimeZoneSettings />
            {appearanceActive && <section>
              <h2 className="mb-3 text-fw-ui font-semibold text-fw-text-strong">{t('appearance.thisDevice')}</h2>
              <LanguageSettings />
              <ThemeManager />
              <FoxLoaderPreview />
            </section>}
          </div>
        </section>
    }
  }

  return <>
    {targets.map(target => target.render(<div className="foxwarm-setup-root flex h-full min-h-0 flex-col bg-fw-canvas">{renderSection(target.section)}</div>))}
    {draftNotice && (
      <NoticeToast data-models-draft-notice onClose={() => setDraftNotice(false)}>
        <span className="min-w-0">{t('setup.models.leftUnsaved')}</span>
        <button type="button" data-models-draft-notice-save disabled={savingModels} onClick={() => void saveFromNotice()} className={noticeActionClass}>{savingModels ? t('common.saving') : t('common.save')}</button>
        <button type="button" data-models-draft-notice-back onClick={() => navigate?.('models')} className={noticeActionClass}>{t('common.back')}</button>
      </NoticeToast>
    )}
  </>
}
