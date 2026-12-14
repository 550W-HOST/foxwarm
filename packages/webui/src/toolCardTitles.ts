import { useSyncExternalStore } from 'react'
import { ctlAsUnified, ctlCommandSource, ctlSummary } from './ctlCall'
import { toolActivityTarget } from '../../shared/src/toolActivity'
import { formatToolArguments } from '../../shared/src/toolResponseFormatting'

/**
 * What the one-line header of a Detailed or Grouped tool card shows when its call states a
 * summary: that summary (default), or the command, script or arguments. A browser-local view
 * choice; Conversation headers don't follow it.
 */
export type ToolCardTitleMode = 'summary' | 'command'

const STORAGE_KEY = 'foxwarm_tool_card_titles_v1'
const EVENT = 'foxwarm-tool-card-titles'

export const readToolCardTitleMode = (): ToolCardTitleMode => {
  try { return localStorage.getItem(STORAGE_KEY) === 'command' ? 'command' : 'summary' } catch { return 'summary' }
}

export const writeToolCardTitleMode = (mode: ToolCardTitleMode) => {
  localStorage.setItem(STORAGE_KEY, mode)
  window.dispatchEvent(new Event(EVENT))
}

const subscribe = (notify: () => void) => {
  const storage = (event: StorageEvent) => { if (event.key === null || event.key === STORAGE_KEY) notify() }
  window.addEventListener(EVENT, notify)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener(EVENT, notify)
    window.removeEventListener('storage', storage)
  }
}

/** The current choice, kept in step across the cards, menus and windows of this browser. */
export const useToolCardTitleMode = (): ToolCardTitleMode => useSyncExternalStore(subscribe, readToolCardTitleMode, () => 'summary')

type Call = { name: string; args?: any }

// The tools whose summary and tooltip have their own arguments, by the source that provides them.
const OWN_SOURCES: Record<string, string> = { exec: 'node', run_script: 'builtin', wait: 'builtin' }

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

/**
 * The tool a call runs and its arguments. `own` marks the Node `exec`, builtin `run_script` and
 * builtin `wait`, called directly or through ctl or call_tool; an MCP or other tool that shares
 * one of these names is an ordinary tool.
 */
function runTarget(stored: Call): { name: string; args: Record<string, unknown>; own: boolean } {
  const call = ctlAsUnified(stored)
  if (call.name !== 'call_tool') return { name: call.name, args: record(call.args), own: call.name in OWN_SOURCES }
  const target = toolActivityTarget(call)
  if (target === call) return { name: call.name, args: record(call.args), own: false }
  const toolId = typeof call.args?.toolId === 'string' ? call.args.toolId.trim() : ''
  const colon = toolId.indexOf(':')
  const source = colon > 0 ? toolId.slice(0, colon) : String(call.args?.source ?? '').trim()
  return { name: target.name, args: record(target.args), own: OWN_SOURCES[target.name] === source }
}

/**
 * The summary a call states for itself, which a Detailed or Grouped header shows in place of the
 * command: ctl's own caption, else the `summary` argument of the tool it runs, or the reason of
 * the builtin `wait`.
 */
export function toolCallStatedSummary(stored: Call): string | undefined {
  const caption = ctlSummary(stored)
  if (caption !== undefined) return caption
  const { name, args, own } = runTarget(stored)
  const value = own && name === 'wait' ? args.reason : args.summary
  return typeof value === 'string' && value.trim() ? value : undefined
}

/** What a summary header stands in for, as its tooltip: the command or script, the ctl command as written, or the arguments. */
export function toolCallTitleSource(stored: Call): string {
  const { name, args, own } = runTarget(stored)
  if (own && (name === 'exec' || name === 'run_script')) {
    const source = name === 'exec' ? args.command
      : typeof args.code === 'string' && args.code.trim() ? args.code : args.filePath ?? args.code
    if (typeof source === 'string') return source
  }
  const command = ctlCommandSource(stored)
  return command !== undefined ? `ctl ${command}` : formatToolArguments(args)
}
