// Management › Agents inspector: the Skills tab. The skills an Agent resolves, grouped by where
// they come from; editable ones open in Code, built-in ones in a read-only viewer.
import { useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { BookOpen, EyeOff, ExternalLink, FolderOpen, Play, Plus, X } from 'lucide-react'
import FileViewerDialog from './FileViewerDialog'
import { OverlayOwnerVisible } from './menuPositioning'
import { useBackdropDismiss } from './backdropDismiss'
import { pill, type OpenInCode } from './SystemAgentLayers'
import { API_BASE_PATH } from '../config'
import { t as translate } from '../i18n/core'
import { useI18n } from '../i18n/react'
import {
  createSkill, groupAgentSkills, nestedSkill, skillNameConflict, skillNameProblem, skillSourceKind, skillTemplate, SkillExistsError,
  type AgentSkill, type AgentSkillCatalog, type AgentSkillGroup, type AgentSkillRoot, type SkillCreationTarget,
} from '../agentSkills'

const linkButton = 'inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-xs font-medium text-fw-accent hover:bg-fw-accent-surface disabled:opacity-50'

/**
 * The Agent's skills, read again whenever the tab becomes visible or the window regains focus:
 * skills are edited in Code, which hides this section or takes another window. A failed refresh
 * keeps the list it had, with the error beside it.
 */
function useAgentSkills(agentId: string) {
  const visible = useContext(OverlayOwnerVisible)
  const [state, setState] = useState<{ catalog: AgentSkillCatalog | null; error: string } | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const refresh = () => setGeneration(value => value + 1)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])
  useEffect(() => {
    if (!visible) return
    let live = true
    void fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(agentId)}/skills`).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || translate('systemAgents.skills.error.load', { status: response.status }))
      return { skills: Array.isArray(payload.skills) ? payload.skills : [], local: payload.local, shared: payload.shared } as AgentSkillCatalog
    }).then(catalog => { if (live) setState({ catalog, error: '' }) }, cause => {
      if (live) setState(current => ({ catalog: current?.catalog ?? null, error: cause instanceof Error ? cause.message : String(cause) }))
    })
    return () => { live = false }
  }, [agentId, visible, generation])
  return { state, reload: () => setGeneration(value => value + 1) }
}

/** Read-only view of a built-in skill's `SKILL.md`, as the Agent would load it. */
function BuiltInSkillDialog({ agentId, name, onClose }: { agentId: string; name: string; onClose: () => void }) {
  const { t } = useI18n()
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const params = new URLSearchParams({ name })
    void fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(agentId)}/skills/global?${params}`).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || translate('systemAgents.skills.error.view', { status: response.status }))
      if (live) setText(String(payload.text ?? ''))
    }).catch(cause => { if (live) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => { live = false }
  }, [agentId, name])
  const status = error ? <p role="alert" className="shrink-0 px-4 py-2 text-xs text-fw-danger">{error}</p> : null
  return <FileViewerDialog title={t('systemAgents.skills.viewTitle', { name })} content={{ kind: 'text', text: text || '', language: 'markdown', loading: text === null && !error }} status={status} onClose={onClose} />
}

function NewSkillDialog({ agentId, catalog, initialTarget, onClose, onCreated }: {
  agentId: string
  catalog: AgentSkillCatalog
  initialTarget: SkillCreationTarget
  onClose: () => void
  onCreated: (location: { workspace: AgentSkillRoot['workspace']; path: string }) => void
}) {
  const { t } = useI18n()
  const visible = useContext(OverlayOwnerVisible)
  const [name, setName] = useState('')
  const [target, setTarget] = useState<SkillCreationTarget>(initialTarget)
  const [error, setError] = useState('')
  const [creating, setCreating] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const close = () => { if (!creating) onClose() }
  const backdrop = useBackdropDismiss(close)
  useEffect(() => {
    if (!visible) return
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0)
    const keydown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.isComposing) close() }
    document.addEventListener('keydown', keydown)
    return () => { window.clearTimeout(timer); document.removeEventListener('keydown', keydown) }
  }, [visible, creating])
  const trimmed = name.trim()
  const valid = !!trimmed && !skillNameProblem(trimmed)
  const conflict = valid ? skillNameConflict(catalog.skills, trimmed, target) : null
  const exists = t('systemAgents.skills.new.exists', { name: trimmed })
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const problem = skillNameProblem(trimmed)
    if (problem) return setError(problem === 'required' ? t('systemAgents.skills.new.required') : problem === 'reserved' ? t('systemAgents.skills.new.reserved', { name: trimmed }) : t('systemAgents.skills.new.invalid'))
    if (conflict === 'exists') return setError(exists)
    const nested = nestedSkill(catalog.skills, trimmed, target)
    if (nested) return setError(t('systemAgents.skills.new.nested', { name: nested }))
    setCreating(true); setError('')
    try {
      const root = target === 'own' ? catalog.local : catalog.shared
      onCreated(await createSkill(API_BASE_PATH, root, trimmed, skillTemplate(trimmed, t('systemAgents.skills.template.description'))))
    } catch (cause) {
      setError(cause instanceof SkillExistsError ? exists : cause instanceof Error ? cause.message : String(cause))
      setCreating(false)
    }
  }
  if (!visible) return null
  const choice = (value: SkillCreationTarget, label: ReactNode) => (
    <button type="button" aria-pressed={target === value} data-new-skill-target={value} onClick={() => { setTarget(value); setError('') }}
      className={`inline-flex min-w-0 max-w-full items-center rounded-full border px-3 py-1.5 text-sm font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-fw-focus-ring/30 ${target === value
        ? 'border-fw-accent-border bg-fw-accent-surface text-fw-accent dark:border-fw-accent-border/70 dark:bg-fw-accent-surface-strong/40'
        : 'border-fw-border-strong bg-fw-surface-sunken text-fw-text hover:border-fw-accent-border hover:bg-fw-hover hover:text-fw-text-strong dark:bg-fw-canvas'}`}>
      <span className="min-w-0 truncate">{label}</span>
    </button>
  )
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-fw-overlay/40 p-4" role="presentation" {...backdrop}>
      <form onSubmit={event => { void submit(event) }} role="dialog" aria-modal="true" aria-labelledby="new-skill-title" data-new-skill-dialog
        className="max-h-[calc(100dvh-2rem)] w-full min-w-0 max-w-md overflow-y-auto rounded-xl border border-fw-border bg-fw-surface p-5 shadow-xl">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 id="new-skill-title" className="text-lg font-semibold text-fw-text-strong">{t('systemAgents.skills.new')}</h2>
          <button type="button" onClick={close} disabled={creating} className="rounded-md p-1 text-fw-text-muted hover:bg-fw-hover disabled:opacity-50" aria-label={t('common.close')}><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-4">
          <label className="block text-sm font-medium text-fw-text-strong">
            {t('systemAgents.skills.new.name')}
            <input ref={inputRef} value={name} disabled={creating} onChange={event => { setName(event.target.value); setError('') }} autoComplete="off" spellCheck={false} placeholder="my-skill" data-new-skill-name
              className="mt-1 w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 font-mono text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 dark:bg-fw-canvas" />
            <span className="mt-1 block text-xs font-normal text-fw-text-muted">{t('systemAgents.skills.new.nameHint')}</span>
          </label>
          <fieldset disabled={creating} className="min-w-0">
            <legend className="text-sm font-medium text-fw-text-strong">{t('systemAgents.skills.new.location')}</legend>
            <div className="mt-2 flex min-w-0 flex-wrap gap-2">
              {choice('own', agentId)}
              {choice('shared', t('systemAgents.skills.shared'))}
            </div>
            <p className="mt-1.5 text-xs text-fw-text-muted">{target === 'own' ? t('systemAgents.skills.new.ownHint') : t('systemAgents.skills.new.sharedHint')}</p>
          </fieldset>
          {conflict === 'overrides' || conflict === 'overridden'
            ? <p className="text-xs text-fw-text-muted" data-new-skill-conflict={conflict}>{conflict === 'overrides' ? t('systemAgents.skills.new.overrides', { name: trimmed }) : t('systemAgents.skills.new.overridden', { name: trimmed })}</p>
            : null}
          {error ? <p role="alert" className="rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger" data-new-skill-error>{error}</p> : null}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={close} disabled={creating} className="rounded-lg px-3 py-1.5 text-sm text-fw-text hover:bg-fw-hover disabled:opacity-50">{t('common.cancel')}</button>
          <button type="submit" disabled={creating} data-new-skill-create className="inline-flex items-center gap-1.5 rounded-lg bg-fw-accent px-3 py-1.5 text-sm font-medium text-fw-accent-text disabled:opacity-50">
            {creating ? t('systemAgents.skills.new.creating') : t('systemAgents.skills.new.create')}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  )
}

function SkillRow({ skill, onOpen, onView }: { skill: AgentSkill; onOpen: OpenInCode; onView: (name: string) => void }) {
  const { t } = useI18n()
  const overridden = skill.overriddenBy
  const winner = overridden ? skillSourceKind(overridden) : null
  return (
    <li className="flex min-w-0 items-start gap-2 px-3 py-2" data-skill-name={skill.name} data-skill-source={skillSourceKind(skill)} data-skill-overridden={overridden ? 'true' : 'false'} data-skill-access={skill.access}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className={`min-w-0 truncate font-mono text-xs font-medium ${overridden ? 'text-fw-text-muted' : 'text-fw-text-strong'}`}>{skill.name}</span>
          {overridden ? <span data-skill-overridden-by className="contents">{pill(winner === 'own' ? t('systemAgents.skills.overriddenOwn')
            : winner === 'inherited' ? t('systemAgents.skills.overriddenAgent', { agent: overridden.sourceAgent || '' })
            : t('systemAgents.skills.overriddenShared'), 'muted')}</span> : <>
            {skill.runnable ? <span data-skill-runnable className="contents">{pill(<><Play className="h-2.5 w-2.5" aria-hidden />{t('systemAgents.skills.runnable')}</>, 'info')}</span> : null}
            {skill.access === 'hidden' ? pill(<><EyeOff className="h-2.5 w-2.5" aria-hidden />{t('systemAgents.skills.hidden')}</>, 'warning', t('systemAgents.skills.hiddenTitle'))
              : skill.access === 'load' && skill.runnable ? pill(t('systemAgents.skills.loadOnly'), 'warning', t('systemAgents.skills.loadOnlyTitle')) : null}
          </>}
        </div>
        {skill.description ? <div className={`mt-0.5 truncate text-xs ${overridden ? 'text-fw-text-muted/80' : 'text-fw-text-muted'}`} title={skill.description}>{skill.description}</div> : null}
      </div>
      {skill.target
        ? <button type="button" data-skill-open className={linkButton} title={t('systemAgents.prompt.openFile', { file: skill.name })} aria-label={t('systemAgents.prompt.openFile', { file: skill.name })} onClick={() => onOpen(skill.target!.workspace, skill.target!.path)}><ExternalLink className="h-3.5 w-3.5" />{t('systemAgents.skills.open')}</button>
        : <button type="button" data-skill-view className={linkButton} aria-label={t('systemAgents.skills.viewNamed', { name: skill.name })} onClick={() => onView(skill.name)}><BookOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.viewFramework')}</button>}
    </li>
  )
}

function SkillGroup({ group, root, onOpen, onView, onShowAgent, onNew }: {
  group: AgentSkillGroup
  root?: AgentSkillRoot
  onOpen: OpenInCode
  onView: (name: string) => void
  onShowAgent: (agentId: string) => void
  onNew?: () => void
}) {
  const { t } = useI18n()
  const title = group.kind === 'own' ? <span className="font-mono">{group.agent}</span>
    : group.kind === 'inherited' ? <button type="button" className="font-mono text-fw-accent hover:underline" onClick={() => onShowAgent(group.agent)}>{group.agent}</button>
    : group.kind === 'shared' ? t('systemAgents.skills.shared')
    : 'Foxwarm'
  const badge = group.kind === 'own' ? pill(t('systemAgents.prompt.thisAgent'), 'accent')
    : group.kind === 'inherited' ? pill(t('systemAgents.prompt.inherited'), 'neutral')
    : group.kind === 'shared' ? pill(t('systemAgents.prompt.everyAgent'), 'neutral')
    : pill(t('systemAgents.prompt.builtIn'), 'muted')
  const openFolder = root?.exists ? () => onOpen(root.workspace, root.workspace.path === root.path ? undefined : root.path) : null
  return (
    <section data-skill-group={group.kind === 'inherited' ? `inherited:${group.agent}` : group.kind}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[13px] font-medium text-fw-text-strong">
          {title}{badge}{group.skills.length ? <span className="text-xs font-normal tabular-nums text-fw-text-muted">{group.skills.length}</span> : null}
        </div>
        {openFolder ? <button type="button" data-skill-folder className={linkButton} onClick={openFolder}><FolderOpen className="h-3.5 w-3.5" />{t('systemAgents.prompt.folder')}</button> : null}
      </div>
      {group.skills.length ? (
        <ul className="mt-1.5 divide-y divide-fw-border-muted overflow-hidden rounded-lg border border-fw-border bg-fw-surface">
          {group.skills.map(skill => <SkillRow key={`${skill.sourceType}:${skill.sourceAgent}:${skill.name}`} skill={skill} onOpen={onOpen} onView={onView} />)}
        </ul>
      ) : (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-dashed border-fw-border px-3 py-2 text-xs text-fw-text-muted" data-skill-empty>
          <span>{group.kind === 'own' ? t('systemAgents.skills.emptyOwn') : t('systemAgents.skills.emptyShared')}</span>
          {onNew ? <button type="button" data-skill-group-new className={linkButton} onClick={onNew}><Plus className="h-3.5 w-3.5" />{t('systemAgents.skills.new')}</button> : null}
        </div>
      )}
    </section>
  )
}

/** The skills the Agent resolves, in lookup order: its own, inherited, shared, then built in. */
export function SkillLayers({ agentId, onOpen, onShowAgent }: { agentId: string; onOpen: OpenInCode; onShowAgent: (agentId: string) => void }) {
  const { t } = useI18n()
  const { state, reload } = useAgentSkills(agentId)
  const [viewing, setViewing] = useState<string | null>(null)
  const [creating, setCreating] = useState<SkillCreationTarget | null>(null)
  if (!state) return <div className="text-xs text-fw-text-muted">{t('common.loading')}</div>
  const retry = <button type="button" data-skill-retry className="shrink-0 font-medium underline-offset-2 hover:underline" onClick={reload}>{t('common.retry')}</button>
  if (!state.catalog) return <div role="alert" data-skill-load-error className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-fw-danger-surface px-3 py-2 text-xs text-fw-danger"><span>{state.error}</span>{retry}</div>
  const { catalog } = state
  const groups = groupAgentSkills(catalog.skills, agentId)
  return (
    <div data-skill-layers>
      {state.error ? <div role="alert" data-skill-refresh-error className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-fw-danger-surface px-3 py-1.5 text-xs text-fw-danger"><span>{state.error}</span>{retry}</div> : null}
      <div className="mb-3 flex items-start justify-between gap-3">
        <p className="text-xs leading-5 text-fw-text-muted">{t('systemAgents.skills.intro')}</p>
        <button type="button" data-skill-new onClick={() => setCreating('own')} className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-fw-border px-2.5 py-1.5 text-xs font-medium text-fw-text-strong hover:bg-fw-hover"><Plus className="h-3.5 w-3.5" />{t('systemAgents.skills.new')}</button>
      </div>
      <div className="space-y-4">
        {groups.map(group => (
          <SkillGroup key={group.kind === 'inherited' ? `inherited:${group.agent}` : group.kind} group={group}
            root={group.kind === 'own' ? catalog.local : group.kind === 'shared' ? catalog.shared : undefined}
            onOpen={onOpen} onView={setViewing} onShowAgent={onShowAgent}
            onNew={group.kind === 'own' ? () => setCreating('own') : group.kind === 'shared' ? () => setCreating('shared') : undefined} />
        ))}
      </div>
      {viewing ? <BuiltInSkillDialog agentId={agentId} name={viewing} onClose={() => setViewing(null)} /> : null}
      {creating ? <NewSkillDialog agentId={agentId} catalog={catalog} initialTarget={creating} onClose={() => setCreating(null)}
        onCreated={location => { setCreating(null); reload(); onOpen(location.workspace, location.path) }} /> : null}
    </div>
  )
}
