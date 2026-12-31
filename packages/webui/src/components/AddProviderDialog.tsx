import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Clipboard,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import {
  deleteSecret,
  defaultServiceSite,
  extractHostDisplay,
  formatTokenCount,
  isSecretReference,
  maskApiKey,
  MODEL_PROVIDER_TYPES,
  parsePastedInput,
  previewProviderYamlSnippet,
  replaceSecretValue,
  requiresApiKey,
  secretNameForProvider,
  secretReference,
  serviceAllProtocols,
  serviceBaseUrlForProtocol,
  serviceHomeId,
  serviceSites,
  STANDARD_CONTEXT_LIMIT,
  STANDARD_MAX_OUTPUT,
  suggestProviderKeyFromUrl,
  uniqueProviderKey,
  type AddProviderInput,
  type KnownModelRow,
  type CreateSecretResult,
  type KnownServiceRow,
  type ListedProviderModel,
  type RawProviderInfo,
} from '../setupModels'
import { checkProvider, keyRefused, type ProviderFailure } from '../providerFailure'
import { CHATGPT_SERVICE, useChatGptAccount } from '../chatGptAccount'
import MovedKeyNotice from './MovedKeyNotice'
import ProviderFailureText from './ProviderFailureText'
import SegmentedControl from './SegmentedControl'
import { ServiceMark } from './BrandMarks'
import { ChatGptBar, ChatGptModels, ChatGptOffer, ChatGptSignInPanel } from './ChatGptConnect'
import { modelFieldClass, ModelDialog, useModelFormatters } from './modelUiHelpers'
import { useConfirm } from './ConfirmDialog'
import Select from './Select'

type CandidateModel = {
  id: string
  name: string
  contextLimit?: number
  maxOutput?: number
  imageInput?: boolean
  declaredContextLimit?: number
  declaredMaxOutput?: number
  declaredImageInput?: boolean
  knownContextLimit?: number
  knownMaxOutput?: number
  knownImageInput?: boolean
  recommended: boolean
  deprecated: boolean
  isKnown: boolean
  fromList: boolean
  /** Typed in, and the service's model list (when it was read) doesn't include it. */
  notListed: boolean
}

interface AddProviderDialogProps {
  mode: 'modal' | 'inline'
  services: readonly KnownServiceRow[]
  knownModels: readonly KnownModelRow[]
  /** Every existing top-level key under providers/models (concrete, alias, virtual). */
  allEntryKeys: readonly string[]
  existingServiceIds: readonly string[]
  /** When set, skips service picking and only adds models to this existing provider. */
  existingProvider?: {
    key: string
    raw: RawProviderInfo
    resolvedServiceDeclared?: string | null
    resolvedBaseUrl?: string | null
    resolvedProviderType?: string
  } | null
  busy?: boolean
  onAddProvider?: (input: AddProviderInput, secretFallbackNotice?: string) => void | Promise<void>
  onAddModels?: (
    providerKey: string,
    models: Array<string | { id: string; contextLimit?: number; maxOutput?: number; imageInput?: boolean }>
  ) => void
  createSecret: (baseName: string, value: string) => Promise<CreateSecretResult>
  /** The existing provider's draft has a new address and still an old key: don't list with it yet. */
  keyMoved?: boolean
  onKeepKey?: () => void
  onClose?: () => void
}

const VALID_PROVIDER_KEY = /^[A-Za-z0-9._-]+$/

export default function AddProviderDialog({
  mode,
  services: allServices,
  knownModels,
  allEntryKeys,
  existingServiceIds,
  existingProvider = null,
  busy = false,
  onAddProvider,
  onAddModels,
  createSecret,
  keyMoved = false,
  onKeepKey,
  onClose,
}: AddProviderDialogProps) {
  const { t, locale } = useI18n()
  const { protocolLabel } = useModelFormatters()

  // ChatGPT signs in instead of taking a key, so it isn't one of the services below.
  const services = useMemo(() => allServices.filter((service) => service.id !== CHATGPT_SERVICE), [allServices])
  const chatGpt = allServices.find((service) => service.id === CHATGPT_SERVICE)
  const offerChatGpt = Boolean(chatGpt) && !existingProvider && !existingServiceIds.includes(CHATGPT_SERVICE)
  const existingChatGpt = (existingProvider?.resolvedServiceDeclared ?? existingProvider?.raw.service) === CHATGPT_SERVICE
  const account = useChatGptAccount(offerChatGpt || existingChatGpt)
  const [planOpen, setPlanOpen] = useState(false)
  // A sign-in that a reload interrupted, or one started from the offer, continues to the models.
  useEffect(() => { if (account.signingIn) setPlanOpen(true) }, [account.signingIn])
  const closePlan = () => { if (account.signingIn) account.cancel(); setPlanOpen(false) }

  const isAddModelsMode = Boolean(existingProvider)
  const [step, setStep] = useState<'pick' | 'connect'>(isAddModelsMode ? 'connect' : 'pick')
  const [searchOrPaste, setSearchOrPaste] = useState('')
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(
    existingProvider?.resolvedServiceDeclared ?? existingProvider?.raw.service ?? null
  )
  const [isCustomService, setIsCustomService] = useState(
    Boolean(existingProvider && !(existingProvider.resolvedServiceDeclared ?? existingProvider.raw.service))
  )
  const [providerKey, setProviderKey] = useState(existingProvider?.key ?? '')
  const [providerType, setProviderType] = useState(
    existingProvider?.resolvedProviderType || existingProvider?.raw.providerType || 'openai-completions'
  )
  const [baseUrl, setBaseUrl] = useState(
    existingProvider?.resolvedBaseUrl || existingProvider?.raw.baseUrl || ''
  )
  const [apiKey, setApiKey] = useState(existingProvider?.raw.apiKey ?? '')
  const [showKey, setShowKey] = useState(false)
  // Default on whenever a key is entered, including for local services (Q7).
  const [saveAsSecret, setSaveAsSecret] = useState(true)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [showYaml, setShowYaml] = useState(false)
  // The address the entered key was given for or sent to; editing that address clears the key.
  const keyAddressRef = useRef('')
  // The secret this dialog already stored, so a save that is tried again updates it.
  const storedSecretRef = useRef<{ provider: string; name: string } | null>(null)

  const [listing, setListing] = useState(false)
  const [listError, setListError] = useState<ProviderFailure | null>(null)
  const [listedModels, setListedModels] = useState<ListedProviderModel[] | null>(null)
  const [selectedModelIds, setSelectedModelIds] = useState<string[]>([])
  const [customAddedModels, setCustomAddedModels] = useState<string[]>([])
  const customAddedRef = useRef(customAddedModels)
  customAddedRef.current = customAddedModels
  const [modelTab, setModelTab] = useState<'recommended' | 'all'>('recommended')
  const [modelFilter, setModelFilter] = useState('')
  const [defaultModelId, setDefaultModelId] = useState('')
  // A service starts with recommended models ticked; only the user's own choice is worth asking about.
  const [pickedModels, setPickedModels] = useState(false)
  const [validationError, setValidationError] = useState<{ message: string; detail?: string } | null>(null)
  // The service refused the key on save; the user may still save it.
  const [refused, setRefused] = useState<ProviderFailure | null>(null)
  const [checkingKey, setCheckingKey] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const autoListRef = useRef<string>('')
  const listAbortRef = useRef<AbortController | null>(null)
  const listGenRef = useRef(0)

  const selectedService = useMemo(
    () => (selectedServiceId ? services.find((s) => s.id === selectedServiceId) ?? null : null),
    [selectedServiceId, services]
  )

  const invalidateListing = () => {
    listGenRef.current += 1
    listAbortRef.current?.abort()
    listAbortRef.current = null
    setListing(false)
    setListError(null)
    setListedModels(null)
    setRefused(null)
  }

  // Closing the dialog drops a save that hasn't finished: no key is stored and nothing is added.
  const saveAbortRef = useRef<AbortController | null>(null)
  useEffect(() => {
    return () => {
      listAbortRef.current?.abort()
      saveAbortRef.current?.abort()
    }
  }, [])

  const detected = useMemo(() => parsePastedInput(searchOrPaste, services), [searchOrPaste, services])
  const maskedSearchDisplay = useMemo(() => {
    if (detected?.kind === 'service-key' || detected?.kind === 'key-choice') return maskApiKey(detected.apiKey).text
    if (detected?.kind === 'url' && detected.apiKey) {
      return searchOrPaste.replace(detected.apiKey, maskApiKey(detected.apiKey).text).replace(/\r?\n/g, ' ')
    }
    if (detected?.kind === 'env-ambiguous') {
      let masked = searchOrPaste
      for (const choice of detected.choices) {
        if (choice.apiKey) {
          masked = masked.replace(choice.apiKey, maskApiKey(choice.apiKey).text)
        }
      }
      return masked.replace(/\r?\n/g, ' ')
    }
    return searchOrPaste.replace(/\r?\n/g, ' ')
  }, [detected, searchOrPaste])

  const handleSearchOrPasteChange = (nextValue: string) => {
    if (detected?.kind === 'service-key' || detected?.kind === 'key-choice') {
      const currentMask = maskApiKey(detected.apiKey).text
      if (nextValue.startsWith(currentMask) && nextValue.length > currentMask.length) {
        setSearchOrPaste(detected.apiKey + nextValue.slice(currentMask.length))
        return
      }
      if (nextValue.length < currentMask.length) {
        setSearchOrPaste('')
        return
      }
    }
    setSearchOrPaste(nextValue)
  }

  const handleSearchPaste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData?.getData('text')
    if (pasted && /\r?\n/.test(pasted)) {
      // Preserve multi-line `.env` / `export` / `curl` pastes before single-line input strips newlines.
      event.preventDefault()
      setSearchOrPaste(pasted)
    }
  }

  const filteredServices = useMemo(() => {
    const q = searchOrPaste.trim().toLowerCase()
    // One tile per service: its sites are chosen in the form.
    const offered = services.filter((s) => !s.regionOf)
    if (!q || detected) return offered
    return offered.filter((home) =>
      serviceSites(home, services).some(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.id.toLowerCase().includes(q) ||
          s.baseUrl.toLowerCase().includes(q)
      )
    )
  }, [detected, searchOrPaste, services])

  const groupedServices = useMemo(() => {
    const popular = filteredServices.filter((s) => s.group === 'popular')
    const more = filteredServices.filter((s) => s.group !== 'popular' && s.group !== 'local')
    const local = filteredServices.filter((s) => s.group === 'local')
    return { popular, more, local }
  }, [filteredServices])

  const existingModelSet = useMemo(
    () => new Set(existingProvider?.raw.modelIds ?? []),
    [existingProvider]
  )

  const knownForService = useMemo(() => {
    if (!selectedService) return []
    return knownModels.filter((m) => m.service === serviceHomeId(selectedService))
  }, [knownModels, selectedService])

  const candidates = useMemo<CandidateModel[]>(() => {
    const map = new Map<string, CandidateModel>()
    const knownById = new Map(knownModels.map((m) => [m.id.toLowerCase(), m]))
    const recSet = new Set((selectedService?.recommendedModels ?? []).map((id) => id.toLowerCase()))

    if (listedModels && listedModels.length > 0) {
      for (const item of listedModels) {
        const knownRow = knownById.get(item.id.toLowerCase())
        const k = item.known
        const knownCtx = k?.settings?.contextLimit ?? knownRow?.settings?.contextLimit
        const knownOut = k?.settings?.maxOutput ?? knownRow?.settings?.maxOutput
        const knownImg = k?.settings?.imageInput ?? knownRow?.settings?.imageInput
        const isRec = Boolean(k?.recommended || knownRow?.recommended || recSet.has(item.id.toLowerCase()))
        map.set(item.id, {
          id: item.id,
          name: k?.name || knownRow?.name || item.id,
          contextLimit: item.contextLimit ?? knownCtx,
          maxOutput: item.maxOutput ?? knownOut,
          imageInput: item.imageInput ?? knownImg,
          declaredContextLimit: item.contextLimit,
          declaredMaxOutput: item.maxOutput,
          declaredImageInput: item.imageInput,
          knownContextLimit: knownCtx,
          knownMaxOutput: knownOut,
          knownImageInput: knownImg,
          recommended: isRec,
          deprecated: Boolean(k?.deprecated || knownRow?.deprecated),
          isKnown: Boolean(k || knownRow),
          fromList: true,
          notListed: false,
        })
      }
    } else if (knownForService.length > 0) {
      for (const item of knownForService) {
        map.set(item.id, {
          id: item.id,
          name: item.name,
          contextLimit: item.settings.contextLimit,
          maxOutput: item.settings.maxOutput,
          imageInput: item.settings.imageInput,
          knownContextLimit: item.settings.contextLimit,
          knownMaxOutput: item.settings.maxOutput,
          knownImageInput: item.settings.imageInput,
          recommended: item.recommended || recSet.has(item.id.toLowerCase()),
          deprecated: item.deprecated,
          isKnown: true,
          fromList: false,
          notListed: false,
        })
      }
    }

    for (const id of customAddedModels) {
      if (map.has(id)) continue
      const knownRow = knownById.get(id.toLowerCase())
      map.set(id, {
        id,
        name: knownRow?.name || id,
        contextLimit: knownRow?.settings?.contextLimit,
        maxOutput: knownRow?.settings?.maxOutput,
        imageInput: knownRow?.settings?.imageInput,
        knownContextLimit: knownRow?.settings?.contextLimit,
        knownMaxOutput: knownRow?.settings?.maxOutput,
        knownImageInput: knownRow?.settings?.imageInput,
        // Recommended means a pick of the built-in catalog, so a typed ID gets it only from there.
        recommended: Boolean(knownRow?.recommended || recSet.has(id.toLowerCase())),
        deprecated: Boolean(knownRow?.deprecated),
        isKnown: Boolean(knownRow),
        fromList: false,
        notListed: listedModels !== null,
      })
    }

    // IDs the user typed lead the list, where they see what they just added.
    const typed = new Set(customAddedModels)
    return [...map.values()].sort((a, b) => {
      if (typed.has(a.id) !== typed.has(b.id)) return typed.has(a.id) ? -1 : 1
      if (a.recommended !== b.recommended) return a.recommended ? -1 : 1
      if (a.deprecated !== b.deprecated) return a.deprecated ? 1 : -1
      return a.name.localeCompare(b.name)
    })
  }, [customAddedModels, knownForService, knownModels, listedModels, selectedService])

  const recommendedCount = useMemo(() => candidates.filter((c) => c.recommended).length, [candidates])

  const visibleCandidates = useMemo(() => {
    const q = modelFilter.trim().toLowerCase()
    const base =
      q || modelTab === 'all' || recommendedCount === 0
        ? candidates
        : candidates.filter((c) => c.recommended || selectedModelIds.includes(c.id))
    if (!q) return base
    return base.filter((c) => c.id.toLowerCase().includes(q) || c.name.toLowerCase().includes(q))
  }, [candidates, modelFilter, modelTab, recommendedCount, selectedModelIds])

  const canListModels = selectedService ? selectedService.listModels : true
  const effectiveBaseUrl = selectedService
    ? serviceBaseUrlForProtocol(selectedService, providerType)
    : baseUrl.trim()
  const keyRequired = selectedService
    ? selectedService.requiresKey
    : requiresApiKey(effectiveBaseUrl, services)

  const connectionPayload = (conn: {
    providerKey?: string
    serviceId: string | null
    providerType: string
    baseUrl: string
    apiKey: string
    extraHeaders?: Record<string, string | number | boolean>
  }) => ({
    ...(conn.providerKey ? { providerKey: conn.providerKey } : {}),
    ...(conn.serviceId
      ? { service: conn.serviceId, ...(conn.providerType ? { providerType: conn.providerType } : {}) }
      : { providerType: conn.providerType, baseUrl: conn.baseUrl.trim() }),
    ...(conn.apiKey.trim() ? { apiKey: conn.apiKey.trim() } : {}),
    ...(conn.extraHeaders && Object.keys(conn.extraHeaders).length > 0 ? { extraHeaders: conn.extraHeaders } : {}),
  })

  const runListModels = async (opts?: {
    providerKey?: string
    serviceId?: string | null
    providerType?: string
    baseUrl?: string
    apiKey?: string
    extraHeaders?: Record<string, string | number | boolean>
  }) => {
    const pKey = opts?.providerKey ?? existingProvider?.key
    const svcId = opts?.serviceId !== undefined ? opts.serviceId : selectedServiceId
    const pType = opts?.providerType ?? providerType
    const url = opts?.baseUrl ?? baseUrl
    const key = opts?.apiKey !== undefined ? opts.apiKey : apiKey
    const extraHeaders = opts?.extraHeaders ?? existingProvider?.raw.extraHeaders
    const svc = svcId ? services.find((s) => s.id === svcId) ?? null : null
    if (keyMoved) return
    if (svc && !svc.listModels) return
    if (!svcId && !url.trim()) return

    // Abort any previous in-flight /list request. The last successful listing stays until this one
    // succeeds, so the rows, the ticks and what is saved keep coming from one candidate set; a
    // connection change has already dropped it (connectionChanged, enterService).
    listGenRef.current += 1
    const gen = listGenRef.current
    listAbortRef.current?.abort()
    const controller = new AbortController()
    listAbortRef.current = controller
    if (!svcId) keyAddressRef.current = url.trim()

    setListing(true)
    setListError(null)
    setRefused(null)
    try {
      const result = await checkProvider(
        'list',
        connectionPayload({ providerKey: pKey, serviceId: svcId, providerType: pType, baseUrl: url, apiKey: key, extraHeaders }),
        services,
        controller.signal
      )
      if (gen !== listGenRef.current || controller.signal.aborted) return
      if (!result.ok) {
        setListError(result.failure)
        return
      }
      const models = Array.isArray(result.data.models) ? (result.data.models as ListedProviderModel[]) : []
      setListedModels(models)
      // Typed IDs read when the response arrives: the user may add one while the listing runs.
      const typed = customAddedRef.current
      if (existingProvider) {
        // Adding to an existing provider ticks nothing for the user: models they left out of it
        // stay out unless chosen again. A new listing keeps their choices that are still offered.
        const offered = new Set([...models.map((m) => m.id), ...typed])
        setSelectedModelIds((prev) => prev.filter((id) => offered.has(id)))
        return
      }
      // Pre-tick ONLY recommended models returned by the endpoint; when none are recommended,
      // leave selection and default empty until the user chooses.
      const recSet = new Set((svc?.recommendedModels ?? []).map((id) => id.toLowerCase()))
      const knownById = new Map(knownModels.map((m) => [m.id.toLowerCase(), m]))
      const recIds = models
        .filter((m) => {
          if (existingModelSet.has(m.id)) return false
          return Boolean(
            m.known?.recommended ||
              knownById.get(m.id.toLowerCase())?.recommended ||
              recSet.has(m.id.toLowerCase())
          )
        })
        .map((m) => m.id)
      setSelectedModelIds((prev) => [...recIds, ...prev.filter((id) => typed.includes(id) && !recIds.includes(id))])
      setDefaultModelId((prev) => recIds[0] || (typed.includes(prev) ? prev : ''))
      setModelTab(recIds.length > 0 ? 'recommended' : 'all')
    } catch (err) {
      // Only an aborted request rejects, and a newer one or a changed connection owns the state then.
      if (!controller.signal.aborted) throw err
    } finally {
      if (gen === listGenRef.current) setListing(false)
    }
  }

  // In "Add models to existing provider" mode, trigger listing on open if supported.
  useEffect(() => {
    if (!existingProvider || existingChatGpt || keyMoved) return
    const key = `existing:${existingProvider.key}`
    if (autoListRef.current === key) return
    autoListRef.current = key
    if (canListModels) {
      const svcDeclared = existingProvider.resolvedServiceDeclared ?? existingProvider.raw.service ?? null
      void runListModels({
        providerKey: existingProvider.key,
        serviceId: svcDeclared,
        providerType: existingProvider.resolvedProviderType || existingProvider.raw.providerType || 'openai-completions',
        baseUrl: svcDeclared ? '' : (existingProvider.resolvedBaseUrl || existingProvider.raw.baseUrl || ''),
        apiKey: existingProvider.raw.apiKey ?? '',
        extraHeaders: existingProvider.raw.extraHeaders,
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingProvider?.key, keyMoved])

  const enterService = (
    service: KnownServiceRow | null,
    opts?: { apiKey?: string; baseUrl?: string; providerType?: string; modelHint?: string }
  ) => {
    invalidateListing()
    setValidationError(null)
    setPickedModels(false)
    setModelFilter('')
    setCustomAddedModels(opts?.modelHint ? [opts.modelHint] : [])
    // Always default saveAsSecret on when a key is entered (Q7), including local services.
    setSaveAsSecret(true)
    if (service) {
      setSelectedServiceId(service.id)
      setIsCustomService(false)
      setProviderKey(uniqueProviderKey(service.id, allEntryKeys))
      const pType =
        opts?.providerType && serviceAllProtocols(service).includes(opts.providerType)
          ? opts.providerType
          : service.providerType
      setProviderType(pType)
      setBaseUrl('')
      const nextKey = opts?.apiKey ?? ''
      setApiKey(nextKey)
      setShowAdvanced(false)
      const serviceKnown = knownModels.filter((m) => m.service === serviceHomeId(service))
      const recIds = serviceKnown
        .filter((m) => m.recommended || service.recommendedModels.includes(m.id))
        .map((m) => m.id)
      const initial = opts?.modelHint
        ? [...new Set([opts.modelHint, ...recIds])]
        : recIds.length > 0
          ? recIds
          : service.recommendedModels.slice(0, 3)
      setSelectedModelIds(initial)
      setDefaultModelId(initial[0] || '')
      setModelTab(recIds.length > 0 ? 'recommended' : 'all')
      setStep('connect')
      if (service.listModels && (nextKey.trim() || !service.requiresKey)) {
        void runListModels({ serviceId: service.id, providerType: pType, baseUrl: '', apiKey: nextKey })
      }
    } else {
      const nextUrl = opts?.baseUrl ?? ''
      setSelectedServiceId(null)
      setIsCustomService(true)
      setProviderKey(uniqueProviderKey(suggestProviderKeyFromUrl(nextUrl), allEntryKeys))
      const pType = opts?.providerType || 'openai-completions'
      setProviderType(pType)
      setBaseUrl(nextUrl)
      keyAddressRef.current = nextUrl.trim()
      const nextKey = opts?.apiKey ?? ''
      setApiKey(nextKey)
      setShowAdvanced(false)
      const initial = opts?.modelHint ? [opts.modelHint] : []
      setSelectedModelIds(initial)
      setDefaultModelId(initial[0] || '')
      setModelTab('all')
      setStep('connect')
      // Only auto-list a pasted custom URL with credentials explicitly given for it (or empty
      // key on a non-hosted endpoint; backend never inherits app-level llm.*ApiKey).
      if (nextUrl.trim() && (nextKey.trim() || !requiresApiKey(nextUrl, services))) {
        void runListModels({ serviceId: null, providerType: pType, baseUrl: nextUrl, apiKey: nextKey })
      }
    }
  }

  // A connection change (key, URL, API type) drops the listing. The selection keeps what the
  // dialog still offers without it, the service's built-in models and IDs typed in, and drops
  // models only the old listing offered, so nothing hidden is added.
  const connectionChanged = () => {
    invalidateListing()
    const remaining = new Set([...knownForService.map((m) => m.id), ...customAddedModels])
    const next = selectedModelIds.filter((id) => remaining.has(id))
    setSelectedModelIds(next)
    setDefaultModelId(next.includes(defaultModelId) ? defaultModelId : next[0] || '')
  }

  // A service with separate sites starts on the likelier one. The key goes to that company either way.
  const enterServiceSite = (service: KnownServiceRow, key?: string) =>
    enterService(defaultServiceSite(service, services, locale), { apiKey: key })

  const sites = selectedService ? serviceSites(selectedService, services) : []
  const changeSite = (nextId: string) => {
    const next = sites.find((site) => site.id === nextId)
    if (!next || !selectedService || next.id === selectedService.id) return
    connectionChanged()
    if (providerKey === uniqueProviderKey(selectedService.id, allEntryKeys)) setProviderKey(uniqueProviderKey(next.id, allEntryKeys))
    setSelectedServiceId(next.id)
    setProviderType(next.providerType)
    setValidationError(null)
    if (apiKey.trim()) void runListModels({ serviceId: next.id, providerType: next.providerType, baseUrl: '' })
  }

  const toggleModel = (id: string) => {
    setPickedModels(true)
    setSelectedModelIds((prev) => {
      const exists = prev.includes(id)
      const next = exists ? prev.filter((item) => item !== id) : [...prev, id]
      if (!next.includes(defaultModelId)) {
        setDefaultModelId(next[0] || '')
      }
      return next
    })
  }

  const addCustomModelId = (rawId: string) => {
    const id = rawId.trim()
    if (!id) return
    setPickedModels(true)
    if (!customAddedRef.current.includes(id)) customAddedRef.current = [...customAddedRef.current, id]
    setCustomAddedModels((prev) => (prev.includes(id) ? prev : [...prev, id]))
    setSelectedModelIds((prev) => (prev.includes(id) ? prev : [...prev, id]))
    if (!defaultModelId) setDefaultModelId(id)
    setModelFilter('')
  }

  // First run includes an unlisted ID alongside any checked recommendations. A search
  // matching existing rows only filters them.
  const trimmedFilter = modelFilter.trim()
  const typedId = mode === 'inline' && !visibleCandidates.length ? trimmedFilter : ''
  const idsToSave = useMemo(() => typedId ? [...selectedModelIds, typedId] : selectedModelIds, [selectedModelIds, typedId])

  // D-setup-models-declared-limits: preserve provider-declared limits/imageInput whenever
  // they differ from the matched known row (including family-only or unknown models).
  const buildSelectedEntries = () =>
    idsToSave.map((id) => {
      const cand = candidates.find((c) => c.id === id)
      if (!cand) return id
      const writeContext =
        cand.declaredContextLimit !== undefined && cand.declaredContextLimit !== cand.knownContextLimit
          ? cand.declaredContextLimit
          : undefined
      const writeOutput =
        cand.declaredMaxOutput !== undefined && cand.declaredMaxOutput !== cand.knownMaxOutput
          ? cand.declaredMaxOutput
          : undefined
      const baselineImageInput = cand.knownImageInput ?? true
      const writeImage =
        cand.declaredImageInput !== undefined && cand.declaredImageInput !== baselineImageInput
          ? cand.declaredImageInput
          : undefined
      if (writeContext === undefined && writeOutput === undefined && writeImage === undefined) {
        return id
      }
      return {
        id,
        ...(writeContext !== undefined ? { contextLimit: writeContext } : {}),
        ...(writeOutput !== undefined ? { maxOutput: writeOutput } : {}),
        ...(writeImage !== undefined ? { imageInput: writeImage } : {}),
      }
    })

  const previewInput: AddProviderInput | null = useMemo(() => {
    if (isAddModelsMode || step !== 'connect') return null
    const keyName =
      saveAsSecret && apiKey.trim() && !isSecretReference(apiKey)
        ? secretReference(secretNameForProvider(providerKey || 'provider'))
        : apiKey.trim()
    return {
      providerKey: providerKey.trim() || 'provider',
      serviceId: selectedService?.id ?? null,
      serviceDefaultProtocol: selectedService?.providerType ?? null,
      providerType,
      baseUrl: selectedService ? undefined : baseUrl.trim(),
      apiKey: keyName,
      requiresKey: keyRequired,
      models: buildSelectedEntries(),
      defaultModelId: defaultModelId || idsToSave[0] || null,
      setAsDefault: mode === 'inline' || allEntryKeys.length === 0,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    allEntryKeys.length,
    apiKey,
    baseUrl,
    candidates,
    defaultModelId,
    isAddModelsMode,
    keyRequired,
    mode,
    providerKey,
    providerType,
    saveAsSecret,
    idsToSave,
    selectedService,
    step,
  ])

  const yamlPreview = useMemo(
    () => (previewInput ? previewProviderYamlSnippet(previewInput) : ''),
    [previewInput]
  )

  const handleConfirm = async (saveRefusedKey = false) => {
    setValidationError(null)
    setRefused(null)
    if (isAddModelsMode && existingProvider) {
      if (selectedModelIds.length === 0) {
        setValidationError({ message: t('setup.models.add.needModel') })
        return
      }
      onAddModels?.(existingProvider.key, buildSelectedEntries())
      return
    }

    const pKey = providerKey.trim()
    if (!pKey || !VALID_PROVIDER_KEY.test(pKey)) {
      setValidationError({ message: t('setup.models.add.needProviderId') })
      return
    }
    if (allEntryKeys.includes(pKey)) {
      setValidationError({ message: t('setup.models.add.providerDuplicate') })
      return
    }
    if (!selectedService && !baseUrl.trim()) {
      setValidationError({ message: t('setup.models.add.needBaseUrl') })
      return
    }
    if (keyRequired && !apiKey.trim()) {
      setValidationError({ message: t('setup.models.add.needApiKey') })
      return
    }
    if (idsToSave.length === 0) {
      setValidationError({ message: t('setup.models.add.needModel') })
      return
    }

    setSubmitting(true)
    const save = new AbortController()
    saveAbortRef.current = save
    // A listing of this connection already proved the key. Otherwise ask once: a refusal stops the
    // save, and anything that leaves the key unproven (offline, no list, no permission) doesn't.
    if (!saveRefusedKey && !listedModels && canListModels) {
      const gen = listGenRef.current
      setCheckingKey(true)
      const result = await checkProvider(
        'list',
        connectionPayload({ serviceId: selectedService?.id ?? null, providerType, baseUrl, apiKey }),
        services,
        save.signal
      ).catch((error: unknown) => {
        if (save.signal.aborted) return null
        throw error
      })
      if (!result || save.signal.aborted) return
      setCheckingKey(false)
      // The connection was edited meanwhile: the answer is about something else.
      if (gen !== listGenRef.current) {
        setSubmitting(false)
        return
      }
      if (!result.ok && keyRefused(result.failure)) {
        setSubmitting(false)
        setListError(null)
        setRefused(result.failure)
        return
      }
    }
    let finalApiKey = apiKey.trim()
    let secretFallback: string | undefined
    if (saveAsSecret && finalApiKey && !isSecretReference(finalApiKey)) {
      const stored = storedSecretRef.current
      const secretRes = stored?.provider === pKey
        ? await replaceSecretValue(API_BASE_PATH, stored.name, finalApiKey)
        : await createSecret(secretNameForProvider(pKey), finalApiKey)
      if (save.signal.aborted) {
        // The dialog closed while the key was being stored, so nothing refers to it.
        if (secretRes.ok) void deleteSecret(API_BASE_PATH, secretRes.name)
        return
      }
      if (secretRes.ok) {
        storedSecretRef.current = { provider: pKey, name: secretRes.name }
        finalApiKey = secretRes.reference
      } else if (secretRes.locked) {
        secretFallback = t('setup.models.add.secretFallbackNotice')
      } else {
        // Non-lock error (500, network, 400): keep input and let the user retry.
        setSubmitting(false)
        setValidationError({ message: secretRes.error, detail: secretRes.detail })
        return
      }
    }

    const finalInput: AddProviderInput = {
      providerKey: pKey,
      serviceId: selectedService?.id ?? null,
      serviceDefaultProtocol: selectedService?.providerType ?? null,
      providerType,
      baseUrl: selectedService ? undefined : baseUrl.trim(),
      apiKey: finalApiKey,
      requiresKey: keyRequired,
      models: buildSelectedEntries(),
      defaultModelId: defaultModelId || idsToSave[0] || null,
      setAsDefault: mode === 'inline' || allEntryKeys.length === 0,
    }
    try {
      await onAddProvider?.(finalInput, secretFallback)
    } finally {
      setSubmitting(false)
    }
  }

  const exactFilterExists =
    trimmedFilter.length > 0 && candidates.some((c) => c.id.toLowerCase() === trimmedFilter.toLowerCase())

  const renderServiceTile = (service: KnownServiceRow) => {
    const tileSites = serviceSites(service, services)
    const alreadyAdded = tileSites.some((site) => existingServiceIds.includes(site.id))
    return (
      <button
        key={service.id}
        type="button"
        data-service-tile={service.id}
        onClick={() => enterServiceSite(service)}
        className="flex items-center gap-3 rounded-lg border border-fw-border bg-fw-surface p-3 text-left transition hover:border-fw-accent-border hover:bg-fw-hover"
      >
        <ServiceMark serviceId={service.id} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-medium text-fw-text-strong">{service.name}</span>
            {alreadyAdded && (
              <span className="shrink-0 rounded-full border border-fw-border bg-fw-surface-sunken px-1.5 py-0.5 text-[10px] font-medium text-fw-text-muted">
                {t('setup.models.badge.added')}
              </span>
            )}
          </div>
          <div className="truncate text-xs text-fw-text-muted">
            {service.group === 'local'
              ? `${t('setup.models.thisComputer')} · ${extractHostDisplay(service.baseUrl)}`
              : tileSites.length > 1
                ? t('setup.models.region.both')
                : extractHostDisplay(service.baseUrl)}
          </div>
        </div>
      </button>
    )
  }

  const hasDetectedKeyInSearch =
    detected?.kind === 'service-key' ||
    detected?.kind === 'key-choice' ||
    (detected?.kind === 'url' && Boolean(detected.apiKey)) ||
    (detected?.kind === 'env-ambiguous' && detected.choices.some((c) => Boolean(c.apiKey)))

  const changeProtocol = (value: string) => {
    connectionChanged()
    setProviderType(value)
  }

  const planShown = planOpen || existingChatGpt || account.signingIn
  const { confirm, dialog: closeConfirm } = useConfirm()
  const confirmingClose = useRef(false)
  // Closing a new provider drops what was entered, or a ChatGPT sign-in that added no model yet.
  const requestClose = onClose && (async () => {
    if (confirmingClose.current) return
    const chatGptPending = !isAddModelsMode && planShown && !account.signingIn
      && account.status?.state === 'connected' && (account.status.models?.length ?? 0) > 0
    const entered = !isAddModelsMode && !planShown && (step === 'connect'
      ? Boolean(apiKey.trim() || baseUrl.trim() || pickedModels)
      : Boolean(detected))
    if (chatGptPending || entered) {
      confirmingClose.current = true
      const confirmed = await confirm({
        title: t('setup.models.add.closeTitle'),
        body: t(chatGptPending ? 'setup.models.add.closeChatGptBody' : 'setup.models.add.closeBody'),
        confirmLabel: t('common.close'),
        cancelLabel: t('setup.models.add.keepAdding'),
        tone: 'default',
      })
      confirmingClose.current = false
      if (!confirmed) return
    }
    onClose()
  })

  const body = (
    <div className={mode === 'modal' ? 'min-h-0 flex-1 overflow-y-auto px-5 py-4' : 'space-y-4'}>
      {step === 'pick' ? (
        <div className="space-y-4">
          {offerChatGpt && (
            <>
              <ChatGptOffer
                account={account}
                onContinue={() => {
                  setPlanOpen(true)
                  if (account.status?.state !== 'connected') void account.begin()
                  else if (!account.status.models.length) void account.refreshModels()
                }}
              />
              <h2 className="pt-2 text-fw-ui font-semibold text-fw-text-strong">{t('setup.chatgpt.orKey')}</h2>
            </>
          )}
          {/* Smart search / paste input */}
          <div className="relative">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-fw-text-muted">
              {mode === 'inline' ? <Clipboard className="h-4 w-4" /> : <Search className="h-4 w-4" />}
            </span>
            <input
              type="text"
              data-add-provider-search
              spellCheck={false}
              value={maskedSearchDisplay}
              onPaste={handleSearchPaste}
              onChange={(e) => handleSearchOrPasteChange(e.target.value)}
              placeholder={
                mode === 'inline'
                  ? t('setup.firstRun.pastePlaceholder')
                  : t('setup.models.add.searchPlaceholder')
              }
              autoFocus={!offerChatGpt}
              className={`w-full rounded-lg border border-fw-border-strong bg-fw-input py-2.5 pl-9 ${hasDetectedKeyInSearch ? 'pr-9 font-mono' : 'pr-3'} text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20`}
            />
            {hasDetectedKeyInSearch && (
              <button
                type="button"
                aria-label={t('setup.models.sheet.clearKnownAs')} data-tooltip
                onClick={() => setSearchOrPaste('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Instant paste detection card */}
          {detected && (
            <div
              data-paste-detected
              className="rounded-xl border border-fw-accent-border bg-fw-surface p-3.5 shadow-sm"
            >
              {detected.kind === 'env-ambiguous' ? (
                <div className="space-y-2">
                  <div className="text-sm font-semibold text-fw-text-strong">
                    {t('setup.models.add.detectedMultipleEnv')}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {detected.choices.map((choice, idx) => (
                      <button
                        key={idx}
                        type="button"
                        data-paste-env-choice={idx}
                        onClick={() =>
                          choice.kind === 'service-key'
                            ? enterServiceSite(choice.service, choice.apiKey)
                            : enterService(choice.service, {
                                apiKey: choice.apiKey,
                                baseUrl: choice.baseUrl,
                                providerType: choice.providerType,
                                modelHint: choice.modelHint,
                              })
                        }
                        className="inline-flex items-center gap-2 rounded-lg border border-fw-border bg-fw-surface-sunken px-3 py-1.5 text-xs font-medium text-fw-text-strong hover:border-fw-accent-border hover:bg-fw-hover"
                      >
                        <ServiceMark serviceId={choice.service?.id} size="sm" />
                        <span>
                          {choice.kind === 'service-key'
                            ? `${choice.service.name} (${maskApiKey(choice.apiKey).text})`
                            : choice.service
                              ? `${choice.service.name} · ${extractHostDisplay(choice.baseUrl)}`
                              : extractHostDisplay(choice.baseUrl)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : detected.kind === 'key-choice' ? (
                <div className="space-y-2" data-paste-key-choice>
                  <div>
                    <div className="text-fw-ui font-semibold text-fw-text-strong">{t('setup.models.add.keyChoiceTitle')}</div>
                    <p className="mt-0.5 text-fw-small text-fw-text-muted">{t('setup.models.add.keyChoiceBody')}</p>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {[...detected.services, null].map((service) => (
                      <button
                        key={service?.id ?? 'custom'}
                        type="button"
                        data-paste-key-service={service?.id ?? 'custom'}
                        onClick={() => (service ? enterServiceSite(service, detected.apiKey) : enterService(null, { apiKey: detected.apiKey }))}
                        className="flex min-h-11 min-w-0 items-center gap-2 rounded-fw-md border border-fw-border bg-fw-surface px-2.5 py-1.5 text-left text-fw-control font-medium text-fw-text-strong transition-colors duration-fw hover:border-fw-accent-border hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring"
                      >
                        {service ? <ServiceMark serviceId={service.id} size="sm" /> : <Plus className="h-4 w-4 shrink-0 text-fw-text-muted" />}
                        <span className="truncate">{service?.name ?? t('setup.models.otherService')}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : detected.kind === 'service-key' ? (
                <div className="flex flex-wrap items-center gap-3">
                  <ServiceMark serviceId={detected.service.id} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-fw-text-strong">
                      {t('setup.models.add.detectedKey', { service: detected.service.name })}
                    </div>
                    <div className="truncate text-xs text-fw-text-muted">
                      {serviceSites(detected.service, services).length > 1 ? t('setup.models.region.both') : extractHostDisplay(detected.service.baseUrl)}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-paste-continue
                    onClick={() => enterServiceSite(detected.service, detected.apiKey)}
                    className="rounded-lg bg-fw-accent px-3.5 py-2 text-xs font-medium text-fw-accent-text"
                  >
                    {t('setup.models.add.continueWith', { service: detected.service.name })}
                  </button>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <ServiceMark serviceId={detected.service?.id} />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm font-semibold text-fw-text-strong">
                      {detected.service
                        ? t('setup.models.add.detectedKey', { service: detected.service.name })
                        : /\bcurl\b/i.test(searchOrPaste)
                          ? t('setup.models.add.detectedCurl')
                          : t('setup.models.add.detectedUrl')}
                    </div>
                    <div className="truncate font-mono text-xs text-fw-text-muted">{detected.baseUrl}</div>
                  </div>
                  <button
                    type="button"
                    data-paste-continue
                    onClick={() =>
                      enterService(detected.service, {
                        apiKey: detected.apiKey,
                        baseUrl: detected.baseUrl,
                        providerType: detected.providerType,
                        modelHint: detected.modelHint,
                      })
                    }
                    className="rounded-lg bg-fw-accent px-3.5 py-2 text-xs font-medium text-fw-accent-text"
                  >
                    {t('setup.models.add.continueWith', {
                      service: detected.service?.name || t('setup.models.otherService'),
                    })}
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Service tiles */}
          {detected && detected.kind !== 'key-choice' && (
            <div className="text-xs font-medium text-fw-text-muted">{t('setup.models.add.orChoose')}</div>
          )}
          {groupedServices.popular.length > 0 && (
            <div>
              <div className="mb-2 text-fw-small font-semibold text-fw-text-muted">
                {t('setup.models.add.groupPopular')}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {groupedServices.popular.map(renderServiceTile)}
              </div>
            </div>
          )}

          {groupedServices.more.length > 0 && (
            <div>
              <div className="mb-2 text-fw-small font-semibold text-fw-text-muted">
                {t('setup.models.add.groupMore')}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {groupedServices.more.map(renderServiceTile)}
              </div>
            </div>
          )}

          <div>
            <div className="mb-2 text-fw-small font-semibold text-fw-text-muted">
              {t('setup.models.add.groupLocal')}
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {groupedServices.local.map(renderServiceTile)}
              <button
                type="button"
                data-service-tile="custom"
                onClick={() => enterService(null)}
                className="flex items-center gap-3 rounded-lg border border-dashed border-fw-border-strong bg-fw-surface p-3 text-left transition hover:border-fw-accent-border hover:bg-fw-hover"
              >
                <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-fw-surface-sunken text-fw-text-muted">
                  <Plus className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-fw-text-strong">
                    {t('setup.models.otherService')}
                  </div>
                  <div className="truncate text-xs text-fw-text-muted">{t('setup.models.add.otherMeta')}</div>
                </div>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Selected service bar */}
          {!isAddModelsMode && (
            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-fw-border bg-fw-surface-sunken/50 px-3.5 py-2.5">
              <button
                type="button"
                data-add-back
                onClick={() => {
                  invalidateListing()
                  setApiKey('')
                  setSelectedModelIds([])
                  setDefaultModelId('')
                  setStep('pick')
                  setValidationError(null)
                }}
                className="inline-flex items-center gap-1 rounded-md border border-fw-border bg-fw-surface px-2 py-1 text-xs font-medium text-fw-text hover:bg-fw-hover"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {t('setup.models.add.back')}
              </button>
              <ServiceMark serviceId={selectedService?.id} size="sm" />
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-fw-text-strong">
                  {selectedService?.name || t('setup.models.otherService')}
                </div>
                <div className="truncate text-xs text-fw-text-muted">
                  {extractHostDisplay(effectiveBaseUrl) || t('setup.models.add.otherMeta')}
                </div>
              </div>
            </div>
          )}

          {/* Custom endpoint URL (when Other service) */}
          {!isAddModelsMode && isCustomService && (
            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-2">
              <label className="block text-sm font-medium text-fw-text-strong">
                <span>{t('setup.models.providerDialog.baseUrl')}</span>
                <input
                  type="url"
                  data-add-base-url
                  value={baseUrl}
                  onChange={(e) => {
                    connectionChanged()
                    // A key given for one address must not be sent to another. A key pasted before any
                    // address was known stays while the first one is typed.
                    if (apiKey.trim() && keyAddressRef.current) setApiKey('')
                    setBaseUrl(e.target.value)
                  }}
                  placeholder="https://api.example.com/v1"
                  className={`${modelFieldClass} mt-1 w-full`}
                />
              </label>
              <label className="block text-sm font-medium text-fw-text-strong">
                <span>{t('setup.models.providerDialog.protocol')}</span>
                <Select
                  data-add-protocol
                  value={providerType}
                  onChange={changeProtocol}
                  className={`${modelFieldClass} mt-1 w-full`}
                  options={MODEL_PROVIDER_TYPES.map(({ value }) => ({ value, label: protocolLabel(value) }))}
                />
              </label>
            </div>
          )}

          {!isAddModelsMode && selectedService && sites.length > 1 && (
            <div data-add-site>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span className="text-fw-control font-medium text-fw-text-strong">{t('setup.models.region.label')}</span>
                <SegmentedControl
                  label={t('setup.models.region.label')}
                  attribute="data-service-site"
                  value={selectedService.id}
                  onChange={changeSite}
                  options={sites.map((site) => ({
                    value: site.id,
                    label: t(site.region === 'china' ? 'setup.models.region.china' : 'setup.models.region.global'),
                  }))}
                />
              </div>
              <p className="mt-1 text-fw-small text-fw-text-muted">{t('setup.models.region.help')}</p>
            </div>
          )}

          {/* API Key + List Models */}
          {!isAddModelsMode && (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="add-provider-api-key" className="text-sm font-medium text-fw-text-strong">
                  {t('setup.models.add.apiKey')}
                  {!keyRequired && (
                    <span className="ml-2 text-xs font-normal text-fw-text-muted">
                      ({t('setup.models.add.apiKeyOptional')})
                    </span>
                  )}
                </label>
                {selectedService?.keyUrl && (
                  <a
                    href={selectedService.keyUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-fw-accent hover:underline"
                  >
                    {t('setup.models.add.getKey')}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  id="add-provider-api-key"
                  data-add-api-key
                  type={showKey ? 'text' : 'password'}
                  value={apiKey}
                  onChange={(e) => {
                    connectionChanged()
                    keyAddressRef.current = baseUrl.trim()
                    setApiKey(e.target.value)
                  }}
                  placeholder={t('setup.models.add.apiKeyPlaceholder')}
                  className={`${modelFieldClass} flex-auto basis-48 font-mono`}
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="inline-flex h-[38px] items-center gap-1 rounded-lg border border-fw-border px-3 text-xs font-medium text-fw-text hover:bg-fw-hover"
                >
                  {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  {showKey ? t('setup.models.add.hide') : t('setup.models.add.show')}
                </button>
                {canListModels && (
                  <button
                    type="button"
                    data-add-list-models
                    disabled={listing || (keyRequired && !apiKey.trim()) || (!selectedService && !baseUrl.trim())}
                    onClick={() => void runListModels()}
                    className="inline-flex h-[38px] items-center gap-1.5 rounded-lg border border-fw-border bg-fw-surface px-3 text-xs font-medium text-fw-text-strong hover:bg-fw-hover disabled:opacity-50"
                  >
                    {listing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                    {t('setup.models.add.listModels')}
                  </button>
                )}
              </div>
              {(keyRequired || apiKey.trim()) && !isSecretReference(apiKey) && (
                <label className="inline-flex items-center gap-2 text-xs text-fw-text">
                  <input
                    type="checkbox"
                    data-add-save-as-secret
                    checked={saveAsSecret}
                    onChange={(e) => setSaveAsSecret(e.target.checked)}
                  />
                  <KeyRound className="h-3.5 w-3.5 text-fw-text-muted" />
                  <span>{t('setup.models.add.saveAsSecret')}</span>
                </label>
              )}
            </div>
          )}

          {keyMoved && onKeepKey && <MovedKeyNotice onKeep={onKeepKey} />}

          {/* List status / error. One box of a fixed height from the start of a listing, so the result
              replaces the progress line in place and a long error scrolls inside it. */}
          {(listing || listedModels || listError) && (
            <div
              data-add-list-status={listing ? 'loading' : listError ? 'error' : 'listed'}
              className={`flex flex-col overflow-y-auto break-words rounded-lg border px-3 text-xs ${listError && !listing ? 'min-h-[4.25rem] sm:min-h-[3.25rem]' : 'h-[4.25rem] sm:h-[3.25rem]'} ${
                listing
                  ? 'border-fw-border bg-fw-surface-sunken/50 text-fw-text-muted'
                  : listError
                    ? 'border-fw-warning-border bg-fw-warning-surface text-fw-warning'
                    : 'border-fw-success-border bg-fw-success-surface text-fw-success'
              }`}
            >
              <div className="my-auto py-2">
                {listing ? (
                  <div className="flex items-center gap-2">
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    <span>{t('setup.models.add.listingModels')}</span>
                  </div>
                ) : listError ? (
                  <div data-add-list-error>
                    <ProviderFailureText message={listError.message} detail={listError.detail} />
                    {/* Only when the rows come from the built-in catalog, not a kept listing or typed IDs alone. */}
                    {!listedModels?.length && knownForService.length > 0 && <div data-add-list-fallback>{t('setup.models.add.listFailedFallback')}</div>}
                  </div>
                ) : (
                  <div className="flex items-center gap-2">
                    <Check className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('setup.models.add.connectedListed', { count: listedModels?.length ?? 0 })}</span>
                  </div>
                )}
              </div>
            </div>
          )}
          {!listedModels && !listing && selectedService && !selectedService.listModels && (
            <div className="text-xs text-fw-text-muted">{t('setup.models.add.knownModelsFallback')}</div>
          )}

          {/* Model selection */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-44 flex-1">
                <input
                  type="text"
                  data-add-model-filter
                  value={modelFilter}
                  onChange={(e) => setModelFilter(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && trimmedFilter && !exactFilterExists) {
                      e.preventDefault()
                      addCustomModelId(trimmedFilter)
                    }
                  }}
                  placeholder={t('setup.models.add.filterPlaceholder')}
                  className="w-full rounded-lg border border-fw-border bg-fw-input px-3 py-1.5 text-xs text-fw-text-strong outline-none focus:border-fw-accent-border"
                />
              </div>
              {trimmedFilter && !exactFilterExists && (
                <button
                  type="button"
                  data-add-custom-model
                  onClick={() => addCustomModelId(trimmedFilter)}
                  className="inline-flex items-center gap-1 rounded-lg border border-fw-accent-border bg-fw-accent-surface px-2.5 py-1.5 text-xs font-medium text-fw-accent"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t('setup.models.add.addCustomModel', { id: trimmedFilter })}
                </button>
              )}
              {isAddModelsMode && canListModels && (
                <button
                  type="button"
                  data-add-refresh-models
                  disabled={listing || keyMoved}
                  onClick={() => void runListModels()}
                  className="inline-flex items-center gap-1 rounded-lg border border-fw-border px-2.5 py-1.5 text-xs text-fw-text hover:bg-fw-hover"
                >
                  {listing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  {t('setup.models.add.listModels')}
                </button>
              )}
            </div>

            {/* Below the filter: a listing can bring these tabs, and they must not move it. */}
            {recommendedCount > 0 && (
              <div className="inline-flex rounded-lg border border-fw-border p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setModelTab('recommended')}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    modelTab === 'recommended'
                      ? 'bg-fw-accent-surface text-fw-accent'
                      : 'text-fw-text-muted hover:text-fw-text-strong'
                  }`}
                >
                  {t('setup.models.add.tabRecommended')} ({recommendedCount})
                </button>
                <button
                  type="button"
                  onClick={() => setModelTab('all')}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    modelTab === 'all'
                      ? 'bg-fw-accent-surface text-fw-accent'
                      : 'text-fw-text-muted hover:text-fw-text-strong'
                  }`}
                >
                  {t('setup.models.add.tabAll')} ({candidates.length})
                </button>
              </div>
            )}

            <div className="max-h-56 divide-y divide-fw-border overflow-y-auto rounded-lg border border-fw-border bg-fw-surface">
              {visibleCandidates.length === 0 ? (
                <div data-add-model-no-match className="break-words px-3.5 py-4 text-center text-fw-small text-fw-text-muted">
                  {typedId
                    ? t(selectedModelIds.length ? 'setup.models.add.includeTypedModel' : 'setup.models.add.saveTypedModel', { id: typedId })
                    : trimmedFilter && !exactFilterExists
                      ? t('setup.models.add.noMatch', { id: trimmedFilter })
                      : t('setup.models.add.filterPlaceholder')}
                </div>
              ) : (
                visibleCandidates.map((cand) => {
                  const alreadyInProvider = existingModelSet.has(cand.id)
                  const checked = selectedModelIds.includes(cand.id)
                  return (
                    <label
                      key={cand.id}
                      data-add-model-row={cand.id}
                      className={`flex cursor-pointer items-start gap-3 px-3.5 py-2.5 text-sm hover:bg-fw-hover ${
                        alreadyInProvider ? 'opacity-50' : ''
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={alreadyInProvider || checked}
                        disabled={alreadyInProvider}
                        onChange={() => toggleModel(cand.id)}
                        className="mt-1"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-fw-text-strong">{cand.name}</span>
                          {cand.recommended && (
                            <span className="rounded-full border border-fw-accent-border bg-fw-accent-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-accent">
                              {t('setup.models.badge.recommended')}
                            </span>
                          )}
                          {cand.notListed && (
                            <span data-add-model-not-listed className="rounded-full border border-fw-warning-border bg-fw-warning-surface px-1.5 py-0.5 text-[10px] font-medium text-fw-warning">
                              {t('setup.models.badge.notListed')}
                            </span>
                          )}
                          {cand.deprecated && (
                            <span className="rounded-full border border-fw-border bg-fw-surface-sunken px-1.5 py-0.5 text-[10px] text-fw-text-muted">
                              {t('setup.models.badge.older')}
                            </span>
                          )}
                          {alreadyInProvider && (
                            <span className="rounded-full border border-fw-border bg-fw-surface-sunken px-1.5 py-0.5 text-[10px] text-fw-text-muted">
                              {t('setup.models.badge.added')}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-fw-text-muted">
                          <span className="font-mono">{cand.id}</span>
                          {cand.isKnown || cand.contextLimit || cand.maxOutput ? (
                            <>
                              {cand.contextLimit && (
                                <span>· {t('setup.models.add.ctxFact', { value: formatTokenCount(cand.contextLimit) })}</span>
                              )}
                              {cand.maxOutput && (
                                <span>· {t('setup.models.add.outFact', { value: formatTokenCount(cand.maxOutput) })}</span>
                              )}
                            </>
                          ) : (
                            <span>
                              · {t('setup.models.add.genericFacts', {
                                context: formatTokenCount(STANDARD_CONTEXT_LIMIT),
                                output: formatTokenCount(STANDARD_MAX_OUTPUT),
                              })}
                            </span>
                          )}
                        </div>
                      </div>
                    </label>
                  )
                })
              )}
            </div>
          </div>

          {/* Default model + Advanced + YAML preview */}
          {!isAddModelsMode && (
            <>
              {selectedModelIds.length > 1 && (
                <label className="block text-sm font-medium text-fw-text-strong">
                  <span>{t('setup.models.add.defaultModel')}</span>
                  <Select
                    data-add-default-model
                    value={defaultModelId}
                    onChange={setDefaultModelId}
                    className={`${modelFieldClass} mt-1 w-full`}
                    options={selectedModelIds.map((id) => {
                      const cand = candidates.find((c) => c.id === id)
                      return { value: id, label: cand && cand.name !== id ? `${cand.name} (${id})` : id }
                    })}
                  />
                </label>
              )}

              <div className="rounded-lg border border-fw-border bg-fw-surface-sunken/30">
                <button
                  type="button"
                  data-add-advanced
                  aria-expanded={showAdvanced}
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="flex w-full items-center gap-2 px-3.5 py-2 text-left text-xs font-medium text-fw-text-strong hover:bg-fw-hover"
                >
                  {showAdvanced ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                  <span>{t('setup.models.add.advanced')}</span>
                  <span className="font-normal text-fw-text-muted">{t('setup.models.add.providerName')}</span>
                </button>
                {showAdvanced && (
                  <div className="grid grid-cols-1 items-end gap-3 border-t border-fw-border px-3.5 py-3 sm:grid-cols-2">
                    <label className="block text-sm font-medium text-fw-text-strong">
                      <span>{t('setup.models.add.providerName')}</span>
                      <input
                        type="text"
                        data-add-provider-name
                        value={providerKey}
                        onChange={(e) => setProviderKey(e.target.value)}
                        className={`${modelFieldClass} mt-1 w-full font-mono`}
                      />
                    </label>
                    {/* A built-in service keeps its official address; a compatible service elsewhere is Other service. */}
                    {selectedService && (
                      <p data-add-custom-url-hint className="text-xs text-fw-text-muted sm:col-span-2">
                        {t('setup.models.add.customUrlHint', {
                          back: t('setup.models.add.back'),
                          other: t('setup.models.otherService'),
                          group: t('setup.models.add.groupLocal'),
                        })}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {yamlPreview && (
                <div className="rounded-lg border border-fw-border bg-fw-surface-sunken/30">
                  <button
                    type="button"
                    data-add-yaml-toggle
                    aria-expanded={showYaml}
                    onClick={() => setShowYaml((v) => !v)}
                    className="flex w-full items-center gap-2 px-3.5 py-2 text-left text-xs font-medium text-fw-text-strong hover:bg-fw-hover"
                  >
                    {showYaml ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    <span>{t('setup.models.add.preview')}</span>
                  </button>
                  {showYaml && (
                    <pre
                      data-add-yaml-preview
                      className="max-h-36 overflow-auto rounded-b-lg border-t border-fw-border bg-fw-code-surface p-3 font-mono text-xs text-fw-code-text"
                    >
                      {yamlPreview}
                    </pre>
                  )}
                </div>
              )}
            </>
          )}

          {validationError && (
            <div role="alert" data-add-validation-error className="rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">
              <ProviderFailureText {...validationError} />
            </div>
          )}
          {refused && (
            <div role="alert" data-add-key-refused className="flex flex-col gap-2 rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-small text-fw-danger sm:flex-row sm:items-start sm:justify-between">
              <ProviderFailureText message={refused.message} detail={refused.detail} />
              <button type="button" data-add-save-anyway disabled={submitting || busy} onClick={() => void handleConfirm(true)} className="fw-button fw-button-compact shrink-0">
                {t(mode === 'inline' ? 'setup.models.add.saveAnyway' : 'setup.models.add.addAnyway')}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  )

  const footerClass =
    mode === 'modal'
      ? 'flex flex-wrap items-center gap-2 border-t border-fw-border bg-fw-surface-sunken/50 px-5 py-3'
      : 'mt-4 flex flex-wrap items-center gap-3'
  const footer = step === 'connect' && (
    <div
      className={footerClass}
    >
      <span className="text-fw-small text-fw-text-muted">
        {mode === 'inline' && trimmedFilter && !idsToSave.length
          ? t('setup.models.add.needModel')
          : t('setup.models.add.addsCount', { count: idsToSave.length })}
      </span>
      <div className="flex-1" />
      {mode === 'modal' && onClose && (
        <button
          type="button"
          onClick={requestClose}
          className="h-9 rounded-lg border border-fw-border px-3 text-sm font-medium text-fw-text hover:bg-fw-hover"
        >
          {t('setup.models.sheet.cancel')}
        </button>
      )}
      <button
        type="button"
        data-add-confirm
        disabled={submitting || busy || idsToSave.length === 0}
        onClick={() => void handleConfirm()}
        className="fw-button fw-button-primary"
      >
        {checkingKey
          ? t('setup.models.add.checkingKey')
          : submitting || busy
          ? t('setup.models.saving')
          : mode === 'inline'
            ? t('setup.models.saveAndContinue')
            : t('setup.models.add.addButton')}
      </button>
    </div>
  )

  const planContent = !planShown ? null : account.signingIn ? (
    <div className={mode === 'modal' ? 'min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4' : 'space-y-4'}>
      <ChatGptBar onBack={closePlan} />
      <ChatGptSignInPanel account={account} onCancel={closePlan} onUseKey={closePlan} />
    </div>
  ) : (
    <ChatGptModels
      account={account}
      existing={existingChatGpt ? existingModelSet : null}
      firstRun={mode === 'inline'}
      busy={busy}
      footerClassName={footerClass}
      onBack={existingChatGpt ? undefined : closePlan}
      onClose={mode === 'modal' ? requestClose : undefined}
      onAdd={(models, model) => {
        if (existingProvider) onAddModels?.(existingProvider.key, models)
        else
          void onAddProvider?.({
            providerKey: uniqueProviderKey(CHATGPT_SERVICE, allEntryKeys),
            serviceId: CHATGPT_SERVICE,
            serviceDefaultProtocol: chatGpt?.providerType ?? null,
            providerType: chatGpt?.providerType ?? 'openai-responses',
            apiKey: '',
            requiresKey: false,
            // Written into the file, so the choice is visible and existing providers stay as they are.
            webSearch: true,
            models,
            defaultModelId: model,
            setAsDefault: mode === 'inline' || allEntryKeys.length === 0,
          })
      }}
    />
  )

  if (mode === 'inline') {
    return (
      <div data-first-run-add-flow className="space-y-4">
        {planContent ?? <>{body}{footer}</>}
      </div>
    )
  }

  return (
    <>
    <ModelDialog aria-labelledby="add-provider-title" data-add-provider-dialog onClose={requestClose}>
      {/* Anchored at the top, so content that grows or shrinks below never moves the controls above it. */}
      <div className="mt-[calc(5vh-1rem)] flex max-h-[90vh] w-full max-w-2xl flex-col self-start overflow-hidden rounded-xl border border-fw-border bg-fw-surface shadow-2xl">
        <div className="flex items-center justify-between border-b border-fw-border px-5 py-4">
          <h3 id="add-provider-title" className="text-base font-semibold text-fw-text-strong">
            {isAddModelsMode && existingProvider
              ? t('setup.models.add.addModelsTitle', { provider: existingProvider.key })
              : t('setup.models.add.title')}
          </h3>
          {onClose && (
            <button
              type="button"
              onClick={requestClose}
              aria-label={t('setup.models.sheet.cancel')} data-tooltip
              className="rounded-lg p-1.5 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        {planContent ?? <>{body}{footer}</>}
      </div>
    </ModelDialog>
    {closeConfirm}
    </>
  )
}
