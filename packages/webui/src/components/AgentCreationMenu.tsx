import { isMember } from '../memberAccess'
import { createPortal } from 'react-dom'
import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { OverlayOwnerVisible } from './menuPositioning'
import { useConfirm } from './ConfirmDialog'
import { same } from '../agentPermissions'
import { ArrowLeft, ChevronDown, Plus, Snowflake, X } from 'lucide-react'
import FrozenAgentLine from './FrozenAgentLine'
import { makeApiUrl } from '../config'
import { AgentCreationUnknownError, AgentIdTakenError, AgentPartlyCreatedError } from '../createAgent'
import { agentDisplayName, agentStartLocation, childStartLocation, repeatedAgentNames, runtimeChoices, validateAgentId, validateSessionId, type AgentCreationRequest, type AgentSummary, type RuntimeChoice, type SessionRuntimeSelection } from '../agentCreation'
import { parseAgentDefaultNode, parseWebUiNodeTargets, type WebUiNodeTarget } from '../nodeTargets'
import AgentSettingsFields, { agentCreationRequest, DEFAULT_CREATION_CHOICES, EMPTY_AGENT_SETTINGS, nodeDisplayName, unfinishedCreationChoice, useStartNode, type AgentCreationChoices, type AgentSettingsDraft } from './AgentSettingsFields'
import AgentTemplateFields, { isFolderProblem, startingNode, templateCreationRequest, templateDraft, templateNode, templateProblem, type AgentTemplateDraft, type NodeListState, type TemplateProblem } from './AgentTemplateFields'
import { WarningNote } from './AgentPermissionPicker'
import { isFinishedTemporary } from '../temporaryAgents'
import { notifyAgentsChanged } from '../agentTransfers'
import { checkFolder, createFolder } from '../nodeFolders'
import Select from './Select'
import { useI18n } from '../i18n/react'
import { recordDirectoryMasterNode, useMasterNodeOffered } from '../masterNode'
import { tooltip } from '../tooltip'
import type { ManagementSection } from '../management/sections'
import type { AgentTemplate } from '../agentTemplates'

const AgentTemplateChooser = lazy(() => import('./AgentTemplateChooser'))

type CreationMode = 'agent' | 'session'
const NO_NODES: WebUiNodeTarget[] = []
/** Opens the New session dialog for a child of an existing Session. */
/** Presets for the New session dialog: an Agent, and optionally the parent of a child Session. */
export interface SessionCreationRequest {
  agent?: string
  /** The parent of a child Session; a child in the parent's Agent starts on the parent's Node. */
  parent?: { sessionId: string; label: string; agent?: string; node?: string | null }
}

interface AgentCreationMenuProps {
  agents: AgentSummary[]
  currentAgent?: string
  compact?: boolean
  triggerLabel?: string
  triggerClassName?: string
  onCreateAgent: (request: AgentCreationRequest) => Promise<void>
  /** Shows an Agent in Management: its Rules after a Custom creation, or one whose creation stopped halfway. */
  onShowAgent: (agentId: string, tab?: 'overview' | 'rules') => void
  onCreateSession: (agentId: string, sessionId?: string, runtime?: SessionRuntimeSelection, parentSessionId?: string, cwd?: string) => Promise<void>
  /** Opens the Management section where something a template needs is set up. */
  onOpenSection?: (section: ManagementSection) => void
  creationRequest?: SessionCreationRequest | null
  onCreationRequestHandled?: () => void
  /**
   * With only the `main` Agent and no alternative runtime, the trigger creates a Session
   * directly and a separate options control opens the full dialog.
   */
  directCreate?: boolean
  optionsTriggerClassName?: string
  /** `agent`: the trigger opens New agent on its own, and closing it doesn't fall back to New session. */
  kind?: 'session' | 'agent'
}

export default function AgentCreationMenu({
  agents: allAgents,
  currentAgent,
  compact = false,
  triggerLabel,
  triggerClassName,
  onCreateAgent,
  onShowAgent,
  onCreateSession,
  onOpenSection,
  creationRequest,
  onCreationRequestHandled,
  directCreate = false,
  optionsTriggerClassName,
  kind = 'session',
}: AgentCreationMenuProps) {
  const { t, rich } = useI18n()
  const visible = useContext(OverlayOwnerVisible)
  const { confirm: confirmDiscard, dialog: discardDialog } = useConfirm()
  const [mode, setMode] = useState<CreationMode | null>(null)
  // New agent opened from the New session dialog goes back to it; opened directly, it just closes.
  const [agentOnly, setAgentOnly] = useState(false)
  const [agentId, setAgentId] = useState('')
  const [agentSettings, setAgentSettings] = useState<AgentSettingsDraft>(EMPTY_AGENT_SETTINGS)
  const [agentChoices, setAgentChoices] = useState<AgentCreationChoices>(DEFAULT_CREATION_CHOICES)
  // New agent starts by choosing a purpose; the form follows: a template's questions, or the plain form when this is null.
  const [choosing, setChoosing] = useState(false)
  const [fromTemplate, setFromTemplate] = useState<AgentTemplateDraft | null>(null)
  const [searchesWeb, setSearchesWeb] = useState<boolean | null>(null)
  const [templateRefusal, setTemplateRefusal] = useState<{ kind: TemplateProblem } | null>(null)
  const [takenIds, setTakenIds] = useState<string[]>([])
  const [initialDraft, setInitialDraft] = useState<{ agentId: string; settings: AgentSettingsDraft; choices: AgentCreationChoices; template: AgentTemplateDraft | null }>({ agentId: '', settings: EMPTY_AGENT_SETTINGS, choices: DEFAULT_CREATION_CHOICES, template: null })
  // Set when the Agent was created but a later step failed; the form can't be submitted again.
  const [partlyCreated, setPartlyCreated] = useState<AgentPartlyCreatedError | null>(null)
  // The ID of a request that got no answer: the Agent may exist, so another attempt keeps the ID.
  const [attemptedId, setAttemptedId] = useState<string | null>(null)
  const [nodes, setNodes] = useState<WebUiNodeTarget[]>(() => parseWebUiNodeTargets({ nodes: [] }))
  // Undefined until the Node directory has answered.
  const [installDefaultNode, setInstallDefaultNode] = useState<string | null | undefined>(undefined)
  const [nodeList, setNodeList] = useState<NodeListState>('loading')
  const [nodeListAttempt, setNodeListAttempt] = useState(0)
  // What an earlier opening read may have changed since.
  const currentNodes = nodeList === 'ready' ? nodes : NO_NODES
  const currentDefault = nodeList === 'ready' ? installDefaultNode : undefined
  // The folder someone asked to create, until it is known to be there.
  const wantedFolder = useRef<{ node: string | null; path: string } | null>(null)
  const masterOffered = useMasterNodeOffered()
  const [sessionAgent, setSessionAgent] = useState('')
  // Finished temporary Agents aren't offered for new Sessions, unless one was asked for by name.
  const [requestedAgent, setRequestedAgent] = useState('')
  const agents = useMemo(() => allAgents.filter(agent => !isFinishedTemporary(agent) || agent.id === requestedAgent), [allAgents, requestedAgent])
  const repeatedNames = useMemo(() => repeatedAgentNames(agents), [agents])
  const [sessionId, setSessionId] = useState('')
  const [runtime, setRuntime] = useState<SessionRuntimeSelection>('foxwarm')
  // Null until edited: the field then follows the selected Agent's default directory.
  const [cwdDraft, setCwdDraft] = useState<string | null>(null)
  const [externalChoices, setExternalChoices] = useState<RuntimeChoice[]>(() => runtimeChoices(null))
  const selectedExternal = externalChoices.find(choice => choice.value === runtime)
  const runtimeUnavailable = runtime !== 'foxwarm' && selectedExternal?.available !== true
  const [parent, setParent] = useState<SessionCreationRequest['parent'] | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  // Unknown until checked; the dialog stays the default while an alternative runtime may exist.
  const [alternativeRuntime, setAlternativeRuntime] = useState<boolean | null>(null)
  const [creatingDirectly, setCreatingDirectly] = useState(false)
  // Session ID, runtime and working directory are rarely changed; they wait behind More options.
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const agentFormRef = useRef<HTMLDivElement>(null)
  const sessionIdInputRef = useRef<HTMLInputElement>(null)
  const createButtonRef = useRef<HTMLButtonElement>(null)
  const newAgentButtonRef = useRef<HTMLButtonElement>(null)

  const defaultAgent = agents.some(agent => agent.id === currentAgent)
    ? currentAgent!
    : agents[0]?.id || ''

  useEffect(() => {
    if (!mode || !visible || choosing) return
    const timer = window.setTimeout(() => {
      // Someone already typing in another field keeps the focus; what they type next belongs there.
      if (document.activeElement?.matches('form[role="dialog"] :is(input, textarea)')) return
      if (mode === 'agent') agentFormRef.current?.querySelector<HTMLElement>('input, textarea')?.focus()
      else if (agents.length > 0) createButtonRef.current?.focus()
      else newAgentButtonRef.current?.focus()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [mode, visible, choosing])

  useEffect(() => {
    if (!mode || !visible) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || loading || discardDialog) return
      // Otherwise this press would also cancel the question it opens.
      event.preventDefault()
      void closeDialog()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  })

  // Node names for the start location and the agent settings; read once per opening.
  const open = mode !== null
  useEffect(() => {
    if (!open || isMember()) return
    const controller = new AbortController()
    setNodeList('loading')
    void fetch(makeApiUrl('/nodes'), { signal: controller.signal })
      .then(response => { if (!response.ok) throw new Error(); return response.json() })
      .then(payload => {
        if (controller.signal.aborted) return
        const listed = parseWebUiNodeTargets(payload), installDefault = parseAgentDefaultNode(payload)
        recordDirectoryMasterNode(payload)
        setNodes(listed)
        setInstallDefaultNode(installDefault)
        setNodeList('ready')
        // A form that opened before the answer starts with the Node it would have had.
        const filled = (draft: AgentTemplateDraft | null) => draft && !draft.defaultNode ? { ...draft, defaultNode: templateDraft(draft.source, listed, installDefault).defaultNode } : draft
        setFromTemplate(filled)
        setInitialDraft(initial => ({ ...initial, template: filled(initial.template) }))
      })
      .catch(() => { if (!controller.signal.aborted) setNodeList('failed') })
    return () => controller.abort()
  }, [open, nodeListAttempt])

  useEffect(() => {
    if (mode !== 'session') return
    if (agents.some(agent => agent.id === sessionAgent)) return
    setSessionAgent(defaultAgent)
  }, [agents, defaultAgent, mode, sessionAgent])

  useEffect(() => {
    if (mode !== 'session' || isMember()) return
    const controller = new AbortController()
    // External runtimes stay unavailable until this opening's check confirms them.
    setExternalChoices(runtimeChoices(null))
    void fetch(makeApiUrl('/setup/status'), { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (!controller.signal.aborted) setExternalChoices(runtimeChoices(payload?.capabilities))
      })
      .catch(() => {})
    return () => controller.abort()
  }, [mode])

  useEffect(() => {
    if (!directCreate || isMember()) return
    const controller = new AbortController()
    void fetch(makeApiUrl('/setup/status'), { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (payload && !controller.signal.aborted) setAlternativeRuntime(runtimeChoices(payload.capabilities).some(choice => choice.available))
      })
      .catch(() => {})
    return () => controller.abort()
  }, [directCreate])

  const direct = directCreate && alternativeRuntime === false && agents.length === 1 && agents[0].id === 'main'
  // The options control still opens the dialog, which explains the freeze and offers Unfreeze.
  const directFrozen = direct && !!agents[0].frozenForTransfer

  const createDirectly = async () => {
    if (creatingDirectly) return
    setCreatingDirectly(true)
    try {
      await onCreateSession('main')
    } catch (cause) {
      // Show the failure where the user can adjust the request and retry.
      openSessionModal()
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setCreatingDirectly(false)
    }
  }

  const openSessionModal = (request: SessionCreationRequest | null = null) => {
    // Another window or an Agent may have created Agents since; the ones known so far show meanwhile.
    notifyAgentsChanged()
    setMode('session')
    setParent(request?.parent || null)
    setRequestedAgent(request?.agent || '')
    setSessionAgent(request?.agent && allAgents.some(agent => agent.id === request.agent) ? request.agent : defaultAgent)
    setSessionId('')
    setRuntime('foxwarm')
    setCwdDraft(null)
    setMoreOptionsOpen(false)
    setExternalChoices(runtimeChoices(null))
    setError('')
  }

  useEffect(() => {
    if (!creationRequest) return
    openSessionModal(creationRequest)
    onCreationRequestHandled?.()
  }, [creationRequest])

  const openAgentModal = (standalone = false) => {
    setAgentOnly(standalone)
    setMode('agent')
    setExternalChoices(runtimeChoices(null))
    startDraft('', EMPTY_AGENT_SETTINGS, DEFAULT_CREATION_CHOICES)
    setChoosing(true)
    setPartlyCreated(null)
  }

  const startDraft = (id: string, settings: AgentSettingsDraft, choices: AgentCreationChoices, template: AgentTemplateDraft | null = null) => {
    setAgentId(id); setAgentSettings(settings); setAgentChoices(choices); setFromTemplate(template)
    setInitialDraft({ agentId: id, settings, choices, template })
    setTemplateRefusal(null)
    setAttemptedId(null)
    wantedFolder.current = null
    setChoosing(false)
    setError('')
  }

  const chooseTemplate = (template: AgentTemplate | null, searchesWeb: boolean | null) => {
    setSearchesWeb(searchesWeb)
    startDraft('', EMPTY_AGENT_SETTINGS, DEFAULT_CREATION_CHOICES, template && templateDraft(template, currentNodes, currentDefault))
  }

  // What was filled in on New agent; one that was already created has nothing left to lose.
  const agentDirty = mode === 'agent' && !partlyCreated
    && !choosing && (agentId !== initialDraft.agentId || !same(agentSettings, initialDraft.settings) || !same(agentChoices, initialDraft.choices) || !same(fromTemplate, initialDraft.template))
  const discardAgent = async () => !agentDirty || await confirmDiscard({ title: t('agentCreation.discard.title'), body: t('agentCreation.discard.body'), confirmLabel: t('management.channels.discard'), cancelLabel: t('management.channels.keepEditing') })
  const backToTemplates = async () => { if (!loading && await discardAgent()) { setError(''); setChoosing(true) } }

  const openSection = onOpenSection && ((section: ManagementSection) => { setMode(null); onOpenSection(section) })

  const templateStart = useStartNode(fromTemplate ? templateNode(fromTemplate) : '', nodes, installDefaultNode)
  const refuseTemplate = (kind: TemplateProblem) => {
    const { source, agentId: id } = fromTemplate!
    setTemplateRefusal({ kind })
    // The form says these where they are.
    if (isFolderProblem(kind) || kind === 'nodeList') return
    setError(kind === 'name' || kind === 'answer' || kind === 'directory'
      ? t('agentCreation.error.fillIn', { field: (kind === 'name' ? source.nameLabel : kind === 'answer' ? source.fieldLabel : source.directoryLabel) ?? t('agentCreation.settings.cwd') })
      : kind === 'directoryPath' ? t('agentCreation.error.fullPath')
      : kind === 'node' ? !startNodeOfTemplate ? t('agentCreation.error.needsNode') : startNodeOfTemplate !== 'master' ? t('agentCreation.error.otherNode', { node: nodeDisplayName(nodes, startNodeOfTemplate) }) : source.masterLabel ? t('agentCreation.error.nodeOrMaster', { choice: source.masterLabel }) : t('agentCreation.error.node')
      : kind === 'agentIdTaken' ? t('agentCreation.error.agentIdTaken')
      : kind === 'agentId' ? validateAgentId(id ?? '') ?? ''
      : t('agentCreation.error.permissionSource'))
  }

  const startNodeOfTemplate = nodeList === 'ready' ? startingNode(templateStart.startNode, nodes) : undefined
  /** The draft with its directory looked at and written out in full, or null when that refused it. */
  const withFolder = async (draft: AgentTemplateDraft, make: boolean): Promise<AgentTemplateDraft | null> => {
    if (!draft.defaultCwd.trim()) return draft
    const node = startNodeOfTemplate ?? null
    const { state, path } = await checkFolder(node, draft.defaultCwd)
    const checked = path === draft.defaultCwd ? draft : { ...draft, defaultCwd: path }
    setFromTemplate(checked)
    const refuse = (kind: TemplateProblem) => { refuseTemplate(kind); return null }
    if (state === 'folder') return checked
    if (state === 'noHome') return refuse('directoryNoHome')
    if (state === 'notFolder') return refuse('directoryNotFolder')
    if (state === 'noAccess') return refuse('directoryNoAccess')
    // Whoever asked for the folder gets no Agent without it, however the form is submitted next.
    if (make || wantedFolder.current?.node === node && wantedFolder.current.path === path) {
      wantedFolder.current = { node, path }
      const made = node ? await createFolder(node, path) : 'notMade'
      if (made === 'made') wantedFolder.current = null
      return made === 'made' ? checked : refuse(made === 'noAccess' ? 'directoryNoAccess' : 'directoryNotMade')
    }
    // A Node that doesn't answer holds up only `~`, which stands for nothing without it.
    return state === 'missing' ? refuse('directoryMissing') : checked
  }

  // The Agent of an attempt without an answer doesn't change the suggestions for the same form.
  const formAgents = useMemo(() => attemptedId ? allAgents.filter(agent => agent.id !== attemptedId) : allAgents, [allAgents, attemptedId])
  const keepAttempt = (id: string) => {
    setAttemptedId(id)
    setFromTemplate(draft => draft && { ...draft, agentId: id })
  }
  const maybeCreated = mode === 'agent' && !choosing && attemptedId !== null && ((fromTemplate ? fromTemplate.agentId?.trim() || attemptedId : agentId.trim()) === attemptedId)
    ? allAgents.find(agent => agent.id === attemptedId) : undefined

  /** Creates the Agent of a template. An ID nobody typed gives way to the next free one. */
  const createFromTemplate = async (draft: AgentTemplateDraft): Promise<AgentCreationRequest> => {
    for (let taken = takenIds; ; ) {
      const request = templateCreationRequest(draft, formAgents, taken)
      try {
        await onCreateAgent(request)
        return request
      } catch (cause) {
        if (cause instanceof AgentCreationUnknownError) keepAttempt(request.agentId)
        if (!(cause instanceof AgentIdTakenError) || draft.agentId?.trim() || request.agentId === attemptedId || taken.length >= 50) throw cause
        setTakenIds(taken = [...taken, request.agentId])
      }
    }
  }

  const closeDialog = async () => {
    if (loading) return
    if (!await discardAgent()) return
    setError('')
    if (mode === 'agent' && !agentOnly && !partlyCreated) {
      setMode('session')
      return
    }
    setMode(null)
    window.setTimeout(() => triggerRef.current?.focus(), 0)
  }

  /** Whether a typed ID belongs to an Agent that was there before this form asked for one. */
  const listedBefore = (id: string | null) => !!id?.trim() && id.trim() !== attemptedId && allAgents.some(agent => agent.id === id.trim())

  const submit = async (makeFolder = false) => {
    if (maybeCreated) return
    setError('')
    setTemplateRefusal(null)

    if (mode === 'agent' && fromTemplate) {
      const problem = templateProblem(fromTemplate, startNodeOfTemplate)
      if (problem) return refuseTemplate(problem)
      if (listedBefore(fromTemplate.agentId)) return refuseTemplate('agentIdTaken')
    } else if (mode === 'agent') {
      const validationError = validateAgentId(agentId)
      if (validationError) return setError(validationError)
      if (listedBefore(agentId)) return setError(t('agentCreation.error.agentIdTaken'))
      const unfinished = unfinishedCreationChoice(agentSettings, agentChoices)
      if (unfinished) return setError(unfinished === 'memory' ? t('agentCreation.error.memorySource') : t('agentCreation.error.permissionSource'))
    } else if (mode === 'session') {
      if (!sessionAgent) return setError(t('agentCreation.error.chooseAgent'))
      // The server refuses new Sessions in an Agent frozen for transfer; the line above Create says so.
      if (selectedAgentFrozen) return
      if (runtimeUnavailable) {
        return setError(t('agentCreation.error.runtimeUnavailable', { name: selectedExternal?.label ?? runtime }))
      }
      const validationError = validateSessionId(sessionId)
      if (validationError) return setError(validationError)
    } else {
      return
    }

    setLoading(true)
    try {
      if (mode === 'agent') {
        const draft = fromTemplate && await withFolder(fromTemplate, makeFolder)
        if (fromTemplate && !draft) return
        const request = draft ? await createFromTemplate(draft) : agentCreationRequest(agentId, agentSettings, agentChoices)
        if (!fromTemplate) await onCreateAgent(request).catch(cause => { if (cause instanceof AgentCreationUnknownError) setAttemptedId(request.agentId); throw cause })
        if (request.editRules) onShowAgent(request.agentId, 'rules')
      } else {
        // Only a directory other than the one the Session would start in is sent.
        const cwd = cwdDraft?.trim() || ''
        // A Session that starts without a Node has no field, so no directory is sent for it.
        await onCreateSession(sessionAgent, sessionId.trim() || undefined, runtime, parent?.sessionId, startNode !== null && cwd && cwd !== (startLocation?.cwd || '') ? cwd : undefined)
      }
      setMode(null)
    } catch (cause) {
      if (cause instanceof AgentPartlyCreatedError) setPartlyCreated(cause)
      else if (cause instanceof AgentIdTakenError && fromTemplate) refuseTemplate('agentIdTaken')
      else setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  const selectedAgentDescription = mode === 'session' ? agents.find(agent => agent.id === sessionAgent)?.description?.trim() || '' : ''
  const selectedAgentFrozen = mode === 'session' && !!agents.find(agent => agent.id === sessionAgent)?.frozenForTransfer
  const selectedAgent = agents.find(agent => agent.id === sessionAgent)
  const startLocation = mode !== 'session' ? null
    : parent && parent.agent === sessionAgent ? childStartLocation(selectedAgent, parent.node, installDefaultNode, masterOffered)
      : agentStartLocation(selectedAgent, installDefaultNode, masterOffered)
  // Without a start location the Session starts on master, if there is one.
  const startNode = startLocation ? startLocation.node : masterOffered === false ? null : 'master'

  if (isMember() && agents.length === 0) return null
  return (
    <div className="relative flex">
      {discardDialog}
      <button
        ref={triggerRef}
        type="button"
        onClick={() => { if (kind === 'agent') openAgentModal(true); else if (direct) void createDirectly(); else openSessionModal() }}
        disabled={creatingDirectly || directFrozen}
        className={`${triggerClassName ?? (compact
          ? 'inline-flex items-center justify-center rounded-lg border border-fw-border-strong px-2 transition-colors bg-fw-neutral-surface text-fw-text hover:bg-fw-hover dark:bg-fw-surface-raised/60 dark:text-fw-text-strong dark:hover:bg-fw-hover'
          : 'inline-flex h-8 w-8 items-center justify-center rounded-lg text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text-muted dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse transition')}${direct ? ' rounded-r-none' : ''}`}
        {...tooltip({ detail: kind !== 'agent' && directFrozen ? t('agentCreation.frozen') : undefined })}
        aria-label={kind === 'agent' ? t('agentCreation.title.agent') : t('sidebar.newSession')}
        aria-haspopup={direct ? undefined : 'dialog'}
        data-new-session-direct={direct || undefined}
      >
        <Plus className="h-4 w-4" />
        {triggerLabel && <span className="management-action-label">{triggerLabel}</span>}
      </button>
      {direct && (
        <button
          type="button"
          onClick={() => openSessionModal()}
          className={`${optionsTriggerClassName ?? 'inline-flex h-8 w-5 items-center justify-center rounded-lg text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong transition'} rounded-l-none`}
          data-tooltip
          aria-label={t('sidebar.newSessionOptions')}
          aria-haspopup="dialog"
          aria-expanded={mode !== null}
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      )}

      {mode && visible && createPortal(
        <div className={`fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-fw-overlay/40 p-4 ${mode === 'agent' && choosing ? 'max-sm:p-0' : ''}`} role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) void closeDialog()
        }}>
          {mode === 'agent' && choosing ? <Suspense fallback={null}>
            <AgentTemplateChooser nodes={nodes} initial={fromTemplate?.source.id} canCopy={allAgents.length > 0} onChoose={chooseTemplate}
              onCopyAgent={() => startDraft('', EMPTY_AGENT_SETTINGS, { ...DEFAULT_CREATION_CHOICES, memory: 'copy', permissions: { preset: 'agent', source: null } })}
              onClose={() => void closeDialog()} closeLabel={t(agentOnly ? 'agentCreation.close' : 'agentCreation.backToSession')}
              onOpenSection={openSection} />
          </Suspense> : <>
          {/* The scroll padding keeps a field that gets focus clear of the button bar, also when the bar shows an error. */}
          <form onSubmit={event => { event.preventDefault(); void submit() }} role="dialog" aria-modal="true" aria-labelledby="creation-dialog-title" className={`scroll-pb-32 max-h-[calc(100dvh-2rem)] w-full min-w-0 ${mode === 'agent' && fromTemplate ? 'max-w-[520px]' : 'max-w-md'} overflow-y-auto rounded-fw-lg border border-fw-border bg-fw-surface p-5 shadow-fw-float`}>
            <div className="mb-4 flex items-center gap-3">
              {mode === 'agent' && !partlyCreated ? <button type="button" data-agent-template-back onClick={() => void backToTemplates()} disabled={loading} aria-label={t('agentCreation.templates.back')} data-tooltip className="foxwarm-touch-target foxwarm-touch-target-28 -ml-1 -mr-1 rounded-md p-1 text-fw-text-muted hover:bg-fw-hover disabled:opacity-50"><ArrowLeft className="h-5 w-5" /></button> : null}
              <h2 id="creation-dialog-title" className="min-w-0 flex-1 text-lg font-semibold text-fw-text-strong">{mode === 'agent' ? fromTemplate ? t('agentCreation.templates.title', { template: fromTemplate.source.name }) : t('agentCreation.title.agent') : parent ? t('agentCreation.title.childSession') : t('agentCreation.title.session')}</h2>
              <button type="button" onClick={() => void closeDialog()} disabled={loading} className="foxwarm-touch-target foxwarm-touch-target-28 rounded-md p-1 text-fw-text-muted hover:bg-fw-hover disabled:opacity-50 dark:text-fw-text-muted dark:hover:bg-fw-hover" aria-label={mode === 'agent' && !agentOnly && !partlyCreated ? t('agentCreation.backToSession') : t('agentCreation.close')} data-tooltip>
                <X className="h-5 w-5" />
              </button>
            </div>

            {mode === 'agent' && partlyCreated ? (
              <div role="alert" data-agent-partly-created={partlyCreated.agentId}>
                <WarningNote>
                  <p className="font-medium">{t('agentCreation.partly.title', { agent: partlyCreated.agentId })}</p>
                  <p>{t(partlyCreated.step === 'timer' ? 'agentCreation.partly.timer' : 'agentCreation.partly.body')}</p>
                  <p>{partlyCreated.message}</p>
                </WarningNote>
              </div>
            ) : mode === 'agent' && fromTemplate ? (
              <div ref={agentFormRef}>
                <AgentTemplateFields value={fromTemplate} onChange={next => { setFromTemplate(next); setTemplateRefusal(null); setError('') }} agents={formAgents} takenIds={takenIds} nodes={currentNodes} nodeList={nodeList} onRetryNodes={() => setNodeListAttempt(attempt => attempt + 1)} installDefaultNode={currentDefault} searchesWeb={searchesWeb} problem={templateRefusal} onMakeFolder={() => void submit(true)}
                  onOpenSection={openSection && (section => void discardAgent().then(confirmed => { if (confirmed) openSection(section) }))} disabled={loading} />
              </div>
            ) : mode === 'agent' ? (
              <div ref={agentFormRef} className="space-y-4">
                <AgentSettingsFields value={agentSettings} onChange={next => { setAgentSettings(next); setError('') }} idField={(
                  <label className="block text-fw-control font-medium text-fw-text-strong">
                    {t('agentCreation.agentId')}
                    <input value={agentId} onChange={event => setAgentId(event.target.value)} autoComplete="off" placeholder="my-agent" data-agent-id className="fw-field mt-1" />
                    <span className="mt-1 block text-fw-small font-normal text-fw-text-muted">{t('agentCreation.agentIdHint')}</span>
                  </label>
                )} creation={{ value: agentChoices, onChange: next => { setAgentChoices(next); setError('') } }} agentId={agentId} agents={allAgents} nodes={nodes} installDefaultNode={installDefaultNode} disabled={loading} />
              </div>
            ) : (
              <div className="space-y-4">
                {/* Someone with many Agents knows this. */}
                {!parent && !isMember() && agents.length <= 2 ? <p data-creation-explained className="text-fw-small text-fw-text-muted">{t('agentCreation.sessionExplained')}</p> : null}
                {parent && (
                  <p className="min-w-0 truncate text-sm text-fw-text-muted" data-creation-parent={parent.sessionId} title={parent.sessionId}>
                    {rich('agentCreation.parent', { parent: <span className="font-medium text-fw-text-strong">{parent.label}</span> })}
                  </p>
                )}
                <fieldset disabled={loading} className="min-w-0">
                  <legend className="text-sm font-medium text-fw-text-strong">{t('agentCreation.agent')}</legend>
                  <div className="mt-2 flex min-w-0 flex-wrap gap-2" aria-label={t('agentCreation.chooseAgent')}>
                    {agents.map(agent => {
                      const selected = agent.id === sessionAgent
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          aria-pressed={selected}
                          title={agent.description ? `${agent.id}\n${agent.description}` : agent.id}
                          data-creation-agent={agent.id}
                          onClick={() => {
                            setSessionAgent(agent.id)
                            setError('')
                          }}
                          className={`inline-flex min-w-0 max-w-full items-center rounded-full border px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/30 ${selected
                            ? 'border-fw-accent-border bg-fw-accent-surface text-fw-accent dark:border-fw-accent-border/70 dark:bg-fw-accent-surface-strong/40 dark:text-fw-accent'
                            : 'border-fw-border-strong bg-fw-surface-sunken text-fw-text hover:border-fw-accent-border hover:bg-fw-hover hover:text-fw-text-strong dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text dark:hover:border-fw-accent-border/70 dark:hover:bg-fw-hover dark:hover:text-fw-text-strong'}`}
                        >
                          <span className="min-w-0 max-w-full truncate">{agentDisplayName(agent.id, agent)}</span>
                          {repeatedNames.has(agentDisplayName(agent.id, agent)) ? <span data-creation-agent-id className="ml-1.5 min-w-0 truncate font-mono text-fw-small font-normal opacity-80">{agent.id}</span> : null}
                          {agent.frozenForTransfer && <Snowflake data-creation-agent-frozen className="ml-1.5 h-3.5 w-3.5 shrink-0 text-fw-info" aria-label={t('systemAgents.row.frozenForTransfer')} />}
                        </button>
                      )
                    })}
                    {!isMember() && <button
                      ref={newAgentButtonRef}
                      type="button"
                      onClick={() => openAgentModal()}
                      data-creation-new-agent
                      className="inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-sm font-medium border border-dashed border-fw-border-strong bg-fw-surface-sunken text-fw-text-muted transition-colors hover:border-fw-accent-border hover:bg-fw-hover hover:text-fw-accent focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/30 dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-muted dark:hover:border-fw-accent-border/70 dark:hover:bg-fw-hover dark:hover:text-fw-accent"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />{t('agentCreation.title.agent')}
                    </button>}
                  </div>
                  {agents.length === 0 && <p className="mt-2 text-xs text-fw-text-muted">{t('agentCreation.noAgents')}</p>}
                  {selectedAgentFrozen && <FrozenAgentLine data-creation-agent-frozen-notice className="mt-2" agent={sessionAgent} label={agentDisplayName(sessionAgent, agents.find(agent => agent.id === sessionAgent))} />}
                  {selectedAgentDescription && (
                    <p data-creation-agent-description className="mt-2 line-clamp-3 whitespace-pre-line text-xs leading-5 text-fw-text">{selectedAgentDescription}</p>
                  )}
                  {!isMember() && startLocation && (
                    <p data-creation-start-location className="mt-2 min-w-0 truncate text-xs text-fw-text-muted" title={startLocation.cwd || undefined}>
                      {startLocation.node === null ? t('composer.node.none') : t('agentCreation.startsOn', { node: nodeDisplayName(nodes, startLocation.node) })}
                      {startLocation.cwd && <> · <span className="font-mono">{startLocation.cwd}</span></>}
                    </p>
                  )}
                </fieldset>
                {!isMember() && <details data-creation-more-options open={moreOptionsOpen} onToggle={event => setMoreOptionsOpen(event.currentTarget.open)}>
                  <summary className="cursor-pointer select-none text-sm font-medium text-fw-text hover:text-fw-text-strong">{t('agentCreation.moreOptions')}</summary>
                  <div className="mt-3 space-y-4">
                <label className="block text-sm font-medium text-fw-text-strong">
                  {t('agentCreation.sessionId')} <span className="font-normal text-fw-text-muted">{t('agentCreation.optional')}</span>
                  <input ref={sessionIdInputRef} value={sessionId} onChange={event => setSessionId(event.target.value)} autoComplete="off" placeholder={t('agentCreation.sessionIdPlaceholder')} className="mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-strong" />
                </label>
                <label className="block text-sm font-medium text-fw-text-strong">
                  {t('agentCreation.runtime')}
                  <Select aria-label={t('agentCreation.runtimeLabel')} value={runtime} onChange={value => setRuntime(value)} className="mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 font-normal text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-strong" options={[
                    { value: 'foxwarm', label: 'Foxwarm' },
                    ...externalChoices.map(choice => ({ value: choice.value, label: choice.available ? choice.label : t('agentCreation.runtimeUnavailableOption', { name: choice.label }), disabled: !choice.available })),
                  ]} />
                </label>
                {startNode !== null && <label className="block text-sm font-medium text-fw-text-strong">
                  {t('agentCreation.settings.cwd')}
                  <input data-creation-cwd value={cwdDraft ?? (startLocation?.cwd || '')} onChange={event => setCwdDraft(event.target.value)} placeholder={t('agentCreation.sessionCwdPlaceholder', { node: nodeDisplayName(nodes, startNode) })} spellCheck={false} autoComplete="off" className="mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 font-mono text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 dark:border-fw-border-strong dark:bg-fw-canvas dark:text-fw-text-strong" />
                </label>}
                  </div>
                </details>}
              </div>
            )}

            {/* A refusal because the Agent is frozen is the line under the Agents, with Unfreeze. */}
            {/* The buttons and a refusal stay in view while a long form scrolls. */}
            <div className="sticky -bottom-5 -mx-5 -mb-5 mt-1 bg-fw-surface px-5 pb-5 pt-3">
            {maybeCreated ? <div role="alert" data-agent-maybe-created={maybeCreated.id} className="mb-3">
              <WarningNote>
                <p className="font-medium">{t('agentCreation.maybe.title', { agent: agentDisplayName(maybeCreated.id, maybeCreated) })}</p>
                <p>{t('agentCreation.maybe.body')}</p>
                <button type="button" data-agent-view-created onClick={() => { setMode(null); onShowAgent(maybeCreated.id) }} className="font-medium underline">{t('agentCreation.partly.view')}</button>
              </WarningNote>
            </div> : null}
            {error && !maybeCreated && !selectedAgentFrozen && <div role="alert" className="mb-3 rounded-fw-md bg-fw-danger-surface px-3 py-2 text-fw-control text-fw-danger dark:bg-fw-danger-surface-strong/40">{error}</div>}

            <div className="flex justify-end gap-2">
              {mode === 'agent' && partlyCreated ? <>
                <button type="button" onClick={closeDialog} className="fw-button">{t('common.close')}</button>
                <button type="button" data-agent-view-created onClick={() => { setMode(null); onShowAgent(partlyCreated.agentId) }} className="fw-button fw-button-primary">{t('agentCreation.partly.view')}</button>
              </> : <>
              <button type="button" onClick={closeDialog} disabled={loading} className="fw-button">{t('common.cancel')}</button>
              <button ref={createButtonRef} type="submit" disabled={loading || !!maybeCreated || (mode === 'session' && (agents.length === 0 || runtimeUnavailable || selectedAgentFrozen))} className="fw-button fw-button-primary">
                {loading ? t('agentCreation.creating') : t('agentCreation.create')}
              </button>
              </>}
            </div>
            </div>
          </form></>}
        </div>, document.body,
      )}
    </div>
  )
}

