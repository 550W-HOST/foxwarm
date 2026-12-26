// Management › Agents › Settings: what an existing Agent's skills and permissions are now, where to
// see them in full, and the dialog that replaces its own rules with a preset or another Agent's.
import { useEffect, useState } from 'react'
import AgentPermissionPicker, { usePermissionSummary } from './AgentPermissionPicker'
import FormDialog from './FormDialog'
import type { AgentRegistryEntry } from './SystemAgents'
import { useAgentSkills } from './useAgentSkills'
import { agentDisplayName } from '../agentCreation'
import { chosenRules, describeAgentRules, hasOwnLayer, joinNames, same, type AgentRuleLayer, type PermissionChoice } from '../agentPermissions'
import { useI18n } from '../i18n/react'

export function AgentSkillsSummary({ agent, onView }: { agent: AgentRegistryEntry; onView: () => void }) {
  const { t } = useI18n()
  const { state, reload } = useAgentSkills(agent.id)
  const skills = (state?.catalog?.skills || []).filter(skill => !skill.overriddenBy)
  const own = skills.filter(skill => skill.sourceType === 'agent-local').length
  const inherited = skills.filter(skill => skill.sourceType === 'agent-inherited').length
  const counts = [t('agentCreation.skills.own', { count: own }), inherited ? t('agentCreation.skills.inherited', { count: inherited }) : ''].filter(Boolean).join(' · ')
  return (
    <>
      {state?.catalog ? <p data-agent-skill-counts className="text-fw-control text-fw-text">{counts}</p>
        : state?.error ? <p role="alert" className="text-fw-small text-fw-danger">{state.error} <button type="button" onClick={reload} className="font-medium underline">{t('common.retry')}</button></p>
        : <p className="text-fw-control text-fw-text-muted">{t('common.loading')}</p>}
      <p className="text-fw-small text-fw-text-muted">{t('agentCreation.skills.always')}</p>
      <button type="button" data-agent-view-skills onClick={onView} className="fw-button fw-button-compact">{t('agentCreation.skills.view')}</button>
    </>
  )
}

function ChangePermissionsDialog({ agent, agents, startNodeLabel, onSave, onClose }: {
  agent: AgentRegistryEntry; agents: AgentRegistryEntry[]; startNodeLabel: string
  onSave: (rules: AgentRuleLayer, expectedRules: AgentRuleLayer) => Promise<void>; onClose: () => void
}) {
  const { t } = useI18n()
  const [choice, setChoice] = useState<PermissionChoice>({ preset: '', source: null })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // The Agent whose rules the dialog says it replaces. A change to them, from a refused save or a
  // list refresh, is shown and needs another confirmation.
  const [shown, setShown] = useState(agent)
  useEffect(() => {
    if (busy || same(agent.rules ?? [], shown.rules ?? [])) return
    setShown(agent)
    setError(t('agentCreation.permissions.changedMeanwhile'))
  }, [agent, busy, shown, t])
  const rules = chosenRules(choice)
  const name = agentDisplayName(agent.id, agent)
  const submit = async () => {
    if (!rules) return
    setBusy(true); setError('')
    try { await onSave(rules, shown.rules ?? []); onClose() } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setBusy(false) }
  }
  return (
    <FormDialog title={t('agentCreation.permissions.changeTitle')} submitLabel={hasOwnLayer(shown) ? t('agentCreation.permissions.replace') : t('agentCreation.permissions.apply')} busy={busy} canSubmit={!!rules} error={error}
      description={shown.rulesError ? t('agentCreation.permissions.replaceInvalid', { agent: name }) : shown.ruleCount ? t('agentCreation.permissions.replaceDescription', { agent: name, count: shown.ruleCount }) : hasOwnLayer(shown) ? t('agentCreation.permissions.replaceScript', { agent: name }) : t('agentCreation.permissions.applyDescription', { agent: name })}
      onSubmit={() => { void submit() }} onClose={onClose} data-change-permissions>
      <AgentPermissionPicker value={choice} onChange={setChoice} agents={agents} target={agent} startNode={agent.startingNode ?? null} startNodeLabel={startNodeLabel} disabled={busy} />
    </FormDialog>
  )
}

export function AgentPermissionsSummary({ agent, agents, startNodeLabel, onSave, onView }: {
  agent: AgentRegistryEntry; agents: AgentRegistryEntry[]; startNodeLabel: string
  onSave: (rules: AgentRuleLayer, expectedRules: AgentRuleLayer) => Promise<void>; onView: () => void
}) {
  const { t } = useI18n()
  const summarize = usePermissionSummary()
  const [changing, setChanging] = useState(false)
  const ancestors = (agent.creatorChain || []).slice(0, -1).filter(id => hasOwnLayer(agents.find(item => item.id === id)))
  const own = summarize(describeAgentRules(agent))
  return (
    <>
      <p data-agent-permission-summary className="text-fw-control text-fw-text">
        {ancestors.length ? t('common.sentences', { first: own, second: t('systemAgents.access.ancestors', { names: joinNames(ancestors.map(id => agentDisplayName(id, agents.find(item => item.id === id)))) }) }) : own}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="button" data-agent-view-rules onClick={onView} className="fw-button fw-button-compact">{t('systemAgents.access.viewRules')}</button>
        <button type="button" data-agent-change-permissions onClick={() => setChanging(true)} className="fw-button fw-button-compact">{t('agentCreation.permissions.change')}</button>
      </div>
      {changing ? <ChangePermissionsDialog agent={agent} agents={agents} startNodeLabel={startNodeLabel} onSave={onSave} onClose={() => setChanging(false)} /> : null}
    </>
  )
}
