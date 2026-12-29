import { isMember } from '../memberAccess'
// The Management center's sections: their groups, which component owns each, and how the
// earlier System, Setup, Tasks, Proposals and Logs tabs and routes map onto them.
import type { PlainMessageKey } from '../i18n/core'

export const MANAGEMENT_SECTIONS = [
  'overview',
  'sessions', 'tasks', 'proposals',
  'agents', 'nodes', 'models',
  'channels', 'mcp', 'connections', 'timers', 'webhooks',
  'timeline', 'usage', 'activity', 'logs',
  'authorization', 'secrets',
  'members', 'transfers', 'config',
  'appearance', 'notifications',
] as const

export type ManagementSection = typeof MANAGEMENT_SECTIONS[number]

export const MANAGEMENT_GROUPS: ReadonlyArray<{ id: string; label: PlainMessageKey | null; sections: readonly ManagementSection[] }> = [
  { id: 'home', label: null, sections: ['overview'] },
  { id: 'runtime', label: 'management.group.runtime', sections: ['sessions', 'tasks', 'proposals'] },
  { id: 'resources', label: 'management.group.resources', sections: ['agents', 'nodes', 'models'] },
  { id: 'connections', label: 'management.group.connections', sections: ['channels', 'mcp', 'connections', 'timers', 'webhooks'] },
  { id: 'monitoring', label: 'management.group.monitoring', sections: ['timeline', 'usage', 'activity', 'logs'] },
  { id: 'security', label: 'management.group.security', sections: ['authorization', 'secrets'] },
  { id: 'instance', label: 'management.group.instance', sections: ['members', 'transfers', 'config'] },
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
  connections: { label: 'management.section.connections', description: 'management.description.connections', keywords: 'management.keywords.connections' },
  timers: { label: 'system.section.timers', description: 'management.description.timers', keywords: 'management.keywords.timers' },
  webhooks: { label: 'system.section.webhooks', description: 'management.description.webhooks', keywords: 'management.keywords.webhooks' },
  timeline: { label: 'system.section.timeline', description: 'management.description.timeline', keywords: 'management.keywords.timeline' },
  usage: { label: 'system.section.usage', description: 'management.description.usage', keywords: 'management.keywords.usage' },
  activity: { label: 'system.section.activity', description: 'management.description.activity', keywords: 'management.keywords.activity' },
  logs: { label: 'management.section.logs', description: 'management.description.logs', keywords: 'management.keywords.logs' },
  authorization: { label: 'management.section.authorization', description: 'management.description.authorization', keywords: 'management.keywords.authorization' },
  secrets: { label: 'management.section.secrets', description: 'management.description.secrets', keywords: 'management.keywords.secrets' },
  members: { label: 'members.tab', description: 'management.description.members', keywords: 'management.keywords.members' },
  transfers: { label: 'agentTransfers.tab', description: 'management.description.transfers', keywords: 'management.keywords.transfers' },
  config: { label: 'management.section.config', description: 'management.description.config', keywords: 'management.keywords.config' },
  appearance: { label: 'management.section.appearance', description: 'management.description.appearance', keywords: 'management.keywords.appearance' },
  notifications: { label: 'management.section.notifications', description: 'management.description.notifications', keywords: 'management.keywords.notifications' },
} as const satisfies Record<ManagementSection, { label: PlainMessageKey; description: PlainMessageKey; keywords: PlainMessageKey }>

export const sectionLabel = (section: ManagementSection) => SECTION_TEXT[section].label

/**
 * Simple mode's Settings: the Management center's `simple` presentation offers only these
 * sections, in one list without groups, and names some of them as simple mode does.
 */
export const SIMPLE_SECTION_IDS = ['models', 'channels', 'appearance', 'notifications'] as const satisfies readonly ManagementSection[]
const SIMPLE_SECTION_TEXT: Partial<Record<ManagementSection, { label: PlainMessageKey; description?: PlainMessageKey }>> = {
  models: { label: 'simple.menu.model', description: 'simple.settings.modelsDescription' },
  channels: { label: 'simple.menu.chatApps', description: 'simple.settings.channelsDescription' },
  appearance: { label: 'management.section.appearance', description: 'simple.settings.appearanceDescription' },
  notifications: { label: 'management.section.notifications', description: 'simple.settings.notificationsDescription' },
}
export const SIMPLE_GROUPS: typeof MANAGEMENT_GROUPS = [{ id: 'simple', label: null, sections: SIMPLE_SECTION_IDS }]

/** A section's label and description keys in the given presentation. */
export function sectionText(section: ManagementSection, simple = false): { label: PlainMessageKey; description: PlainMessageKey } {
  const own = simple ? SIMPLE_SECTION_TEXT[section] : undefined
  return { label: own?.label ?? SECTION_TEXT[section].label, description: own?.description ?? SECTION_TEXT[section].description }
}

export const SYSTEM_SECTION_IDS = ['overview', 'sessions', 'agents', 'nodes', 'timers', 'webhooks', 'timeline', 'usage', 'activity'] as const
export type SystemSectionId = typeof SYSTEM_SECTION_IDS[number]
export const SETUP_SECTION_IDS = ['models', 'channels', 'mcp', 'connections', 'authorization', 'secrets', 'members', 'transfers', 'config', 'appearance', 'notifications'] as const
export type SetupSectionId = typeof SETUP_SECTION_IDS[number]

/**
 * Mount these on first visit; the last tab to show them retains their edits or ongoing jobs.
 */
export const RETAINED_SECTIONS: ReadonlySet<ManagementSection> = new Set(['agents', 'models', 'config', 'authorization', 'mcp', 'secrets', 'members', 'transfers', 'tasks', 'appearance', 'channels', 'connections'])

/** General was merged into Appearance. Only persisted layouts and links can still name it. */
export function readManagementSection(value: unknown): ManagementSection | null {
  if (value === 'general') return 'appearance'
  return MANAGEMENT_SECTIONS.find(section => section === value) ?? null
}

/** The Management center's tab; it kept the System tab's ID, so saved layouts and links still open it. */
export const MANAGEMENT_TAB_ID = 'system:agents'
/** A section opened as its own tab. */
export const DETACHED_TAB_PREFIX = 'manage:'
export const detachedTabId = (section: ManagementSection) => `${DETACHED_TAB_PREFIX}${section}`
export function detachedTabSection(tabId: string): ManagementSection | null {
  if (!tabId.startsWith(DETACHED_TAB_PREFIX)) return null
  return readManagementSection(tabId.slice(DETACHED_TAB_PREFIX.length))
}

/** A new center must never share a section with an existing detached tab. */
export function availableCenterSection(detached: ReadonlySet<ManagementSection>, preferred: ManagementSection = 'overview', moving?: ManagementSection) {
  if (isMember()) return moving === 'tasks' || detached.has('tasks') ? undefined : 'tasks'
  return [preferred, ...MANAGEMENT_SECTIONS].find(id => id !== moving && !detached.has(id) && id !== 'members' && id !== 'connections' && id !== 'transfers' && id !== 'webhooks')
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
