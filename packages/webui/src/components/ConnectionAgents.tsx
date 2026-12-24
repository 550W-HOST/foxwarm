import { useId } from 'react'
import { useI18n } from '../i18n/react'
import MultiSelect from './MultiSelect'

/** The Agents that may use a connection; nobody can until one is chosen. */
export default function ConnectionAgents({ available, names, value, onChange, disabled, previous }: {
  available: readonly string[]
  names: ReadonlyMap<string, string>
  value: string[]
  onChange: (agents: string[]) => void
  disabled?: boolean
  /** The Agents of the connection being replaced, offered rather than carried over. */
  previous?: readonly string[]
}) {
  const { t } = useI18n()
  const id = useId()
  const name = (agent: string) => names.get(agent) ?? agent
  const restorable = previous?.filter(agent => available.includes(agent)) ?? []
  return <div>
    <label htmlFor={id} className="block text-fw-control font-medium text-fw-text-strong">{t('connections.agents')}</label>
    <MultiSelect id={id} data-connection-agents className="mt-1" aria-label={t('connections.agents')} aria-describedby={`${id}-help`} placeholder={t('connections.addAgent')}
      value={value} onChange={onChange} disabled={disabled} chipLabel={agent => ({ label: name(agent) })}
      options={available.map(agent => ({ value: agent, label: name(agent), detail: name(agent) === agent ? undefined : agent, keywords: agent }))} />
    {!value.length && <p id={`${id}-help`} className="mt-1 text-fw-small text-fw-text-muted">{t('connections.agentsHelp')}</p>}
    {!value.length && restorable.length > 0 && <button type="button" data-connection-previous-agents className="fw-button fw-button-compact mt-2 max-w-full" disabled={disabled} onClick={() => onChange(restorable)}>
      <span className="truncate">{t('connections.previousAgents', { agents: restorable.map(name).join(t('connections.listSeparator')) })}</span>
    </button>}
  </div>
}
