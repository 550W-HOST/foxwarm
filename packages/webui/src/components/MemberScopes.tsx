import { useEffect, useState } from 'react'
import { chunkBoundedIds } from '../boundedSessionReplay'
import { API_BASE_PATH } from '../config'
import { readSessionsById, useSessionSearch } from '../globalSearch'
import { useI18n } from '../i18n/react'
import { sessionDisplayTitle } from '../sessionTitle'
import type { SelectOption } from './Select'
import MultiSelect from './MultiSelect'
import type { Invite, Member, Members, SharedSession } from './MemberAccessDialog'

export type ScopeNames = {
  agents: Map<string, string>
  sessions: Map<string, SharedSession>
}

/** Resolve saved bindings by the original ID, including aliases after a move. */
export function useScopeNames(data: Members | null) {
  const [names, setNames] = useState<ScopeNames>({ agents: new Map(), sessions: new Map() })
  useEffect(() => {
    if (!data) return
    const controller = new AbortController()
    const { signal } = controller
    const ids = new Set([...data.members, ...data.invites].flatMap(row => row.sessions).filter(id => !id.endsWith('/*')))
    const load = async () => {
      const agents = new Map<string, string>()
      for (const agent of data.availableAgents) agents.set(agent.id, agent.displayName || agent.id)
      const sessions = new Map<string, SharedSession>()
      for (const batch of chunkBoundedIds([...ids], 100)) {
        const rows = await readSessionsById(batch, signal)
        rows.forEach((row, index) => { if (row) sessions.set(batch[index], row) })
      }
      if (!signal.aborted) setNames({ agents, sessions })
    }
    // Keep existing labels on a failed refresh; a missing name falls back to its binding.
    void load().catch(() => {})
    return () => controller.abort()
  }, [data])
  return names
}

const sessionName = (session: SharedSession) => sessionDisplayTitle(session, session.id.split('/').pop())

function useScopeLabel(names: ScopeNames) {
  const { t } = useI18n()
  return (id: string, session = names.sessions.get(id)) => {
    if (id.endsWith('/*')) {
      const agent = id.slice(0, -2)
      return { title: t('members.allInAgent', { agent: names.agents.get(agent) || agent }) }
    }
    const agent = session?.agent
    return { title: session ? sessionName(session) : id, agent: agent && (names.agents.get(agent) || agent) }
  }
}

export function AccessSummary({ item, names }: { item: Member | Invite; names: ScopeNames }) {
  const { t } = useI18n()
  const label = useScopeLabel(names)
  const exact = item.sessions.filter(id => !id.endsWith('/*'))
  const all = item.sessions.filter(id => id.endsWith('/*'))
  const rows = exact.length > 2 ? [{ title: t('members.sessionCount', { count: exact.length }), agent: undefined }] : exact.map(id => label(id))
  rows.push(...all.map(id => label(id)))
  if (item.role === 'member') {
    rows.unshift(...item.agents.filter(id => id !== item.personalAgent).map(id => ({ title: names.agents.get(id) || id, agent: undefined })))
    if (item.personalAgent && item.agents.includes(item.personalAgent)) rows.unshift({ title: t('members.personalAssistant') })
    else if (item.personalAssistant && !item.personalAgent && !item.provisionError) rows.unshift({ title: t('members.pendingAssistant') })
  }
  return <div className="min-w-0 flex-1 basis-40">
    <span className="text-fw-control text-fw-text">{t(item.role === 'admin' ? 'members.admin' : item.role === 'member' ? 'members.member' : 'members.guest')}</span>
    <p className="break-words text-fw-small text-fw-text-muted [overflow-wrap:anywhere]">
      {item.role === 'admin' ? t('members.everything') : rows.map(({ title, agent }, index) => <span key={index}>
        {index > 0 && ' · '}{title}{agent && <span className="text-fw-text-subtle"> ({agent})</span>}
      </span>)}
    </p>
  </div>
}

/** The initial page includes children. Search adds matches beyond that page without mirroring the catalog. */
export function SessionScopes({ sessions, names, change, busy, optional }: {
  optional?: boolean
  sessions: string[]; names: ScopeNames; change: (next: string[]) => void; busy: boolean
}) {
  const { t } = useI18n()
  const label = useScopeLabel(names)
  const [recent, setRecent] = useState<SharedSession[]>()
  const [added, setAdded] = useState(new Map<string, SharedSession>())
  const [query, setQuery] = useState('')
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const search = useSessionSearch(query.trim(), 100, 100)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    void fetch(`${API_BASE_PATH}/session-list/sidebar?mode=flat-time&limit=100`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error()
      const data = await response.json()
      if (!controller.signal.aborted) setRecent(data.sessions)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [retry])

  const candidates = new Map<string, SharedSession>()
  for (const row of [...(search.page?.sessions ?? []), ...(recent ?? [])]) candidates.set(row.id, row)
  const groups = new Map<string, SharedSession[]>([...names.agents.keys()].map(id => [id, []]))
  for (const row of candidates.values()) {
    const agent = row.agent || 'main'
    if (!groups.has(agent)) groups.set(agent, [])
    groups.get(agent)!.push(row)
  }
  // Saved bindings may name a Session by an alias; the list offers each Session by its current ID.
  const canonical = (id: string) => names.sessions.get(id)?.id || id
  const chosen = sessions.map(canonical)
  const options: SelectOption[] = []
  for (const [id, rows] of groups) {
    const group = names.agents.get(id) || id
    const value = `${id}/*`
    options.push({ value, group, label: label(value).title, keywords: id })
    for (const row of rows) options.push({ value: row.id, group, label: sessionName(row), keywords: [row.id, ...(row.aliases ?? [])].join(' ') })
  }
  const update = (next: string[]) => {
    const kept = new Set(next)
    const known = new Set(chosen)
    const additions = next.filter(id => !known.has(id))
    for (const id of additions) {
      const row = candidates.get(id)
      if (row) setAdded(previous => new Map(previous).set(id, row))
    }
    change([...sessions.filter(id => kept.has(canonical(id))), ...additions])
  }
  const chipLabel = (value: string) => {
    const stored = sessions.find(id => canonical(id) === value) ?? value
    const { title, agent } = label(stored, added.get(stored))
    return { label: title, detail: agent }
  }
  return <div data-member-scopes>
    <label className="block text-fw-control font-medium text-fw-text-strong" htmlFor="member-scope">{t(optional ? 'members.extra' : 'members.scope')}</label>
    <MultiSelect id="member-scope" className="mt-1 max-h-40 overflow-y-auto" aria-label={t(optional ? 'members.extra' : 'members.scope')}
      onSearchChange={setQuery} searchPlaceholder={t('sessionSelector.search')} placeholder={recent || failed ? t('members.pickSession') : t('common.loading')}
      emptyLabel={failed ? t('members.sessionsFailed') : recent ? t('members.noSessions') : t('common.loading')}
      value={chosen} options={recent ? options : []} chipLabel={chipLabel} disabled={busy} onChange={update} />
    {failed && <p role="alert" className="mt-1 text-fw-control text-fw-danger">{t('members.sessionsFailed')} <button type="button" className="underline" onClick={() => setRetry(value => value + 1)}>{t('common.retry')}</button></p>}
    {search.error && <p role="alert" className="text-fw-small text-fw-danger">{t('sessionSelector.searchFailed')}</p>}
    <p className="mt-1 text-fw-small text-fw-text-muted">{t(optional ? 'members.extraHint' : sessions.some(id => id.endsWith('/*')) ? 'members.agentHint' : 'members.guestHint')}</p>
  </div>
}
