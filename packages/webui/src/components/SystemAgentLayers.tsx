// System › Agents inspector: the layers an Agent's system prompt is built from and the rule
// layers every one of its tool calls must pass.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { BookOpen, ChevronDown, ChevronRight, ExternalLink, FileText, FolderOpen, Pencil, Save, ShieldCheck } from 'lucide-react'
import YAML from 'yaml'
import SimpleCodeEditor from './SimpleCodeEditor'
import FileViewerDialog from './FileViewerDialog'
import { API_BASE_PATH } from '../config'
import { normalizeCodePath } from '../vscodeWeb'
import { agentRulesYamlModelUri } from '../yamlDocumentUris'
import type { AgentMemoryFile, AgentRegistryEntry } from './SystemAgents'
import { t as translate } from '../i18n/core'
import { useI18n } from '../i18n/react'
import type { CodeFolderTarget } from '../../../shared/src/codeFileTarget'

export type OpenInCode = (workspace: CodeFolderTarget, filePath?: string) => void

/** Installation-wide sources, from `GET /api/agents` `prompt`. */
export type PromptSources = {
  agentFiles: boolean
  installation: { path: string; exists: boolean }
  sharedSkills: { path: string; exists: boolean }
}

export function installationLocation(path: string, agentFiles: boolean): { workspace: CodeFolderTarget; path: string } {
  return agentFiles ? { workspace: { agentFiles: true, path: '/' }, path: '/00_SYSTEM.local.md' }
    : { workspace: { nodeId: 'master', path: path.replace(/[\\/][^\\/]*$/, '') }, path }
}

/** Names in running text: "a", "a and b", "a, b and c" (in English). */
export const joinNames = (names: string[]) => names.length > 1 ? translate('systemAgents.names.last', { names: names.slice(0, -1).join(translate('systemAgents.names.separator')), last: names.at(-1)! }) : names[0] || ''

export const systemHeading = 'text-[11px] font-semibold uppercase tracking-[0.12em] text-fw-text-muted'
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
        <button key={file.path} type="button" data-prompt-file={file.path} onClick={() => onOpen(manifest.memoryRoot, file)} title={t('systemAgents.prompt.openFile', { file: file.path })} className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-fw-border bg-fw-surface px-2 py-1 font-mono text-[11px] text-fw-text-strong hover:border-fw-accent-border hover:text-fw-accent">
          <FileText className="h-3 w-3 shrink-0 text-fw-text-muted" /><span className="truncate">{file.path}</span>
        </button>
      ))}
    </div>
  )
}

type FrameworkPrompt = { text: string | null; modelDependent: boolean; model: string | null; defaultModel: string | null }

/** Read-only view of the framework prompt text that currently applies to the Agent's new Sessions. */
export function FrameworkPromptDialog({ agentId, onClose }: { agentId: string; onClose: () => void }) {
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
  const status = error ? <p role="alert" className="shrink-0 px-4 py-2 text-xs text-fw-danger">{error}</p>
    : prompt && prompt.text === null ? <p className="shrink-0 px-4 py-2 text-xs text-fw-text-muted">{t('systemAgents.framework.none')}</p>
    : prompt?.modelDependent ? <p data-framework-prompt-model={prompt.model || ''} className="shrink-0 border-b border-fw-border-muted px-4 py-2 text-xs text-fw-text-muted">{rich('systemAgents.framework.modelDependent', { model: <span className="font-mono text-fw-text-strong">{prompt.model || prompt.defaultModel || t('systemAgents.framework.noModel')}</span> })}</p>
    : null
  return <FileViewerDialog title={t('systemAgents.framework.title')} content={{ kind: 'text', text: prompt?.text || '', language: 'markdown', loading: !prompt && !error }} status={status} onClose={onClose} />
}

function SharedSkillsFolder({ folder, agentFiles, onOpen }: { folder: PromptSources['sharedSkills']; agentFiles: boolean; onOpen: OpenInCode }) {
  const { t } = useI18n()
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState(false)
  const [error, setError] = useState('')
  const exists = folder.exists || created
  const open = async () => {
    const path = agentFiles ? folder.path : normalizeCodePath(folder.path) ?? folder.path
    if (!exists) {
      setCreating(true); setError('')
      try {
        const query = new URLSearchParams(agentFiles ? { agentFiles: path } : { nodeId: 'master', path })
        const response = await fetch(`${API_BASE_PATH}/vscode-web/fs/create-directory?${query}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        })
        if (!response.ok) {
          const payload = await response.json().catch(() => ({}))
          throw new Error(payload.message || payload.error || t('common.requestFailed', { status: response.status }))
        }
        setCreated(true)
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        return
      } finally { setCreating(false) }
    }
    onOpen(agentFiles ? { agentFiles: true, path } : { nodeId: 'master', path })
  }
  return <div className="mt-5 border-t border-fw-border-muted pt-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="flex items-center gap-1.5 text-[13px] font-medium text-fw-text-strong"><FolderOpen className="h-4 w-4" />{t('systemAgents.prompt.sharedSkills')}{pill(t('systemAgents.prompt.everyAgent'), 'neutral')}</span>
      <button type="button" className={linkButton} data-shared-skills={exists ? 'open' : 'create'} disabled={creating} onClick={() => void open()}>
        <ExternalLink className="h-3.5 w-3.5" />{creating ? t('systemAgents.prompt.creating') : exists ? t('systemAgents.prompt.openInCode') : t('systemAgents.prompt.createInCode')}
      </button>
    </div>
    {error && <div role="alert" className="text-xs text-fw-danger">{error}</div>}
  </div>
}

/** The order an Agent's system prompt is built in. Files open in Code. */
export function PromptLayers({ agent, sources, onOpen, onCreateInstallation, onShowAgent }: {
  agent: AgentRegistryEntry
  sources: PromptSources | null
  onOpen: OpenInCode
  onCreateInstallation: () => Promise<void>
  onShowAgent: (agentId: string) => void
}) {
  const { t, rich } = useI18n()
  const { installation, sharedSkills, agentFiles = false } = sources || {}
  const chain = agent.inheritanceChain?.length ? agent.inheritanceChain : [agent.id]
  const manifests = useMemoryManifests(chain)
  const inherited = chain.filter(id => id !== agent.id)
  const [frameworkOpen, setFrameworkOpen] = useState(false)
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
  const create = async () => {
    setCreating(true); setError('')
    try { await onCreateInstallation() } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) } finally { setCreating(false) }
  }
  let index = 0
  return (
    <>
      <ol className="space-y-4" data-prompt-layers>
        <LayerRow name="framework" index={++index} title={t('systemAgents.framework.title')} badge={pill(t('systemAgents.prompt.builtIn'), 'muted')} subtitle={t('systemAgents.prompt.frameworkSubtitle')}
          actions={<button type="button" data-prompt-framework-view className={linkButton} onClick={() => setFrameworkOpen(true)}><BookOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.viewFramework')}</button>} />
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
              <FileLinks manifest={manifest} onOpen={(root, file) => openMemory(id, root, file)} />
            </LayerRow>
          )
        })}
        <LayerRow name={`memory:${agent.id}`} index={++index} title={<>{t('systemAgents.prompt.memoryOf', { agent: agent.id })}</>} badge={pill(t('systemAgents.prompt.thisAgent'), 'accent')}
          actions={<button type="button" className={linkButton} onClick={() => openMemory(agent.id, agent.memoryRoot)}><FolderOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.folder')}</button>}>
          <FileLinks manifest={manifests[agent.id]} onOpen={(root, file) => openMemory(agent.id, root, file)} />
        </LayerRow>
      </ol>
      {sharedSkills && <SharedSkillsFolder folder={sharedSkills} agentFiles={agentFiles} onOpen={onOpen} />}
      {frameworkOpen ? <FrameworkPromptDialog agentId={agent.id} onClose={() => setFrameworkOpen(false)} /> : null}
    </>
  )
}

// ---------------------------------------------------------------------------------------------
// Rule layers

type Rule = Record<string, unknown>
const RULE_META = ['id', 'action', 'reason', 'approval', 'enabled']

const flow = (value: unknown): string => {
  if (Array.isArray(value)) return value.map(flow).join(', ')
  if (value && typeof value === 'object') return '{ ' + Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${flow(item)}`).join(', ') + ' }'
  return String(value)
}

const actionTone = (action: unknown): Tone => action === 'deny' ? 'danger' : action === 'ask' ? 'warning' : 'success'

export function RuleList({ rules, emptyText }: { rules: unknown[]; emptyText: string }) {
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

const expandedRulesOf = (agent?: AgentRegistryEntry): unknown[] => {
  if (!agent) return []
  if (Array.isArray(agent.expandedRules)) return agent.expandedRules
  return Array.isArray(agent.rules) ? agent.rules : []
}

/** A layer whose last rule is a selector-free deny admits only what its earlier rules allow. */
export const isAllowlistLayer = (rules: unknown[]) => {
  if (!Array.isArray(rules)) return false
  const last = rules.at(-1) as Rule | undefined
  return !!last && last.action === 'deny' && last.enabled !== false && Object.keys(last).every(key => RULE_META.includes(key))
}

const layerPill = (rules: unknown[], allowlist = isAllowlistLayer(rules)) =>
  allowlist ? pill(translate('systemAgents.pill.allowlist'), 'warning') : rules.length ? pill(translate('systemAgents.pill.rules', { count: rules.length }), 'neutral') : pill(translate('systemAgents.pill.noRules'), 'muted')

/** Who may replace an Agent's layer: administrators, and Sessions of its strict creator ancestors. */
function whoMayChange(agents: Map<string, AgentRegistryEntry>, id: string) {
  const ancestors = (agents.get(id)?.creatorChain || [id]).slice(0, -1)
  return ancestors.length ? translate('systemAgents.rules.changedByAncestors', { names: joinNames(ancestors) }) : translate('systemAgents.rules.changedByAdmins')
}

type InstallationPolicy = { rules: unknown[]; defaultAction: string; scripted?: boolean; error?: string } | { loadError: string }

/** The global policy's rules, read-only, from Setup › Authorization's route. */
function useInstallationPolicy() {
  const [policy, setPolicy] = useState<InstallationPolicy | null>(null)
  useEffect(() => {
    let live = true
    void fetch(`${API_BASE_PATH}/setup/authorization`).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || translate('systemAgents.error.loadRules', { status: response.status }))
      if (payload.error) return { rules: [], defaultAction: 'deny', error: String(payload.error) }
      if (Array.isArray(payload.expandedRules)) {
        return {
          rules: payload.expandedRules,
          defaultAction: String(payload.defaultAction || 'allow'),
          scripted: payload.scripted === true,
        }
      }
      const document = payload.exists ? YAML.parse(String(payload.yaml || '')) || {} : {}
      return { rules: Array.isArray(document.rules) ? document.rules : [], defaultAction: String(document.defaultAction || 'allow') }
    }).then(next => { if (live) setPolicy(next) }).catch(cause => { if (live) setPolicy({ loadError: cause instanceof Error ? cause.message : String(cause) }) })
    return () => { live = false }
  }, [])
  return policy
}

function ReadOnlyLayer({ name, title, kind, who, action, children }: { name: string; title: ReactNode; kind: ReactNode; who: string; action: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <li className="rounded-lg border border-fw-border bg-fw-surface-sunken/60 px-3 py-2" data-rule-layer={name}>
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open} className="flex min-w-0 items-start gap-1.5 text-left">
          {open ? <ChevronDown className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fw-text-muted" /> : <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fw-text-muted" />}
          <span className="min-w-0"><span className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-fw-text-strong">{title} {kind}</span><span className="mt-0.5 block text-[11px] text-fw-text-muted">{who}</span></span>
        </button>
        {action}
      </div>
      {open ? <div className="mt-2">{children}</div> : null}
    </li>
  )
}

function parseLayerYaml(text: string): unknown[] | { script: string; data?: unknown } {
  let parsed: unknown
  try { parsed = text.trim() ? YAML.parse(text) : [] } catch (cause) { throw new Error(`YAML: ${cause instanceof Error ? cause.message : String(cause)}`) }
  if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) {
    return parsed as unknown[] | { script: string; data?: unknown }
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

function OwnLayerEditor({ agent, onSave }: { agent: AgentRegistryEntry; onSave: (rules: unknown[] | { script: string; data?: unknown }) => Promise<void> }) {
  const { t } = useI18n()
  const scripted = isScriptRuleLayer(agent.rules)
  const expanded = useMemo(() => expandedRulesOf(agent), [agent])
  const original = useMemo(() => {
    if (isScriptRuleLayer(agent.rules)) return YAML.stringify(agent.rules)
    return Array.isArray(agent.rules) && agent.rules.length ? YAML.stringify(agent.rules) : ''
  }, [agent.rules])
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(original)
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
      <div className="mt-2 flex justify-end"><button type="button" data-rule-edit onClick={() => setEditing(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-fw-border px-2.5 py-1.5 text-xs font-medium text-fw-text-strong hover:bg-fw-hover"><Pencil className="h-3.5 w-3.5" />{t('systemAgents.rules.edit')}</button></div>
    </>
  )
  return (
    <div data-rule-editor>
      <div className="overflow-hidden rounded-lg border border-fw-accent-border"><SimpleCodeEditor value={text} onChange={setText} language="yaml" height={280} modelUri={agentRulesYamlModelUri(agent.id)} ariaLabel={t('systemAgents.rules.editorLabel', { agent: agent.id })} /></div>
      {error ? <div className="mt-2 rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger" role="alert" data-rule-error>{error}</div> : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {editorHasScript ? (
          <button type="button" data-rule-preview disabled={previewing} onClick={() => { void runPreview() }} className="rounded-lg border border-fw-border px-3 py-1.5 text-xs font-medium text-fw-text-strong hover:bg-fw-hover disabled:opacity-40">
            {previewing ? t('systemAgents.rules.previewing') : t('systemAgents.rules.preview')}
          </button>
        ) : null}
        <button type="button" data-rule-cancel onClick={() => { setText(original); setEditing(false); setError(''); setPreview(null) }} className="rounded-lg px-3 py-1.5 text-xs text-fw-text hover:bg-fw-hover">{t('common.cancel')}</button>
        <button type="button" data-rule-save disabled={saving || text === original} onClick={() => { void save() }} className="inline-flex items-center gap-1.5 rounded-lg bg-fw-accent px-3 py-1.5 text-xs font-medium text-fw-accent-text disabled:opacity-40"><Save className="h-3.5 w-3.5" />{saving ? t('systemAgents.saving') : t('systemAgents.rules.save')}</button>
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
  onSave: (rules: unknown[] | { script: string; data?: unknown }) => Promise<void>
  onShowAgent: (agentId: string) => void
  onOpenSetupAuthorization?: () => void
}) {
  const { t } = useI18n()
  const byId = useMemo(() => new Map(agents.map(item => [item.id, item])), [agents])
  const installation = useInstallationPolicy()
  const chain = agent.creatorChain || [agent.id]
  const openAgent = (id: string) => <button type="button" className={linkButton} onClick={() => onShowAgent(id)}>{t('systemAgents.rules.openAgent')}<ChevronRight className="h-3 w-3" /></button>
  const ownExpanded = expandedRulesOf(agent)
  return (
    <div data-rule-layers>
      <p className="mb-3 text-xs leading-5 text-fw-text-muted">{t('systemAgents.rules.intro')}</p>
      {agent.creatorChain === null ? <p role="alert" className="mb-3 rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger">{t('systemAgents.rules.noCreators')}</p> : null}
      <ol className="space-y-2">
        <ReadOnlyLayer name="installation" title={<><ShieldCheck className="h-3.5 w-3.5 text-fw-text-muted" />{t('systemAgents.rules.installation')}</>}
          kind={!installation ? null : 'loadError' in installation ? pill(t('common.unavailable'), 'muted') : installation.error ? pill(t('systemAgents.pill.invalid'), 'danger') : <>{installation.scripted ? pill(t('systemAgents.pill.script'), 'neutral') : null}{layerPill(installation.rules, installation.defaultAction === 'deny')}</>}
          who={t('systemAgents.rules.changedInSetup')}
          action={onOpenSetupAuthorization ? <button type="button" data-rule-installation-setup className={linkButton} onClick={onOpenSetupAuthorization}>{t('systemAgents.rules.editInSetup')}<ChevronRight className="h-3 w-3" /></button> : null}>
          {!installation ? <div className="text-xs text-fw-text-muted">{t('common.loading')}</div>
            : 'loadError' in installation ? <div role="alert" className="text-xs text-fw-danger">{installation.loadError}</div>
            : installation.error ? <div role="alert" className="text-xs text-fw-danger">{installation.error}</div>
            : <>
              <RuleList rules={installation.rules} emptyText={t('systemAgents.rules.none')} />
              {installation.defaultAction !== 'allow' ? <div className="mt-1.5 text-xs text-fw-text-muted" data-rule-default-action>{t('systemAgents.rules.defaultAction', { action: installation.defaultAction })}</div> : null}
            </>}
        </ReadOnlyLayer>
        {chain.slice(0, -1).map(id => {
          const entry = byId.get(id)
          const rules = expandedRulesOf(entry)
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
            <div className="mt-0.5 text-[11px] text-fw-text-muted">{whoMayChange(byId, agent.id)}</div>
          </div>
          <OwnLayerEditor agent={agent} onSave={onSave} />
        </li>
      </ol>
    </div>
  )
}
