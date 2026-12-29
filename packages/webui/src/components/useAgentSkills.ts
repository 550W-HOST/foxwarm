import { useContext, useEffect, useState } from 'react'
import { API_BASE_PATH } from '../config'
import type { AgentSkillCatalog } from '../agentSkills'
import { t } from '../i18n/core'
import { OverlayOwnerVisible } from './menuPositioning'

/**
 * An Agent's skills, read again whenever the owner becomes visible or the window regains focus:
 * skills are edited in Code, which hides this section or takes another window. A failed refresh
 * keeps the list it had, with the error beside it. Without an Agent nothing is read.
 */
export function useAgentSkills(agentId: string) {
  const visible = useContext(OverlayOwnerVisible)
  const [loaded, setLoaded] = useState<{ agentId: string; catalog: AgentSkillCatalog | null; error: string } | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    const refresh = () => setGeneration(value => value + 1)
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [])
  useEffect(() => {
    if (!visible || !agentId) return
    let live = true
    void fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(agentId)}/skills`).then(async response => {
      const payload = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(payload.error || t('systemAgents.skills.error.load', { status: response.status }))
      return { skills: Array.isArray(payload.skills) ? payload.skills : [], local: payload.local, shared: payload.shared } as AgentSkillCatalog
    }).then(catalog => { if (live) setLoaded({ agentId, catalog, error: '' }) }, cause => {
      if (live) setLoaded(current => ({ agentId, catalog: current?.agentId === agentId ? current.catalog : null, error: cause instanceof Error ? cause.message : String(cause) }))
    })
    return () => { live = false }
  }, [agentId, visible, generation])
  return { state: loaded?.agentId === agentId ? loaded : null, reload: () => setGeneration(value => value + 1) }
}
