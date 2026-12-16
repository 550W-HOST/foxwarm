// The Management center's sections: their groups, which component owns each, and how the
// earlier System, Setup, Tasks, Proposals and Logs tabs and routes map onto them.
import type { PlainMessageKey } from '../i18n/core'

export const MANAGEMENT_SECTIONS = [
  'overview',
  'sessions', 'tasks', 'proposals',
  'agents', 'nodes', 'models',
  'channels', 'mcp', 'timers', 'webhooks',
  'usage', 'activity', 'logs',
  'authorization', 'secrets',
  'general', 'members', 'transfers', 'config',
  'appearance', 'notifications',
] as const

export type ManagementSection = typeof MANAGEMENT_SECTIONS[number]

export const MANAGEMENT_GROUPS: ReadonlyArray<{ id: string; label: PlainMessageKey | null; sections: readonly ManagementSection[] }> = [
  { id: 'home', label: null, sections: ['overview'] },
  { id: 'runtime', label: 'management.group.runtime', sections: ['sessions', 'tasks', 'proposals'] },
  { id: 'resources', label: 'management.group.resources', sections: ['agents', 'nodes', 'models'] },
  { id: 'connections', label: 'management.group.connections', sections: ['channels', 'mcp', 'timers', 'webhooks'] },
  { id: 'monitoring', label: 'management.group.monitoring', sections: ['usage', 'activity', 'logs'] },
  { id: 'security', label: 'management.group.security', sections: ['authorization', 'secrets'] },
  { id: 'instance', label: 'management.group.instance', sections: ['general', 'members', 'transfers', 'config'] },
  { id: 'preferences', label: 'management.group.preferences', sections: ['appearance', 'notifications'] },
]

export const SECTION_TEXT = {
  overview: { label: 'system.section.overview', description: 'management.description.overview', keywords: 'management.keywords.overview' },
  sessions: { label: 'system.section.sessions', description: 'management.description.sessions', keywords: 'management.keywords.sessions' },
  tasks: { label: 'management.section.tasks', description: 'management.description.tasks', keywords: 'management.keywords.tasks' },
  proposals: { label: 'proposals.title', description: 'management.description.proposals', keywords: 'management.keywords.proposals' },
  agents: { label: 'system.section.agents', description: 'management.description.agents', keywords: 'management.keywords.agents' },
  nodes: { label: 'system.section.nodes', description: 'management.description.nodes', keywords: 'management.keywords.nodes' },
  models: { label: 'management.section.models', description: 'management.description.models', keywords: 'management.keywords.models' },
  channels: { label: 'management.section.channels', description: 'management.description.channels', keywords: 'management.keywords.channels' },
  mcp: { label: 'management.section.mcp', description: 'management.description.mcp', keywords: 'management.keywords.mcp' },
  timers: { label: 'system.section.timers', description: 'management.description.timers', keywords: 'management.keywords.timers' },
  webhooks: { label: 'system.section.webhooks', description: 'management.description.webhooks', keywords: 'management.keywords.webhooks' },
  usage: { label: 'system.section.usage', description: 'management.description.usage', keywords: 'management.keywords.usage' },
  activity: { label: 'system.section.activity', description: 'management.description.activity', keywords: 'management.keywords.activity' },
  logs: { label: 'management.section.logs', description: 'management.description.logs', keywords: 'management.keywords.logs' },
  authorization: { label: 'management.section.authorization', description: 'management.description.authorization', keywords: 'management.keywords.authorization' },
  secrets: { label: 'management.section.secrets', description: 'management.description.secrets', keywords: 'management.keywords.secrets' },
  general: { label: 'management.section.general', description: 'management.description.general', keywords: 'management.keywords.general' },
  members: { label: 'members.tab', description: 'management.description.members', keywords: 'management.keywords.members' },
  transfers: { label: 'agentTransfers.tab', description: 'management.description.transfers', keywords: 'management.keywords.transfers' },
  config: { label: 'management.section.config', description: 'management.description.config', keywords: 'management.keywords.config' },
  appearance: { label: 'management.section.appearance', description: 'management.description.appearance', keywords: 'management.keywords.appearance' },
  notifications: { label: 'management.section.notifications', description: 'management.description.notifications', keywords: 'management.keywords.notifications' },
} as const satisfies Record<ManagementSection, { label: PlainMessageKey; description: PlainMessageKey; keywords: PlainMessageKey }>

export const sectionLabel = (section: ManagementSection) => SECTION_TEXT[section].label

export const SYSTEM_SECTION_IDS = ['overview', 'sessions', 'agents', 'nodes', 'timers', 'webhooks', 'usage', 'activity'] as const
export type SystemSectionId = typeof SYSTEM_SECTION_IDS[number]
export const SETUP_SECTION_IDS = ['models', 'channels', 'mcp', 'authorization', 'secrets', 'general', 'members', 'transfers', 'config', 'appearance', 'notifications'] as const
export type SetupSectionId = typeof SETUP_SECTION_IDS[number]

/**
 * Mount these on first visit; the last tab to show them retains their edits or ongoing jobs.
 */
export const RETAINED_SECTIONS: ReadonlySet<ManagementSection> = new Set(['agents', 'models', 'config', 'authorization', 'mcp', 'secrets', 'members', 'transfers', 'tasks', 'general', 'channels'])

export function isManagementSection(value: unknown): value is ManagementSection {
  return typeof value === 'string' && (MANAGEMENT_SECTIONS as readonly string[]).includes(value)
}

/** The Management center's tab; it kept the System tab's ID, so saved layouts and links still open it. */
export const MANAGEMENT_TAB_ID = 'system:agents'
/** A section opened as its own tab. */
export const DETACHED_TAB_PREFIX = 'manage:'
export const detachedTabId = (section: ManagementSection) => `${DETACHED_TAB_PREFIX}${section}`
export function detachedTabSection(tabId: string): ManagementSection | null {
  if (!tabId.startsWith(DETACHED_TAB_PREFIX)) return null
  const section = tabId.slice(DETACHED_TAB_PREFIX.length)
  return isManagementSection(section) ? section : null
}

/** A new center must never share a section with an existing detached tab. */
export function availableCenterSection(detached: ReadonlySet<ManagementSection>, preferred: ManagementSection = 'overview', moving?: ManagementSection) {
  return [preferred, ...MANAGEMENT_SECTIONS].find(id => id !== moving && !detached.has(id) && id !== 'members' && id !== 'transfers' && id !== 'webhooks')
}

/** Earlier singleton tabs and the section each became. */
export const LEGACY_TAB_SECTIONS: Readonly<Record<string, ManagementSection>> = {
  'system:setup': 'appearance',
  'system:tasks': 'tasks',
  'system:logs': 'logs',
  'system:proposals': 'proposals',
  'system:nodes': 'nodes',
}
export const LEGACY_TAB_TYPES: Readonly<Record<string, ManagementSection>> = {
  setup: 'appearance',
  tasks: 'tasks',
  logs: 'logs',
  proposals: 'proposals',
  nodes: 'nodes',
}
