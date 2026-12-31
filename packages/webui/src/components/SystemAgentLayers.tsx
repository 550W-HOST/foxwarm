// System › Agents inspector: the layers an Agent's system prompt is built from and the rule
// layers every one of its tool calls must pass.
import { useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { BookOpen, ChevronDown, ChevronRight, ExternalLink, FileText, FolderOpen, Pencil, ShieldCheck } from 'lucide-react'
import YAML from 'yaml'
import SimpleCodeEditor from './SimpleCodeEditor'
import PolicyExamples from './PolicyExamples'
import { OverlayOwnerVisible } from './menuPositioning'
import FileViewerDialog from './FileViewerDialog'
import { NodeFileViewer } from './CodeLinkMenu'
import type { NodeFileRef } from '../nodeFiles'
import { API_BASE_PATH } from '../config'
import { agentRulesYamlModelUri } from '../yamlDocumentUris'
import type { AgentMemoryFile, AgentRegistryEntry } from './SystemAgents'
import { expandedAgentRules, isAllowlistLayer, joinNames, RULE_META, type AgentRuleLayer } from '../agentPermissions'
import { t as translate } from '../i18n/core'
import { useI18n } from '../i18n/react'
import { AGENT_FILES_WORKSPACE, type CodeFolderTarget } from '../../../shared/src/codeFileTarget'

export type OpenInCode = (workspace: CodeFolderTarget, filePath?: string) => void

/** The installation's additions file and whether a read-only operator layer precedes it. */
export type InstallationPrompt = { path: string; exists: boolean; hasOperatorPrompt: boolean } | null

export function installationLocation(path: string, agentFiles: boolean): { workspace: CodeFolderTarget; path: string } {
  return agentFiles ? { workspace: { agentFiles: true, path: '/' }, path: '/00_SYSTEM.local.md' }
    : { workspace: { nodeId: 'master', path: path.replace(/[\\/][^\\/]*$/, '') }, path }
}

/** An inspector sub-section title; the same as `SYSTEM_INSPECTOR_HEADING_CLASS`. */
export const systemHeading = 'text-fw-control font-semibold text-fw-text-strong'
const linkButton = 'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-xs font-medium text-fw-accent hover:bg-fw-accent-surface disabled:opacity-50'

type Tone = 'neutral' | 'accent' | 'info' | 'warning' | 'danger' | 'success' | 'muted'
export const pill = (label: ReactNode, tone: Tone = 'neutral', title?: string) => {
  const tones: Record<Tone, string> = {
    neutral: 'bg-fw-neutral-surface text-fw-text dark:bg-fw-surface-raised',
    accent: 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40',
    info: 'bg-fw-info-surface text-fw-info dark:bg-fw-info-surface-strong/40',
    warning: 'bg-fw-warning-surface text-fw-warning dark:bg-fw-warning-surface-strong/40',
    danger: 'bg-fw-danger-surface text-fw-danger dark:bg-fw-danger-surface-strong/40',
    success: 'bg-fw-success-surface text-fw-success dark:bg-fw-success-surface-strong/40',
    muted: 'bg-fw-surface-sunken text-fw-text-muted',
  }
  return <span title={title} className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-medium ${tones[tone]}`}>{label}</span>
}

// ---------------------------------------------------------------------------------------------
// Prompt layers

/** Memory manifests of the Agents in a chain, reloaded when the chain changes. */
function useMemoryManifests(agentIds: string[]) {
  const key = agentIds.join('\u0000')
  const [manifests, setManifests] = useState<Record<string, { memoryRoot: string; files: AgentMemoryFile[] } | { error: string }>>({})
  useEffect(() => {
    let live = true
    void Promise.all(agentIds.map(async id => {
      try {
        const response = await fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(id)}/memory`)
        const payload = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(payload.error || translate('systemAgents.error.memoryQuery', { status: response.status }))
        return [id, { memoryRoot: String(payload.memoryRoot || ''), files: Array.isArray(payload.files) ? payload.files : [] }] as const
      } catch (cause) { return [id, { error: cause instanceof Error ? cause.message : String(cause) }] as const }
    })).then(rows => { if (live) setManifests(Object.fromEntries(rows)) })
    return () => { live = false }
  }, [key])
  return manifests
}

function LayerRow({ index, title, subtitle, badge, children, actions, name }: { index: number; title: ReactNode; subtitle?: ReactNode; badge?: ReactNode; children?: ReactNode; actions?: ReactNode; name: string }) {
  return (
    <li className="relative pl-8" data-prompt-layer={name}>
      <span className="absolute left-0 top-0.5 flex h-5 w-5 items-center justify-center rounded-full border border-fw-border bg-fw-surface text-[10px] font-semibold tabular-nums text-fw-text-muted">{index}</span>
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-fw-text-strong">{title}{badge}</div>
          {subtitle ? <div className="mt-0.5 text-xs text-fw-text-muted">{subtitle}</div> : null}
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
      {children ? <div className="mt-1.5">{children}</div> : null}
    </li>
  )
}

function FileLinks({ manifest, onOpen }: { manifest?: { memoryRoot: string; files: AgentMemoryFile[] } | { error: string }; onOpen: (root: string, file: AgentMemoryFile) => void }) {
  const { t } = useI18n()
  if (!manifest) return <div className="text-xs text-fw-text-muted">{t('common.loading')}</div>
  if ('error' in manifest) return <div className="text-xs text-fw-danger">{manifest.error}</div>
  if (!manifest.files.length) return <div className="text-xs text-fw-text-muted">{t('systemAgents.prompt.noFiles')}</div>
  return (
    <div className="flex flex-wrap gap-1.5">
      {manifest.files.map(file => (
        <button key={file.path} type="button" data-prompt-file={file.path} onClick={() => onOpen(manifest.memoryRoot, file)} title={t('systemAgents.prompt.viewFile', { file: file.path })} className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-fw-border bg-fw-surface px-2 py-1 font-mono text-[11px] text-fw-text-strong hover:border-fw-accent-border hover:text-fw-accent">
          <FileText className="h-3 w-3 shrink-0 text-fw-text-muted" /><span className="truncate">{file.path}</span>
        </button>
      ))}
    </div>
  )
}

type PromptText = { text: string | null; modelDependent: boolean }
type FrameworkPrompt = PromptText & { model: string | null; defaultModel: string | null; operatorPrompt?: PromptText }

/** Read-only view of the framework prompt text that currently applies to the Agent's new Sessions. */
export function FrameworkPromptDialog({ agentId, operator, onClose }: { agentId: string; operator: boolean; onClose: () => void }) {
  const { t, rich } = useI18n()
  const [prompt, setPrompt] = useState<FrameworkPrompt | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    void fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(agentId)}/framework-prompt`).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || translate('systemAgents.error.loadPrompt', { status: response.status }))
      if (live) setPrompt(payload)
    }).catch(cause => { if (live) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => { live = false }
  }, [agentId])
  const layer = operator ? prompt?.operatorPrompt : prompt
  const status = error ? <p role="alert" className="shrink-0 px-4 py-2 text-xs text-fw-danger">{error}</p>
    : prompt && layer?.text == null ? <p className="shrink-0 px-4 py-2 text-xs text-fw-text-muted">{t('systemAgents.framework.none')}</p>
    : prompt && layer?.modelDependent ? <p data-framework-prompt-model={prompt.model || ''} className="shrink-0 border-b border-fw-border-muted px-4 py-2 text-xs text-fw-text-muted">{rich('systemAgents.framework.modelDependent', { model: <span className="font-mono text-fw-text-strong">{prompt.model || prompt.defaultModel || t('systemAgents.framework.noModel')}</span> })}</p>
    : null
  return <FileViewerDialog title={operator ? t('systemAgents.prompt.operator') : t('systemAgents.framework.title')} content={{ kind: 'text', text: layer?.text || '', language: 'markdown', loading: !prompt && !error }} status={status} onClose={onClose} />
}

/**
 * The order an Agent's system prompt is built in. Memory files open in the file viewer, which
 * needs no Code installation, with Open in Code for editing; folders and the installation
 * additions open in Code.
 */
export function PromptLayers({ agent, installation, agentFiles, onOpen, onCreateInstallation, onShowAgent }: {
  agent: AgentRegistryEntry
  installation: InstallationPrompt
  agentFiles: boolean
  onOpen: OpenInCode
  onCreateInstallation: () => Promise<void>
  onShowAgent: (agentId: string) => void
}) {
  const { t, rich } = useI18n()
  const chain = agent.inheritanceChain?.length ? agent.inheritanceChain : [agent.id]
  const manifests = useMemoryManifests(chain)
  const inherited = chain.filter(id => id !== agent.id)
  const [preview, setPreview] = useState<'framework' | 'operator' | null>(null)
  const [viewing, setViewing] = useState<{ file: NodeFileRef; openInCode: () => void } | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const openInstallation = () => {
    if (!installation) return
    const target = installationLocation(installation.path, agentFiles)
    onOpen(target.workspace, target.path)
  }
  const openMemory = (id: string, memoryRoot: string, file?: AgentMemoryFile) => {
    if (agentFiles) onOpen({ agentFiles: true, path: `/${id}` }, `/${id}/memory${file ? '/' + file.path : ''}`)
    else onOpen({ nodeId: 'master', path: memoryRoot }, file?.absolutePath)
  }
  const viewMemory = (id: string, memoryRoot: string, file: AgentMemoryFile) => setViewing({
    file: agentFiles ? { nodeId: AGENT_FILES_WORKSPACE, path: `/${id}/memory/${file.path}` } : { nodeId: 'master', path: file.absolutePath },
    openInCode: () => { setViewing(null); openMemory(id, memoryRoot, file) },
  })
  const create = async () => {
    setCreating(true); setError('')
    try { await onCreateInstallation() } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) } finally { setCreating(false) }
  }
  let index = 0
  return (
    <>
      <ol className="space-y-4" data-prompt-layers>
        <LayerRow name="framework" index={++index} title={t('systemAgents.framework.title')} badge={pill(t('systemAgents.prompt.builtIn'), 'muted')} subtitle={t('systemAgents.prompt.frameworkSubtitle')}
          actions={<button type="button" data-prompt-framework-view className={linkButton} onClick={() => setPreview('framework')}><BookOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.viewFramework')}</button>} />
        {installation?.hasOperatorPrompt && <LayerRow name="operator" index={++index} title={t('systemAgents.prompt.operator')} badge={pill(t('systemAgents.prompt.readOnly'), 'muted')}
          actions={<button type="button" data-prompt-operator-view className={linkButton} onClick={() => setPreview('operator')}><BookOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.viewFramework')}</button>} />}
        <LayerRow name="installation" index={++index} title={t('systemAgents.prompt.installation')} badge={pill(t('systemAgents.prompt.everyAgent'), 'neutral')}
          subtitle={<span className="font-mono text-[11px]">agents/00_SYSTEM.local.md</span>}
          actions={installation ? installation.exists
            ? <button type="button" data-prompt-installation-open className={linkButton} onClick={openInstallation}><ExternalLink className="h-3.5 w-3.5" />{t('systemAgents.prompt.openInCode')}</button>
            : <button type="button" data-prompt-installation-create disabled={creating} className={linkButton} onClick={() => { void create() }}><ExternalLink className="h-3.5 w-3.5" />{creating ? t('systemAgents.prompt.creating') : t('systemAgents.prompt.createInCode')}</button>
            : null}>
          {installation && !installation.exists ? <div className="text-xs text-fw-text-muted">{t('systemAgents.prompt.notCreated')}</div> : null}
          {error ? <div role="alert" className="text-xs text-fw-danger">{error}</div> : null}
        </LayerRow>
        {inherited.map(id => {
          const manifest = manifests[id]
          return (
            <LayerRow key={id} name={`memory:${id}`} index={++index}
              title={<>{rich('systemAgents.prompt.memoryOf', { agent: <button type="button" className="text-fw-accent hover:underline" onClick={() => onShowAgent(id)}>{id}</button> })}</>}
              badge={pill(t('systemAgents.prompt.inherited'), 'neutral')}
              actions={manifest && 'memoryRoot' in manifest ? <button type="button" className={linkButton} onClick={() => openMemory(id, manifest.memoryRoot)}><FolderOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.folder')}</button> : null}>
              <FileLinks manifest={manifest} onOpen={(root, file) => viewMemory(id, root, file)} />
            </LayerRow>
          )
        })}
        <LayerRow name={`memory:${agent.id}`} index={++index} title={<>{t('systemAgents.prompt.memoryOf', { agent: agent.id })}</>} badge={pill(t('systemAgents.prompt.thisAgent'), 'accent')}
          actions={<button type="button" className={linkButton} onClick={() => openMemory(agent.id, agent.memoryRoot)}><FolderOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.folder')}</button>}>
          <FileLinks manifest={manifests[agent.id]} onOpen={(root, file) => viewMemory(agent.id, root, file)} />
        </LayerRow>
      </ol>
      {preview && <FrameworkPromptDialog agentId={agent.id} operator={preview === 'operator'} onClose={() => setPreview(null)} />}
      {viewing && <NodeFileViewer file={viewing.file} onOpenInCode={viewing.openInCode} onClose={() => setViewing(null)} />}
    </>
  )
}

// ---------------------------------------------------------------------------------------------
// Rule layers

type Rule = Record<string, unknown>

const flow = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(flow).join(', ')
  if (value && typeof value === 'object') return '{ ' + Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${flow(item)}`).join(', ') + ' }'
  return String(value)
}

const actionTone = (action: unknown): Tone => action === 'deny' ? 'danger' : action === 'ask' ? 'warning' : 'success'

export function RuleList({ rules, emptyText, selfOnlyRules }: { rules: unknown[]; emptyText: string; selfOnlyRules?: number[] }) {
  const { t } = useI18n()
  if (!rules.length) return <div className="rounded-lg border border-dashed border-fw-border px-3 py-2 text-xs text-fw-text-muted">{emptyText}</div>
  return (
    <ol className="divide-y divide-fw-border-muted overflow-hidden rounded-lg border border-fw-border bg-fw-surface" data-rule-list>
      {rules.map((raw, index) => {
        const rule = (raw && typeof raw === 'object' ? raw : {}) as Rule
        const id = String(rule.id ?? `rule ${index + 1}`)
        const selectors = Object.entries(rule).filter(([key]) => !RULE_META.includes(key))
        return (
          <li key={index} className="px-3 py-2" data-rule-id={id}>
            <div className="flex min-w-0 items-center gap-2">
              {pill(String(rule.action ?? 'allow'), actionTone(rule.action))}
              <span className="min-w-0 truncate font-mono text-[11px] text-fw-text-strong">{rule.id === undefined ? t('systemAgents.rules.numbered', { number: index + 1 }) : id}</span>
              {rule.enabled === false ? pill(t('systemAgents.rules.disabled'), 'muted') : null}
              {selfOnlyRules?.includes(index) && pill(t('toolAuthorization.selfOnly'), 'warning')}
            </div>
            <div className="mt-1 font-mono text-[11px] leading-5 text-fw-text-muted">
              {selectors.length ? selectors.map(([key, value]) => <div key={key} className="break-words"><span className="text-fw-text">{key}</span> {flow(value)}</div>) : <div>{t('systemAgents.rules.everyCall')}</div>}
            </div>
            {rule.reason ? <div className="mt-0.5 text-xs text-fw-text-muted">{String(rule.reason)}</div> : null}
          </li>
        )
      })}
    </ol>
  )
}

/** Whether a stored Agent rule layer uses the `{ script, data? }` object form. */
export const isScriptRuleLayer = (rules: unknown): rules is { script: string; data?: unknown } =>
  !!rules && typeof rules === 'object' && !Array.isArray(rules)

const layerPill = (rules: unknown[], allowlist = isAllowlistLayer(rules)) =>
  allowlist ? pill(translate('systemAgents.pill.allowlist'), 'warning') : rules.length ? pill(translate('systemAgents.pill.rules', { count: rules.length }), 'neutral') : pill(translate('systemAgents.pill.noRules'), 'muted')

/**
 * The creator ancestors whose Sessions may replace an Agent's layer, if any. The introduction names
 * who may change every layer.
 */
function whoMayChange(agents: Map<string, AgentRegistryEntry>, id: string) {
  const ancestors = (agents.get(id)?.creatorChain || [id]).slice(0, -1)
  return ancestors.length ? translate('systemAgents.rules.changedByAncestors', { names: joinNames(ancestors) }) : null
}

type InstallationPolicy = { rules: unknown[]; selfOnlyRules?: number[]; defaultAction: string; scripted?: boolean; error?: string } | { loadError: string }

/** Window event: the installation policy was saved in this page. */
export const INSTALLATION_RULES_CHANGED = 'foxwarm:installation-rules-changed'

/** The global policy's rules, read-only, from Setup › Authorization's route: read again when saved there and whenever this section is shown again. */
function useInstallationPolicy() {
  const visible = useContext(OverlayOwnerVisible)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const refresh = () => setGeneration(value => value + 1)
    window.addEventListener(INSTALLATION_RULES_CHANGED, refresh)
    return () => window.removeEventListener(INSTALLATION_RULES_CHANGED, refresh)
  }, [])
  const [policy, setPolicy] = useState<InstallationPolicy | null>(null)
  useEffect(() => {
    if (!visible) return
    let live = true
    void fetch(`${API_BASE_PATH}/setup/authorization`).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || translate('systemAgents.error.loadRules', { status: response.status }))
      if (payload.error) return { rules: [], defaultAction: 'deny', error: String(payload.error) }
      if (Array.isArray(payload.expandedRules)) {
        return {
          rules: payload.expandedRules,
          selfOnlyRules: payload.selfOnlyRules,
          defaultAction: String(payload.defaultAction || 'allow'),
          scripted: payload.scripted === true,
        }
      }
      const document = payload.exists ? YAML.parse(String(payload.yaml || '')) || {} : {}
      return { rules: Array.isArray(document.rules) ? document.rules : [], defaultAction: String(document.defaultAction || 'allow') }
    }).then(next => { if (live) setPolicy(next) }).catch(cause => { if (live) setPolicy({ loadError: cause instanceof Error ? cause.message : String(cause) }) })
    return () => { live = false }
  }, [visible, generation])
  return policy
}

function ReadOnlyLayer({ name, title, kind, who, action, children }: { name: string; title: ReactNode; kind: ReactNode; who?: string | null; action: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <li className="rounded-lg border border-fw-border bg-fw-surface-sunken/60 px-3 py-2" data-rule-layer={name}>
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open} className="flex min-w-0 items-start gap-1.5 text-left">
          {open ? <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fw-text-muted" /> : <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fw-text-muted" />}
          <span className="min-w-0"><span className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-fw-text-strong">{title} {kind}</span>{who ? <span className="mt-0.5 block text-[11px] text-fw-text-muted">{who}</span> : null}</span>
        </button>
        {action}
      </div>
      {open ? <div className="mt-2">{children}</div> : null}
    </li>
  )
}

function parseLayerYaml(text: string): AgentRuleLayer {
  let parsed: unknown
  try { parsed = text.trim() ? YAML.parse(text) : [] } catch (cause) { throw new Error(`YAML: ${cause instanceof Error ? cause.message : String(cause)}`) }
  if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) {
    return parsed as AgentRuleLayer
  }
  throw new Error(translate('systemAgents.error.rulesShape', { shape: '{ script, data? }' }))
}

function looksScriptedAgentYaml(text: string): boolean {
  try {
    const parsed = YAML.parse(text)
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed)
  } catch {
    return /^\s*script\s*:/m.test(text)
  }
}

function OwnLayerEditor({ agent, onSave }: { agent: AgentRegistryEntry; onSave: (rules: AgentRuleLayer) => Promise<void> }) {
  const { t } = useI18n()
  const scripted = isScriptRuleLayer(agent.rules)
  const expanded = useMemo(() => expandedAgentRules(agent), [agent])
  const original = useMemo(() => {
    if (isScriptRuleLayer(agent.rules)) return YAML.stringify(agent.rules)
    return Array.isArray(agent.rules) && agent.rules.length ? YAML.stringify(agent.rules) : ''
  }, [agent.rules])
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(original)
  const [inserted, setInserted] = useState<{ line: number; column: number } | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [preview, setPreview] = useState<{ rules: unknown[]; error?: string } | null>(null)
  useEffect(() => { setText(original); setEditing(false); setError(''); setPreview(null) }, [agent.id, original])

  const editorHasScript = useMemo(() => scripted || looksScriptedAgentYaml(text), [scripted, text])

  const runPreview = async () => {
    setPreviewing(true); setError('')
    try {
      const parsed = parseLayerYaml(text)
      const response = await fetch(`${API_BASE_PATH}/agents/rules/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules: parsed }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        setPreview({ rules: [], error: data.error || translate('systemAgents.error.preview') })
      } else {
        setPreview({ rules: Array.isArray(data.expandedRules) ? data.expandedRules : [] })
      }
    } catch (cause) {
      setPreview({ rules: [], error: cause instanceof Error ? cause.message : String(cause) })
    } finally {
      setPreviewing(false)
    }
  }

  const save = async () => {
    setSaving(true); setError('')
    try {
      const parsed = parseLayerYaml(text)
      await onSave(parsed)
      setPreview(null)
      setEditing(false)
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { setSaving(false) }
  }
  if (!editing) return (
    <>
      {agent.rulesError ? (
        <div role="alert" data-rule-error className="rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">
          {t('systemAgents.rules.invalid', { error: agent.rulesError })}
        </div>
      ) : (
        <>
          {scripted ? <div className="mb-1.5 text-[11px] font-medium text-fw-text-muted" data-rule-expanded-label>{t('systemAgents.rules.expanded')}</div> : null}
          <RuleList rules={expanded} emptyText={scripted ? t('systemAgents.rules.emptyGenerated') : t('systemAgents.rules.emptyOwn')} />
        </>
      )}
      <div className="mt-2 flex justify-end"><button type="button" data-rule-edit onClick={() => setEditing(true)} className="fw-button fw-button-compact"><Pencil className="h-3.5 w-3.5" />{t('systemAgents.rules.edit')}</button></div>
    </>
  )
  return (
    <div data-rule-editor>
      <div className="mb-2"><PolicyExamples text={text} shape="layer" nodeId={agent.defaultNode ?? undefined} disabled={saving} onInsert={(next, at) => { setText(next); setInserted(at) }} /></div>
      <div className="overflow-hidden rounded-lg border border-fw-accent-border"><SimpleCodeEditor value={text} onChange={setText} revealRequest={inserted} language="yaml" height={280} modelUri={agentRulesYamlModelUri(agent.id)} ariaLabel={t('systemAgents.rules.editorLabel', { agent: agent.id })} /></div>
      {error ? <div className="mt-2 rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger" role="alert" data-rule-error>{error}</div> : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {editorHasScript ? (
          <button type="button" data-rule-preview disabled={previewing} onClick={() => { void runPreview() }} className="fw-button fw-button-compact mr-auto">
            {previewing ? t('systemAgents.rules.previewing') : t('systemAgents.rules.preview')}
          </button>
        ) : null}
        <button type="button" data-rule-cancel onClick={() => { setText(original); setEditing(false); setError(''); setPreview(null) }} className="fw-button fw-button-compact">{t('common.cancel')}</button>
        <button type="button" data-rule-save disabled={saving || text === original} onClick={() => { void save() }} className="fw-button fw-button-primary fw-button-compact">{saving ? t('common.saving') : t('systemAgents.rules.save')}</button>
      </div>
      {preview ? (
        <div className="mt-3 rounded-lg border border-fw-border bg-fw-surface-sunken/60 p-2.5" data-rule-expanded-preview>
          <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-fw-text-strong">
            <span>{t('systemAgents.rules.expanded')}</span>
            {preview.error ? pill(t('systemAgents.pill.invalid'), 'danger') : layerPill(preview.rules)}
          </div>
          {preview.error ? (
            <div role="alert" className="rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">{preview.error}</div>
          ) : (
            <RuleList rules={preview.rules} emptyText={t('systemAgents.rules.noneGenerated')} />
          )}
        </div>
      ) : null}
    </div>
  )
}

/**
 * The layers every tool call of the Agent must pass, in evaluation order: the installation
 * policy, each creator ancestor's layer, then the Agent's own, which is the only one edited here.
 */
export function RuleLayers({ agent, agents, onSave, onShowAgent, onOpenSetupAuthorization }: {
  agent: AgentRegistryEntry
  agents: AgentRegistryEntry[]
  onSave: (rules: AgentRuleLayer) => Promise<void>
  onShowAgent: (agentId: string) => void
  onOpenSetupAuthorization?: () => void
}) {
  const { t } = useI18n()
  const byId = useMemo(() => new Map(agents.map(item => [item.id, item])), [agents])
  const installation = useInstallationPolicy()
  const chain = agent.creatorChain || [agent.id]
  const openAgent = (id: string) => <button type="button" className={linkButton} onClick={() => onShowAgent(id)}>{t('systemAgents.rules.openAgent')}<ChevronRight className="h-3 w-3" /></button>
  const ownExpanded = expandedAgentRules(agent)
  return (
    <div data-rule-layers>
      <p className="text-fw-small text-fw-text-muted">{t('systemAgents.rules.intro')}</p>
      <p data-rule-management className="mb-3 mt-1.5 text-fw-small text-fw-text-muted">{t('systemAgents.rules.management')}</p>
      {agent.creatorChain === null ? <p role="alert" className="mb-3 rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">{t('systemAgents.rules.noCreators')}</p> : null}
      <ol className="space-y-2">
        <ReadOnlyLayer name="installation" title={<><ShieldCheck className="h-3.5 w-3.5 text-fw-text-muted" />{t('systemAgents.rules.installation')}</>}
          kind={!installation ? null : 'loadError' in installation ? pill(t('common.unavailable'), 'muted') : installation.error ? pill(t('systemAgents.pill.invalid'), 'danger') : <>{installation.scripted ? pill(t('systemAgents.pill.script'), 'neutral') : null}{layerPill(installation.rules, installation.defaultAction === 'deny')}</>}
          action={onOpenSetupAuthorization ? <button type="button" data-rule-installation-setup className={linkButton} onClick={onOpenSetupAuthorization}>{t('systemAgents.rules.editInSetup')}<ChevronRight className="h-3 w-3" /></button> : null}>
          {!installation ? <div className="text-xs text-fw-text-muted">{t('common.loading')}</div>
            : 'loadError' in installation ? <div role="alert" className="text-xs text-fw-danger">{installation.loadError}</div>
            : installation.error ? <div role="alert" className="text-xs text-fw-danger">{installation.error}</div>
            : <>
              <RuleList rules={installation.rules} selfOnlyRules={installation.selfOnlyRules} emptyText={t('systemAgents.rules.none')} />
              {installation.defaultAction !== 'allow' ? <div className="mt-1.5 text-xs text-fw-text-muted" data-rule-default-action>{t('systemAgents.rules.defaultAction', { action: installation.defaultAction })}</div> : null}
            </>}
        </ReadOnlyLayer>
        {chain.slice(0, -1).map(id => {
          const entry = byId.get(id)
          const rules = expandedAgentRules(entry)
          const scripted = isScriptRuleLayer(entry?.rules)
          return (
            <ReadOnlyLayer key={id} name={id} title={<>{t('systemAgents.rules.from', { agent: id })}</>} kind={<>{scripted ? pill(t('systemAgents.pill.script'), 'neutral') : null}{entry?.rulesError ? pill(t('systemAgents.pill.invalid'), 'danger') : layerPill(rules)}</>} who={whoMayChange(byId, id)} action={openAgent(id)}>
              {entry?.rulesError ? <div role="alert" className="text-xs text-fw-danger">{entry.rulesError}</div> : <RuleList rules={rules} emptyText={t('systemAgents.rules.none')} />}
            </ReadOnlyLayer>
          )
        })}
        <li className="rounded-lg border border-fw-accent-border bg-fw-surface px-3 py-2.5" data-rule-layer="own">
          <div className="mb-2 min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold text-fw-text-strong">
              {agent.id}
              {isScriptRuleLayer(agent.rules) ? pill(t('systemAgents.pill.script'), 'neutral') : null}
              {agent.rulesError ? pill(t('systemAgents.pill.invalid'), 'danger') : layerPill(ownExpanded)}
            </div>
            {chain.length > 1 ? <div className="mt-0.5 text-[11px] text-fw-text-muted">{whoMayChange(byId, agent.id)}</div> : null}
          </div>
          <OwnLayerEditor agent={agent} onSave={onSave} />
        </li>
      </ol>
    </div>
  )
}
