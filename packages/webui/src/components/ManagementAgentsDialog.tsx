import { useEffect, useId, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { t as translate } from '../i18n'
import { useI18n } from '../i18n/react'
import FormDialog from './FormDialog'
import MultiSelect from './MultiSelect'

type AgentName = { id: string; displayName?: string | null }

/** Picks the Agents that keep configuration access in the first policy, and says what that covers. */
export default function ManagementAgentsDialog({ initial, onChoose, onClose }: {
  initial: readonly string[]
  onChoose: (agents: string[]) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const id = useId()
  const [agents, setAgents] = useState<AgentName[] | null>(null)
  const [chosen, setChosen] = useState<string[]>([...initial])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    void fetch(`${API_BASE_PATH}/agents`, { signal: controller.signal }).then(async response => {
      const data = await response.json().catch(() => ({}))
      if (!response.ok || !Array.isArray(data.agents)) throw new Error(data.error || translate('toolAuthorization.management.loadError'))
      const listed: AgentName[] = data.agents
      setAgents(listed)
      // An Agent of the earlier draft may have been deleted since.
      setChosen(current => current.filter(agent => listed.some(item => item.id === agent)))
    }).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)) })
    return () => controller.abort()
  }, [])
  const name = (agent: string) => agents?.find(item => item.id === agent)?.displayName || agent
  return (
    <FormDialog data-management-agents-dialog title={t('toolAuthorization.management.title')} description={t('toolAuthorization.management.description')}
      submitLabel={t('toolAuthorization.management.submit')} canSubmit={agents !== null && chosen.length > 0} error={error}
      onSubmit={() => onChoose(chosen)} onClose={onClose}>
      <div>
        <label htmlFor={id} className="block text-fw-control font-medium text-fw-text-strong">{t('toolAuthorization.management.agents')}</label>
        <MultiSelect id={id} data-management-agents className="mt-1" aria-label={t('toolAuthorization.management.agents')} placeholder={t('toolAuthorization.management.add')}
          value={chosen} onChange={setChosen} disabled={agents === null} chipLabel={agent => ({ label: name(agent) === agent ? agent : `${name(agent)} (${agent})` })}
          options={(agents ?? []).map(agent => ({ value: agent.id, label: name(agent.id), detail: name(agent.id) === agent.id ? undefined : agent.id, keywords: agent.id }))} />
      </div>
      <ul className="list-disc space-y-1.5 pl-5 text-fw-control text-fw-text">
        <li>{t('toolAuthorization.management.others')}</li>
        <li>{t('toolAuthorization.management.rules')}</li>
        <li>{t('toolAuthorization.management.scope')}</li>
      </ul>
      <p className="text-fw-small text-fw-text-muted">{t('toolAuthorization.management.draft')}</p>
    </FormDialog>
  )
}
