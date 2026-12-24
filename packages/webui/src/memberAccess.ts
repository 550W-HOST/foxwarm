import { createContext } from 'react'

// Guest and member projections omit the administrator-only sender audit field.
export const ScopedWebUiContext = createContext(false)

// Installed before the standalone Workbench (and its layout store) is imported.
// Role/scope changes across this boundary reload it, discarding old Session state.
export type MemberAccess = { role: 'member'; agents: string[]; sessions: string[]; agentNames?: Record<string, string | null>; personalAgent?: string }
let access: MemberAccess | undefined
let id = ''
export function enterMember(value: MemberAccess, principal: string) {
  access = value
  id = principal
}
export const isMember = () => !!access
export const workAgents = () => access?.agents ?? []
export const memberAgents = (personal: string) => workAgents().map(id => ({
  id, displayName: access?.agentNames?.[id] || (id === access?.personalAgent ? personal : undefined),
}))
export const canWork = (agent?: string | null) => !access || !!agent && access.agents.includes(agent)
export const personalKey = (key: string) => access ? `${key}:member:${id}` : key
export function sameAccess(agents: string[], sessions: string[]) {
  return access?.agents.join('\0') === agents.join('\0') && access.sessions.join('\0') === sessions.join('\0')
}
