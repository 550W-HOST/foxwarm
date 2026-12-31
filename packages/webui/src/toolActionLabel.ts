import { t, type MessageKey } from './i18n'

const ACTIONS = {
  exec: 'approvals.action.command',
  run_script: 'approvals.action.script',
  write: 'approvals.action.write',
  write_memory: 'approvals.action.write',
  edit: 'approvals.action.edit',
  edit_memory: 'approvals.action.edit',
  apply_patch: 'approvals.action.edit',
  apply_patch_memory: 'approvals.action.edit',
} as const satisfies Record<string, MessageKey>

/**
 * What a Foxwarm tool that commonly asks for approval does, in words. Null for every other tool,
 * MCP tools included: there the name says more than a general phrase would.
 */
export function toolActionLabel(tool: { source?: string; name: string }): string | null {
  return tool.source !== 'mcp' && Object.hasOwn(ACTIONS, tool.name) ? t(ACTIONS[tool.name as keyof typeof ACTIONS]) : null
}
