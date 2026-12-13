import MobilePageHeader from './MobilePageHeader'
import ContextMenu from './ContextMenu'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Bell, Bot, CheckCircle2, KeyRound, Palette, Plug, RefreshCw, Settings, ShieldCheck, SlidersHorizontal, Users, XCircle } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { buildModelSetupYaml, defaultModelsYaml, formFromPreset, readModelSetupForm, validateModelSetupForm, type ModelSetupForm } from '../setupModels'
import ModelSetupFormPanel from './ModelSetupFormPanel'
import { FoxwarmMark } from './FoxwarmMark'
import { refreshModelOptions } from '../modelOptionsLoader'
import { APP_CONFIG_YAML_MODEL_URI, HOSTED_APP_CONFIG_YAML_MODEL_URI, MODELS_YAML_MODEL_URI } from '../yamlDocumentUris'
import ContentHeader from './ContentHeader'
import { useWorkbenchTabHeader } from './WorkbenchTabHeader'
import SimpleCodeEditor from './SimpleCodeEditor'
import ThemeManager from './ThemeManager'
import LanguageSettings from './LanguageSettings'
import FoxLoaderPreview from './FoxLoaderPreview'
import NotificationSettings from './NotificationSettings'
import SecretsPanel from './SecretsPanel'
import ToolAuthorizationPanel from './ToolAuthorizationPanel'
import McpServersPanel from './McpServersPanel'
import WebUiBrandingSettings, { type WebUiBrandingSettingsValue } from './WebUiBrandingSettings'
import PlatformModelsSection from './PlatformModelsSection'
import { loadPlatformUsage, type PlatformUsage } from '../platformUsage'
import { useI18n } from '../i18n/react'
import SetupLoadState from './SetupLoadState'
import MembersPanel from './MembersPanel'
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
    details: string[]
    lastError?: string
  }>
  capabilities?: {
    claudeCode?: { available: boolean } | null
    managedChannels?: boolean
    externalChannelMessage?: string
  }
}

interface SetupViewProps {
  mobileHome?: boolean
  forced?: boolean
  onClose?: () => void
  onSetupChanged?: () => void
  /**
   * Receives each successful Models save receipt; a first-run save carries `firstSessionId`, and
   * `modeChoicePending` when the mode choice will create the first topic instead.
   */
  onModelsSaved?: (receipt: { firstSessionId?: unknown; modeChoicePending?: unknown }) => void
  /** First run only: show the Foxwarm mark above the title (a window frame's title row shows it instead). */
  showBrand?: boolean
  focusModelsRequest?: number
  /** Opens this Setup tab; a new nonce repeats the request. */
  tabRequest?: { tab: SetupTab; nonce: number } | null
  onFocusModelsRequestHandled?: (request: number) => void
  webUiSettings?: WebUiBrandingSettingsValue
  onInstanceNameChange?: (name: string) => Promise<void> | void
  onTabIconChange?: (tabIcon: string) => Promise<void> | void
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

function StatusPill({ ok, label }: { ok: boolean; label: string }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ${ok ? 'bg-fw-success-surface text-fw-success dark:bg-fw-success-surface-strong/40 dark:text-fw-success' : 'bg-fw-warning-surface text-fw-warning dark:bg-fw-warning-surface-strong/40 dark:text-fw-warning'}`}>
      {ok ? <CheckCircle2 className="h-3.5 w-3.5" /> : <XCircle className="h-3.5 w-3.5" />}
      {label}
    </span>
  )
}

type SaveResult = { kind: 'success' | 'error'; message: string }
export type SetupTab = 'appearance' | 'models' | 'config' | 'authorization' | 'mcp' | 'secrets' | 'notifications' | 'members'
type ModelsView = 'form' | 'yaml'
const SETUP_TABS: SetupTab[] = ['appearance', 'models', 'config', 'authorization', 'mcp', 'secrets', 'notifications', 'members']

/** Whether this space signs in through accounts (hosted), which makes Setup › Members available. */
async function loadAccountsEnabled(): Promise<boolean> {
  try {
    const response = await fetch(`${API_BASE_PATH}/auth/methods`, { cache: 'no-store' })
    if (!response.ok) return false
    const methods = await response.json()
    return typeof methods?.accountsUrl === 'string' && Array.isArray(methods.providers) && methods.providers.length > 0
  } catch {
    return false
  }
}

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

export default function SetupView({ mobileHome = false, forced = false, onClose, onSetupChanged, onModelsSaved, showBrand = true, focusModelsRequest = 0, tabRequest, onFocusModelsRequestHandled, webUiSettings, onInstanceNameChange, onTabIconChange }: SetupViewProps) {
  const tabHeader = useWorkbenchTabHeader()
  const { t } = useI18n()
  // First-run Setup exists to add a model, so it starts on Models; ordinary Setup starts on Appearance.
  const [activeTab, setActiveTab] = useState<SetupTab>(forced ? 'models' : 'appearance')
  // MCP loads on first open and then stays mounted, keeping an open form across tab switches.
  const [mcpOpened, setMcpOpened] = useState(false)
  useEffect(() => { if (activeTab === 'mcp') setMcpOpened(true) }, [activeTab])
  const [mobileOptions, setMobileOptions] = useState<HTMLElement | null>(null)
  const mobileOptionsRef = useRef<HTMLButtonElement>(null)

  const setupRootRef = useRef<HTMLDivElement | null>(null)
  const [verticalSections, setVerticalSections] = useState(false)
  useEffect(() => {
    const root = setupRootRef.current
    if (!root) return
    const sync = () => setVerticalSections(root.clientWidth >= 700)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(root)
    return () => observer.disconnect()
  }, [])
  const [modelsEditorFocusRequest, setModelsEditorFocusRequest] = useState(0)
  const [modelsFormFocusRequest, setModelsFormFocusRequest] = useState(0)
  const [modelsView, setModelsView] = useState<ModelsView>('form')
  const modelsViewRef = useRef<ModelsView>('form')
  modelsViewRef.current = modelsView
  const [status, setStatus] = useState<SetupStatus | null>(null)
  // Hosted platform models: undefined until loaded, null where the deployment has none.
  const [platform, setPlatform] = useState<PlatformUsage | null | undefined>(undefined)
  const [platformFailed, setPlatformFailed] = useState(false)
  const platformGenerationRef = useRef(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Authorization, MCP and Secrets load their own data; the Setup Refresh action reloads them too.
  const [panelRefreshRequest, setPanelRefreshRequest] = useState(0)
  const refreshSetup = () => {
    setPanelRefreshRequest((current) => current + 1)
    void loadStatus()
  }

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
  const modelsTabRef = useRef<HTMLButtonElement | null>(null)
  const configTabRef = useRef<HTMLButtonElement | null>(null)
  const appearanceTabRef = useRef<HTMLButtonElement | null>(null)
  const notificationsTabRef = useRef<HTMLButtonElement | null>(null)
  const secretsTabRef = useRef<HTMLButtonElement | null>(null)
  const authorizationTabRef = useRef<HTMLButtonElement | null>(null)
  const mcpTabRef = useRef<HTMLButtonElement | null>(null)
  const membersTabRef = useRef<HTMLButtonElement | null>(null)
  const [membersAvailable, setMembersAvailable] = useState(false)
  const setupTabs = membersAvailable ? SETUP_TABS : SETUP_TABS.filter(tab => tab !== 'members')
  useEffect(() => {
    if (forced) return
    let active = true
    void loadAccountsEnabled().then(enabled => { if (active) setMembersAvailable(enabled) })
    return () => { active = false }
  }, [forced])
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
  const modelsReading = useMemo(() => readModelSetupForm(rawModelsYaml), [rawModelsYaml])

  const modelConfigured = !!status?.models.exists
  // A tenant with usable platform models and no file of its own has nothing to configure.
  const modelsReady = !!status && (status.models.exists ? !status.models.hasPlaceholderSecrets : !!platform && platform.budgetUsd > 0)
  const platformCollisions = status?.models.platformNameCollisions ?? []
  const channelRows = useMemo(() => status?.channels || [], [status])
  const configTabStatus = useMemo(() => {
    const enabledChannels = channelRows.filter((channel) => channel.enabled)
    if (enabledChannels.length === 0) return null
    return enabledChannels.some((channel) => !channel.configured || !channel.running || !!channel.lastError)
      ? 'attention'
      : 'complete'
  }, [channelRows])

  const updateModelsYaml = (nextValue: string) => {
    if (rawModelsYamlRef.current === nextValue) return
    rawModelsYamlRef.current = nextValue
    modelsRevisionRef.current += 1
    setRawModelsYaml(nextValue)
    setModelsSaveResult(null)
  }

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
    if (clearSaveResults) {
      modelsSaveGenerationRef.current += 1
      configSaveGenerationRef.current += 1
      setSavingModels(false)
      setSavingConfig(false)
      setModelsSaveResult(null)
      setConfigSaveResult(null)
    }
    setLoading(true)
    setError(null)
    if (!forced) void loadPlatform()
    try {
      const res = await fetch(`${API_BASE_PATH}/setup/status`)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `Failed to load setup status (${res.status})`)
      if (loadGeneration !== loadGenerationRef.current) return
      setStatus(data)
      if (hydrateModels && modelsRevisionRef.current === expectedModelsRevision && typeof data?.models?.rawYaml === 'string' && data.models.rawYaml.trim()) {
        updateModelsYaml(data.models.rawYaml)
        // The form is only offered for files it can write back without losing anything.
        if (!readModelSetupForm(data.models.rawYaml).ok) setModelsView('yaml')
      }
      if (hydrateConfig && configRevisionRef.current === expectedConfigRevision) {
        if (typeof data?.config?.rawYaml === 'string') {
          updateConfigYaml(data.config.rawYaml.trim() ? data.config.rawYaml : DEFAULT_CONFIG_YAML)
        } else if (typeof data?.config?.channelsYaml === 'string') {
          updateConfigYaml(data.config.channelsYaml.trim() ? data.config.channelsYaml : DEFAULT_CONFIG_YAML)
        }
      }
    } catch (err) {
      if (loadGeneration === loadGenerationRef.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (loadGeneration === loadGenerationRef.current) setLoading(false)
    }
  }

  const loadPlatform = async () => {
    const generation = ++platformGenerationRef.current
    try {
      const usage = await loadPlatformUsage()
      if (generation !== platformGenerationRef.current) return
      setPlatform(usage)
      setPlatformFailed(false)
    } catch {
      if (generation === platformGenerationRef.current) setPlatformFailed(true)
    }
  }

  useEffect(() => {
    void loadStatus()
    // The editors mount once status arrives; start loading their support meanwhile.
    preloadYamlEditor()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (focusModelsRequest <= 0) return
    setActiveTab('models')
  }, [focusModelsRequest])

  useEffect(() => {
    if (forced) setActiveTab('models')
  }, [forced])

  useEffect(() => {
    if (tabRequest && !forced) setActiveTab(tabRequest.tab)
  }, [tabRequest?.tab, tabRequest?.nonce])

  useEffect(() => {
    // Wait for the saved configuration: it decides whether the form or the YAML editor receives focus.
    if (focusModelsRequest <= 0 || activeTab !== 'models' || !status) return
    // The owner clears this one-shot request after it is consumed, so a later remount or ordinary Setup activation cannot replay it.
    onFocusModelsRequestHandled?.(focusModelsRequest)
    if (modelsViewRef.current === 'form') setModelsFormFocusRequest((current) => current + 1)
    else setModelsEditorFocusRequest((current) => current + 1)
    requestAnimationFrame(() => modelsSectionRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
  }, [activeTab, focusModelsRequest, onFocusModelsRequestHandled, status])

  const activateTab = (tab: SetupTab, focus = false) => {
    setActiveTab(tab)
    if (focus) requestAnimationFrame(() => ({ models: modelsTabRef, config: configTabRef, authorization: authorizationTabRef, mcp: mcpTabRef, appearance: appearanceTabRef, secrets: secretsTabRef, notifications: notificationsTabRef, members: membersTabRef })[tab].current?.focus())
  }

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const currentIndex = setupTabs.indexOf(activeTab)
    const nextTab = event.key === 'Home'
      ? setupTabs[0]
      : event.key === 'End'
        ? setupTabs[setupTabs.length - 1]
        : setupTabs[(currentIndex + (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1) + setupTabs.length) % setupTabs.length]
    activateTab(nextTab, true)
  }

  const saveModels = async () => {
    if (savingModelsRef.current) return
    savingModelsRef.current = true
    const saveGeneration = ++modelsSaveGenerationRef.current
    const submittedRevision = modelsRevisionRef.current
    const submittedYaml = rawModelsYamlRef.current
    if (modelsViewRef.current === 'form') {
      const reading = readModelSetupForm(submittedYaml)
      const problem = reading.ok ? validateModelSetupForm(reading.form) : null
      if (problem) {
        savingModelsRef.current = false
        modelsSaveGenerationRef.current += 1
        setModelsSaveResult({ kind: 'error', message: problem })
        return
      }
    }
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
      onModelsSaved?.(data)
      if (saveGeneration !== modelsSaveGenerationRef.current) return
      const submissionIsCurrent = modelsRevisionRef.current === submittedRevision && rawModelsYamlRef.current === submittedYaml
      if (submissionIsCurrent) {
        const placeholders = Array.isArray(data.models?.placeholderProviders) ? data.models.placeholderProviders.filter((item: unknown): item is string => typeof item === 'string') : []
        setModelsSaveResult({
          kind: 'success',
          message: placeholders.length > 0
            ? `Models saved. Replace the placeholder API key for ${placeholders.join(', ')}.`
            : 'Models saved.',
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
        const message = data.notApplied?.length ? 'Saved. Some changes could not be applied.'
          : data.restartRequired?.length ? 'Saved. Restart to apply the remaining changes.'
          : startedChannels ? `Config saved. Active channels refreshed: ${startedChannels}.`
          : data.reload?.available === false ? 'Configuration saved. Some settings take effect after Foxwarm restarts.'
          : 'Config saved.'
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
    if (activeTab !== section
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
      setWeixinMessage('Scan the QR code with Weixin, then click Check login.')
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
        ? 'Channel config saved. Some changes could not be applied.'
        : 'Channel config saved and reloaded.'
      setWeixinMessage(data.connected
        ? `Connected as ${data.userId || 'Weixin user'}. ${channelSavedMessage}`
        : 'Login is not confirmed yet. Scan the QR code, then click Check login again.')
      if (data.connected) {
        await loadStatus()
        onSetupChanged?.()
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setWeixinBusy(false)
    }
  }

  const modelsBody = (
    <div className={modelsView === 'yaml' && !forced ? 'foxwarm-setup-editor-section' : 'flex flex-col'}>
      <div className={`flex shrink-0 flex-wrap items-start gap-3 ${forced ? 'justify-end' : 'justify-between'}`}>
        {!forced && <div className="min-w-0">
          <h2 className="text-base font-semibold text-fw-text-strong">{platform ? t('platformModels.ownTitle') : 'Model settings'}</h2>
          <p className="mt-1 text-sm text-fw-text">{modelsView === 'form'
            ? platform ? t('platformModels.ownSubtitle') : 'Connect the service that runs your models.'
            : 'Configure model providers, routing, and your default model in YAML.'}</p>
          {platformCollisions.length > 0 && <p data-platform-collisions role="note" className="mt-2 text-sm text-fw-warning">{t('platformModels.collisions', { names: platformCollisions.join(', ') })}</p>}
        </div>}
        <div role="group" aria-label="Model settings view" className="inline-flex shrink-0 rounded-lg border border-fw-border p-0.5 dark:border-fw-border">
          {(['form', 'yaml'] as const).map((view) => (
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
              {view === 'form' ? 'Form' : 'YAML'}
            </button>
          ))}
        </div>
      </div>

      {modelsView === 'form' && (
        <div className="mt-5" onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'models')}>
          {modelsReading.ok ? (
            <ModelSetupFormPanel
              form={modelsReading.form}
              focusRequest={modelsFormFocusRequest}
              onChange={(next: ModelSetupForm) => updateModelsYaml(buildModelSetupYaml(next))}
            />
          ) : (
            <div data-models-form-unavailable className="max-w-2xl rounded-lg border border-fw-border-muted bg-fw-surface-sunken/40 p-4 text-sm text-fw-text">
              <p>{modelsReading.reason === 'invalid'
                ? 'The YAML has an error, so the form can’t show it. Fix it in YAML.'
                : 'This configuration uses settings the form can’t show, such as comments, several providers, aliases, failover or other model options. Edit it in YAML so nothing is lost.'}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" onClick={() => setModelsView('yaml')} className="rounded-lg bg-fw-accent px-3 py-1.5 text-sm font-medium text-fw-accent-text hover:bg-fw-accent">Edit in YAML</button>
                {!modelConfigured && (
                  <button type="button" onClick={() => updateModelsYaml(buildModelSetupYaml(formFromPreset('openai')))} className="rounded-lg border border-fw-border px-3 py-1.5 text-sm font-medium text-fw-text hover:bg-fw-hover">Start over with the form</button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      <div className={`${modelsView === 'yaml' ? '' : 'hidden'} mt-4 min-h-72 ${forced ? 'h-[60vh]' : 'flex-1'}`} onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'models')}>
        <SimpleCodeEditor
          value={rawModelsYaml}
          onChange={updateModelsYaml}
          language="yaml"
          height="100%"
          modelUri={MODELS_YAML_MODEL_URI}
          focusRequest={modelsEditorFocusRequest}
          ariaLabel="Models YAML editor"
        />
      </div>

      <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2">
        <button disabled={savingModels || (modelsView === 'form' && !modelsReading.ok)} onClick={() => void saveModels()} className="rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:opacity-60">{savingModels ? 'Saving…' : forced ? 'Save and continue' : 'Save models'}</button>
        <SaveFeedback section="models" result={modelsSaveResult} />
      </div>
    </div>
  )

  // First run: only the Models step, on its own surface without the Setup rail.
  if (forced) {
    return (
      <div ref={setupRootRef} data-setup-first-run className="foxwarm-setup-root flex h-full min-h-0 flex-col overflow-y-auto bg-fw-canvas">
        <div className="mx-auto flex w-full max-w-2xl flex-col px-4 py-8 sm:px-6 md:py-12">
          {showBrand && (
            <div className="flex items-center gap-2 text-lg font-semibold text-fw-text-strong">
              <FoxwarmMark className="h-7 w-7 shrink-0" />
              <span>Foxwarm</span>
            </div>
          )}
          <h1 id="setup-first-run-title" className={`${showBrand ? 'mt-6' : ''} text-2xl font-semibold text-fw-text-strong`}>Connect a model</h1>
          <p className="mt-2 text-sm text-fw-text">Choose a service and add your API key. You can change this later in Setup.</p>
          {status && error && <div className="mt-4 rounded-xl border border-fw-danger-border bg-fw-danger-surface p-4 text-sm text-fw-danger">{error}</div>}
          <section ref={modelsSectionRef} id="setup-panel-models" aria-labelledby="setup-first-run-title" data-setup-section="models" className="mt-6 flex flex-col">
            {status ? modelsBody : <SetupLoadState error={loading ? null : error} onRetry={() => void loadStatus()} />}
          </section>
        </div>
      </div>
    )
  }

  return (
    <div ref={setupRootRef} className={`foxwarm-setup-root flex h-full min-h-0 flex-col bg-fw-canvas ${mobileHome ? 'mobile-page-root mobile-setup-page' : ''}`}>
      {mobileHome ? <MobilePageHeader title="Settings" actions={<button ref={mobileOptionsRef} type="button" className="mobile-header-circle" aria-label="Settings sections" aria-haspopup="menu" aria-expanded={!!mobileOptions} onClick={() => setMobileOptions(mobileOptionsRef.current)}><SlidersHorizontal size={20} /></button>} /> : (
      <ContentHeader
        icon={<Settings className="h-5 w-5" />}
        title="Foxwarm Setup"
        subtitle="Manage models, configuration, tool authorization, MCP servers, secrets, appearance and notifications."
        actions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={refreshSetup}
              className="inline-flex items-center gap-1 rounded-lg border border-fw-border px-3 py-1.5 text-sm font-medium text-fw-text hover:bg-fw-hover dark:border-fw-border dark:text-fw-text-strong dark:hover:bg-fw-hover"
            >
              <RefreshCw className="h-4 w-4" /> Refresh
            </button>
            {!tabHeader && onClose && (
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg bg-fw-text-strong px-3 py-1.5 text-sm font-medium text-fw-surface hover:bg-fw-text"
              >
                Close
              </button>
            )}
          </div>
        }
      />
      )}
      <ContextMenu open={!!mobileOptions} anchor={mobileOptions} preferredPlacement="bottom-end" onClose={() => {setMobileOptions(null);mobileOptionsRef.current?.focus({preventScroll:true})}} entries={[
        {key:'appearance',label:'Appearance',checked:activeTab==='appearance',selection:'radio',icon:<Palette size={16}/>,onSelect:()=>activateTab('appearance')},
        {key:'models',label:'Models',checked:activeTab==='models',selection:'radio',icon:<Bot size={16}/>,onSelect:()=>activateTab('models')},
        {key:'config',label:'Config',checked:activeTab==='config',selection:'radio',icon:<SlidersHorizontal size={16}/>,onSelect:()=>activateTab('config')},
        {key:'authorization',label:'Authorization',checked:activeTab==='authorization',selection:'radio',icon:<ShieldCheck size={16}/>,onSelect:()=>activateTab('authorization')},
        {key:'mcp',label:'MCP',checked:activeTab==='mcp',selection:'radio',icon:<Plug size={16}/>,onSelect:()=>activateTab('mcp')},
        {key:'secrets',label:'Secrets',checked:activeTab==='secrets',selection:'radio',icon:<KeyRound size={16}/>,onSelect:()=>activateTab('secrets')},
        {key:'notifications',label:'Notifications',checked:activeTab==='notifications',selection:'radio',icon:<Bell size={16}/>,onSelect:()=>activateTab('notifications')},
        ...(membersAvailable ? [{key:'members',label:t('members.tab'),checked:activeTab==='members',selection:'radio' as const,icon:<Users size={16}/>,onSelect:()=>activateTab('members')}] : []),
        {key:'sep',type:'separator'}, {key:'refresh',label:'Refresh',icon:<RefreshCw size={16}/>,onSelect:refreshSetup},
      ]} />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex min-h-0 w-full flex-1 flex-col">
          {/* Before the first status load, Models and Config show its progress or failure themselves. */}
          {status && error && <div className="mt-4 rounded-xl border border-fw-danger-border bg-fw-danger-surface p-4 text-sm text-fw-danger dark:border-fw-danger-border/60 dark:bg-fw-danger-surface-strong/30 dark:text-fw-danger">{error}</div>}

          <div className="foxwarm-setup-body flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="foxwarm-setup-navigation shrink-0 border-b border-fw-border px-2 pt-2 dark:border-fw-border-muted">
              <div role="tablist" aria-label="Setup sections" aria-orientation={verticalSections ? 'vertical' : 'horizontal'} className="foxwarm-setup-section-list flex gap-1">
                <button
                  ref={appearanceTabRef}
                  id="setup-tab-appearance"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'appearance'}
                  aria-controls="setup-panel-appearance"
                  tabIndex={activeTab === 'appearance' ? 0 : -1}
                  data-setup-tab="appearance"
                  onClick={() => activateTab('appearance')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'appearance' ? 'border-fw-accent-border text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}
                >
                  <Palette className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Appearance</span>
                </button>
                <button
                  ref={modelsTabRef}
                  id="setup-tab-models"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'models'}
                  aria-controls="setup-panel-models"
                  tabIndex={activeTab === 'models' ? 0 : -1}
                  data-setup-tab="models"
                  onClick={() => activateTab('models')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'models' ? 'border-fw-accent-border text-fw-accent dark:border-fw-accent-border dark:text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse'}`}
                >
                  <Bot className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Models</span>
                  {status && (modelsReady ? (
                    <CheckCircle2 data-setup-tab-status="complete" className="h-4 w-4 shrink-0 text-fw-success dark:text-fw-success" aria-hidden="true" />
                  ) : (
                    <XCircle data-setup-tab-status="attention" className="h-4 w-4 shrink-0 text-fw-warning dark:text-fw-warning" aria-hidden="true" />
                  ))}
                  {status && <span className="sr-only">{modelsReady ? 'Configured' : 'Needs attention'}</span>}
                </button>
                <button
                  ref={configTabRef}
                  id="setup-tab-config"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'config'}
                  aria-controls="setup-panel-config"
                  tabIndex={activeTab === 'config' ? 0 : -1}
                  data-setup-tab="config"
                  onClick={() => activateTab('config')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'config' ? 'border-fw-accent-border text-fw-accent dark:border-fw-accent-border dark:text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse'}`}
                >
                  <SlidersHorizontal className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Config</span>
                  {configTabStatus === 'complete' && <CheckCircle2 data-setup-tab-status="complete" className="h-4 w-4 shrink-0 text-fw-success dark:text-fw-success" aria-hidden="true" />}
                  {configTabStatus === 'attention' && <XCircle data-setup-tab-status="attention" className="h-4 w-4 shrink-0 text-fw-warning dark:text-fw-warning" aria-hidden="true" />}
                  {configTabStatus && <span className="sr-only">{configTabStatus === 'complete' ? 'Channels ready' : 'Channels need attention'}</span>}
                </button>
                <button
                  ref={authorizationTabRef}
                  id="setup-tab-authorization"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'authorization'}
                  aria-controls="setup-panel-authorization"
                  tabIndex={activeTab === 'authorization' ? 0 : -1}
                  data-setup-tab="authorization"
                  onClick={() => activateTab('authorization')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'authorization' ? 'border-fw-accent-border text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}
                >
                  <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Authorization</span>
                </button>
                <button
                  ref={mcpTabRef}
                  id="setup-tab-mcp"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'mcp'}
                  aria-controls="setup-panel-mcp"
                  tabIndex={activeTab === 'mcp' ? 0 : -1}
                  data-setup-tab="mcp"
                  onClick={() => activateTab('mcp')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'mcp' ? 'border-fw-accent-border text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}
                >
                  <Plug className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>MCP</span>
                </button>
                <button
                  ref={secretsTabRef}
                  id="setup-tab-secrets"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'secrets'}
                  aria-controls="setup-panel-secrets"
                  tabIndex={activeTab === 'secrets' ? 0 : -1}
                  data-setup-tab="secrets"
                  onClick={() => activateTab('secrets')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'secrets' ? 'border-fw-accent-border text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}
                >
                  <KeyRound className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Secrets</span>
                </button>
                <button
                  ref={notificationsTabRef}
                  id="setup-tab-notifications"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'notifications'}
                  aria-controls="setup-panel-notifications"
                  tabIndex={activeTab === 'notifications' ? 0 : -1}
                  data-setup-tab="notifications"
                  onClick={() => activateTab('notifications')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'notifications' ? 'border-fw-accent-border text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}
                >
                  <Bell className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Notifications</span>
                </button>
                {membersAvailable && <button
                  ref={membersTabRef}
                  id="setup-tab-members"
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'members'}
                  aria-controls="setup-panel-members"
                  tabIndex={activeTab === 'members' ? 0 : -1}
                  data-setup-tab="members"
                  onClick={() => activateTab('members')}
                  onKeyDown={handleTabKeyDown}
                  className={`inline-flex min-w-0 items-center gap-2 rounded-t-lg border-b-2 px-4 py-3 text-sm font-medium transition-colors ${activeTab === 'members' ? 'border-fw-accent-border text-fw-accent' : 'border-transparent text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}
                >
                  <Users className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{t('members.tab')}</span>
                </button>}
              </div>
            </div>

            <section id="setup-panel-appearance" role="tabpanel" aria-labelledby="setup-tab-appearance" data-setup-section="appearance" hidden={activeTab !== 'appearance'} className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
              <div className="mx-auto w-full max-w-5xl">
                <ThemeManager />
                <FoxLoaderPreview />
                <LanguageSettings />
                {webUiSettings && onInstanceNameChange && onTabIconChange && (
                  <WebUiBrandingSettings value={webUiSettings} onInstanceNameChange={onInstanceNameChange} onTabIconChange={onTabIconChange} />
                )}
              </div>
            </section>

            <section ref={modelsSectionRef} id="setup-panel-models" role="tabpanel" aria-labelledby="setup-tab-models" data-setup-section="models" hidden={activeTab !== 'models'} className={`${activeTab === 'models' ? 'flex' : 'hidden'} min-h-0 flex-1 flex-col overflow-y-auto scroll-mt-4 p-4 md:p-5`}>
              {platform && <PlatformModelsSection usage={platform} />}
              {platformFailed && !platform && <div role="alert" className="mb-6 shrink-0 rounded-lg border border-fw-danger-border bg-fw-danger-surface p-3 text-sm text-fw-danger">{t('platformModels.loadFailed')}</div>}
              {status ? modelsBody : <SetupLoadState error={loading ? null : error} onRetry={() => void loadStatus()} />}
            </section>

            <section id="setup-panel-mcp" role="tabpanel" aria-labelledby="setup-tab-mcp" data-setup-section="mcp" hidden={activeTab !== 'mcp'} className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
              <div className="mx-auto w-full max-w-5xl">
                {/* Mounted once opened, so an open form survives tab switches. */}
                {mcpOpened && <McpServersPanel refreshRequest={panelRefreshRequest} />}
              </div>
            </section>

            <section id="setup-panel-secrets" role="tabpanel" aria-labelledby="setup-tab-secrets" data-setup-section="secrets" hidden={activeTab !== 'secrets'} className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
              <div className="mx-auto w-full max-w-5xl">
                {activeTab === 'secrets' && <SecretsPanel refreshRequest={panelRefreshRequest} />}
              </div>
            </section>

            <section id="setup-panel-notifications" role="tabpanel" aria-labelledby="setup-tab-notifications" data-setup-section="notifications" hidden={activeTab !== 'notifications'} className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
              <div className="mx-auto w-full max-w-5xl">
                {activeTab === 'notifications' && <NotificationSettings />}
              </div>
            </section>

            {membersAvailable && <section id="setup-panel-members" role="tabpanel" aria-labelledby="setup-tab-members" data-setup-section="members" hidden={activeTab !== 'members'} className="min-h-0 flex-1 overflow-y-auto p-4 md:p-5">
              <div className="mx-auto w-full max-w-5xl">
                {activeTab === 'members' && <MembersPanel refreshRequest={panelRefreshRequest} />}
              </div>
            </section>}

            <section id="setup-panel-config" role="tabpanel" aria-labelledby="setup-tab-config" data-setup-section="config" hidden={activeTab !== 'config'} className={`${activeTab === 'config' ? 'flex' : 'hidden'} min-h-0 flex-1 flex-col overflow-y-auto p-4 md:p-5`}>
              {!status ? <SetupLoadState error={loading ? null : error} onRetry={() => void loadStatus()} /> : <>
              <div className="foxwarm-setup-editor-section">
                <div className="shrink-0">
                  <h2 className="text-base font-semibold text-fw-text-strong">App and channel settings</h2>
                  <p className="mt-1 text-sm text-fw-text">Manage Foxwarm and channel settings in YAML.</p>
                </div>

                <div className="mt-4 min-h-72 flex-1" onKeyDownCapture={(event) => handleEditorSaveShortcut(event, 'config')}>
                  <SimpleCodeEditor value={configYaml} onChange={updateConfigYaml} language="yaml" height="100%" modelUri={status?.capabilities?.claudeCode === null ? HOSTED_APP_CONFIG_YAML_MODEL_URI : APP_CONFIG_YAML_MODEL_URI} ariaLabel="Application config YAML editor" />
                </div>
                <div className="mt-4 flex shrink-0 flex-wrap items-center gap-2">
                  <button disabled={savingConfig} onClick={() => void saveConfig()} className="rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:opacity-60">{savingConfig ? 'Saving…' : 'Save config'}</button>
                  <SaveFeedback section="config" result={configSaveResult} />
                </div>
              </div>
              {channelRows.length > 0 && (
                <div className="mt-4 shrink-0 overflow-hidden rounded-lg border border-fw-border-muted">
                  {channelRows.map((channel) => (
                    <div key={channel.channelId} className="border-t border-fw-border-muted px-3 py-2 text-sm first:border-t-0 dark:border-fw-border-muted">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-fw-text-strong">{channel.channelId}</span>
                        <span className="text-fw-text-muted">{channel.type}</span>
                        <StatusPill ok={channel.running} label={channel.running ? 'Running' : 'Stopped'} />
                        <StatusPill ok={channel.configured} label={channel.configured ? 'Configured' : 'Needs setup'} />
                      </div>
                      {channel.lastError && <div className="mt-1 text-xs text-fw-danger dark:text-fw-danger">{channel.lastError}</div>}
                    </div>
                  ))}
                </div>
              )}

              {status?.capabilities?.managedChannels === false && (
                <p className="mt-6 shrink-0 border-t border-fw-border pt-5 text-sm text-fw-text dark:border-fw-border-muted">
                  {status.capabilities.externalChannelMessage || 'External chat channels are unavailable on this server.'}
                </p>
              )}
              {status?.capabilities?.managedChannels !== false && <details data-setup-config-last="weixin" className="mt-6 shrink-0 border-t border-fw-border pt-5 dark:border-fw-border-muted">
                <summary className="cursor-pointer select-none font-medium text-fw-text-strong">Connect Weixin</summary>
                <p className="mt-1 text-sm text-fw-text">Scan a QR code with Weixin to sign in.</p>
                <div className="mt-4 flex flex-wrap items-center gap-2">
                  <button disabled={weixinBusy} onClick={() => void startWeixinLogin()} className="rounded-lg bg-fw-accent px-4 py-2 text-sm font-medium text-fw-accent-text hover:bg-fw-accent disabled:opacity-60">{weixinBusy ? 'Working…' : 'Start Weixin login'}</button>
                  <button disabled={weixinBusy || !weixinSessionKey} onClick={() => void waitWeixinLogin()} className="rounded-lg border border-fw-border px-4 py-2 text-sm font-medium text-fw-text hover:bg-fw-hover disabled:opacity-60 dark:border-fw-border dark:text-fw-text-strong dark:hover:bg-fw-hover">Check login</button>
                </div>
                {weixinMessage && <div className="mt-3 text-sm text-fw-text">{weixinMessage}</div>}
                {weixinQrSrc && <img src={weixinQrSrc} alt="Weixin login QR code" className="mt-4 h-56 w-56 rounded-lg border border-fw-border bg-fw-surface object-contain p-2 dark:border-fw-border" />}
              </details>}
              </>}
            </section>

            <section id="setup-panel-authorization" role="tabpanel" aria-labelledby="setup-tab-authorization" data-setup-section="authorization" hidden={activeTab !== 'authorization'} className={`${activeTab === 'authorization' ? 'flex' : 'hidden'} min-h-0 flex-1 flex-col overflow-y-auto p-4 md:p-5`}>
              {/* Stays mounted like the other editors, so unsaved policy edits survive tab switches. */}
              <ToolAuthorizationPanel active={activeTab === 'authorization'} refreshRequest={panelRefreshRequest} />
            </section>

          </div>
        </div>
      </div>
    </div>
  )
}
