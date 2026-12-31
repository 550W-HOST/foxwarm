// Management › Agents: the fold of finished temporary Agents under the creator tree, and the
// confirmation that deletes them. Agent settings uses the same confirmation for one temporary Agent.
import { useState, type ReactNode } from 'react'
import { ChevronRight, Trash2 } from 'lucide-react'
import { ConfirmDialog } from './ConfirmDialog'
import type { AgentRegistryEntry } from './SystemAgents'
import { agentDisplayName } from '../agentCreation'
import { cleanUpAgents, type CleanupFailure } from '../temporaryAgents'
import { useI18n } from '../i18n/react'

/** The folder an Agent's files are in, as Management names it elsewhere. */
const agentFolder = (id: string) => `agents/${id}/`

/**
 * Deletes temporary Agents without asking for their IDs. It says which Sessions and folders go;
 * when some Agents can't be deleted it stays open with those and the reasons, ready to try again.
 */
export function TemporaryAgentCleanup({ agents, finishedOnly = true, onDeleted, onClose }: {
  /** In deletion order. Later list refreshes don't change what an open dialog deletes. */
  agents: AgentRegistryEntry[]
  /** Leave out Agents that started working again since the dialog opened. */
  finishedOnly?: boolean
  /** Runs after every attempt and returns the Agents as they are now. */
  onDeleted: () => Promise<AgentRegistryEntry[]>
  onClose: () => void
}) {
  const { t } = useI18n()
  const [total] = useState(agents.length)
  const [remaining, setRemaining] = useState<CleanupFailure<AgentRegistryEntry>[]>(() => agents.map(agent => ({ agent, reason: '' })))
  const [current, setCurrent] = useState(0)
  const failed = remaining.some(item => item.reason)
  const sessions = remaining.reduce((sum, item) => sum + item.agent.sessionCount, 0)
  const run = async () => {
    const failures = await cleanUpAgents(remaining.map(item => item.agent), setCurrent, finishedOnly)
    setCurrent(0)
    const latest = await onDeleted()
    if (failures.length) setRemaining(failures.map(item => ({ ...item, agent: latest.find(agent => agent.id === item.agent.id) ?? item.agent })))
    if (failures.length) throw new Error(t('systemAgents.temporary.partial', { deleted: total - failures.length, total, count: failures.length }))
  }
  return (
    <ConfirmDialog title={t('systemAgents.temporary.deleteTitle', { count: remaining.length })} confirmLabel={failed ? t('systemAgents.temporary.tryAgain') : t('systemAgents.temporary.delete', { count: total })} onConfirm={run} onClose={onClose}
      body={<div data-temporary-cleanup className="space-y-3">
        <p>{t('systemAgents.temporary.deleteBody', { count: remaining.length, sessions: t('systemAgents.row.sessions', { count: sessions }) })}</p>
        <ul className="max-h-64 divide-y divide-fw-border-muted overflow-y-auto rounded-fw-md border border-fw-border" aria-label={failed ? t('systemAgents.temporary.remaining') : undefined}>
          {remaining.map(({ agent, reason }) => (
            <li key={agent.id} data-cleanup-agent={agent.id} data-cleanup-failed={reason ? true : undefined} className="px-3 py-2">
              <div className="flex min-w-0 items-baseline gap-2">
                <span className="min-w-0 flex-1 truncate text-fw-control font-medium text-fw-text-strong" title={agent.id}>{agentDisplayName(agent.id, agent)}</span>
                <span className="shrink-0 text-fw-small tabular-nums text-fw-text-muted">{t('systemAgents.row.sessions', { count: agent.sessionCount })}</span>
              </div>
              <div className="break-all font-mono text-fw-small text-fw-text-muted">{agentFolder(agent.id)}</div>
              {reason ? <p className="mt-1 text-fw-small text-fw-danger">{reason}</p> : null}
            </li>
          ))}
        </ul>
        <p className="text-fw-small text-fw-text-muted">{t('systemAgents.temporary.deleteNote')}</p>
        <p role="status" className="text-fw-small text-fw-text-muted empty:hidden">{current ? t('systemAgents.temporary.progress', { current, total: remaining.length }) : ''}</p>
      </div>} />
  )
}

/** The folded group at the end of the Agent list; `children` are its rows. */
export function FinishedTemporaryAgents({ agents, containsSelection, onDeleted, children }: { agents: AgentRegistryEntry[]; containsSelection: boolean; onDeleted: () => Promise<AgentRegistryEntry[]>; children: ReactNode }) {
  const { t } = useI18n()
  const [toggled, setToggled] = useState<boolean | null>(null)
  // Set while the confirmation is open; the group stays mounted for it after its last Agent goes.
  const [cleaning, setCleaning] = useState<AgentRegistryEntry[] | null>(null)
  const open = toggled ?? containsSelection
  if (!agents.length && !cleaning) return null
  return (
    <section data-finished-temporary-agents className="mt-3 border-t border-fw-border-muted pt-2">
      {agents.length ? (
        <div className="flex min-w-0 items-center gap-2 pr-2">
          <button type="button" aria-expanded={open} data-finished-temporary-toggle onClick={() => setToggled(!open)}
            className="flex min-h-fw-control min-w-0 flex-1 items-center gap-1.5 rounded-fw-md px-2 text-left text-fw-control font-medium text-fw-text transition-colors duration-fw hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring [@media(pointer:coarse)]:min-h-11">
            <ChevronRight aria-hidden="true" className={`h-3.5 w-3.5 shrink-0 text-fw-text-muted transition-transform duration-fw motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} />
            <span className="min-w-0 truncate">{t('systemAgents.temporary.finishedGroup', { count: agents.length })}</span>
          </button>
          <button type="button" data-finished-temporary-cleanup onClick={() => setCleaning(agents)} className="fw-button fw-button-compact [@media(pointer:coarse)]:min-h-11"><Trash2 aria-hidden="true" className="h-3.5 w-3.5" />{t('systemAgents.temporary.cleanUp')}</button>
        </div>
      ) : null}
      {open && agents.length ? <ul className="mt-1 space-y-0.5">{children}</ul> : null}
      {cleaning ? <TemporaryAgentCleanup agents={cleaning} onDeleted={onDeleted} onClose={() => setCleaning(null)} /> : null}
    </section>
  )
}
