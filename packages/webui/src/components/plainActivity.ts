import { t } from '../i18n/core'
import { isCommittedHistoryMessage } from '../chatHistoryState'
import { getPartWebSearchAction, getPartWebSearchOutputItem } from '../webSearchAction'
import { toolCallStatedSummary } from '../toolCardTitles'
import { ctlAsUnified } from '../ctlCall'
import { toolActivityTarget } from '../../../shared/src/toolActivity'
import { getToolResponseStatus, type FunctionCall, type FunctionResponse, type Message } from './chatShared'

/**
 * Simple mode's reading of an Activity: one plain step per call the Activity summary counts, in
 * order, with how it went. A step says what the call states about itself (its `summary`, a wait's
 * reason), otherwise what kind of thing it did; tool names, arguments, reasoning, usage and
 * internal messages stay out. Display only: history and the full timeline are unchanged.
 */
export type PlainStepState = 'done' | 'running' | 'failed' | 'unfinished'

export interface PlainStep {
  readonly key: string
  readonly text: string
  readonly state: PlainStepState
}

const record = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (typeof value === 'string') {
    try { return record(JSON.parse(value)) } catch { return {} }
  }
  return {}
}

const text = (value: unknown): string => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''

/** The last segment of a path, as a person recognises a file. */
const fileName = (value: unknown): string => text(value).replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || ''

// The first file an apply_patch text adds, changes or deletes.
const patchFile = (patch: unknown): string => {
  const match = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(typeof patch === 'string' ? patch : '')
  return match ? fileName(match[1]) : ''
}

const site = (url: string): string => {
  try { return new URL(url).host || url } catch { return url }
}

const COMMAND = new Set(['exec', 'run_script', 'continue_script'])

// A command that finished with a nonzero exit code didn't work, though the call itself succeeded:
// the receipt's last `Exit code:` line says so.
function commandFailed(call: FunctionCall, response: FunctionResponse): boolean {
  const target = toolActivityTarget(ctlAsUnified({ name: call.name, args: record(call.args) }))
  if (target.name !== 'exec') return false
  const output = typeof response.response?.output === 'string' ? response.response.output : ''
  const code = [...output.matchAll(/^Exit code: (-?\d+)\s*$/gm)].at(-1)?.[1]
  return code !== undefined && code !== '0'
}
const CHANGE = new Set(['write', 'edit', 'apply_patch', 'delete', 'move', 'rename', 'copy', 'mkdir'])
const BACKGROUND = new Set(['create_child_session', 'task'])

/** A call in plain words: its stated summary, otherwise the kind of action and its file. */
export function plainCallText(stored: FunctionCall): string {
  const call = { name: stored.name, args: record(stored.args) }
  const stated = text(toolCallStatedSummary(call))
  if (stated) return stated
  const target = toolActivityTarget(ctlAsUnified(call))
  const name = target.name.split(/[.:/]/).at(-1) || target.name
  const args = record(target.args)
  if (name === 'read') {
    const file = fileName(args.filePath ?? args.path)
    return file ? t('timeline.plain.read', { name: file }) : t('timeline.plain.readFile')
  }
  if (CHANGE.has(name)) {
    const file = name === 'apply_patch' ? patchFile(args.patch ?? args.apply_patch) : fileName(args.filePath ?? args.path)
    return file ? t('timeline.plain.change', { name: file }) : t('timeline.plain.changeFiles')
  }
  if (COMMAND.has(name)) return t('timeline.plain.command')
  if (name === 'ask_user') return t('timeline.plain.question')
  if (name === 'wait') return t('timeline.plain.wait')
  // Background work hands its result back with `task` complete; `send_to_session` is a message either way.
  if (name === 'task' && args.action === 'complete') return t('timeline.plain.handBack')
  if (name === 'task' && args.action === 'update') return t('timeline.plain.progressNote')
  if (name === 'send_to_session') return t('timeline.plain.message')
  if (BACKGROUND.has(name)) return t('timeline.plain.background')
  if (name === 'generate_image') return t('timeline.plain.image')
  return t('timeline.plain.other')
}

/**
 * The plain steps of one Activity. `live` says the Session is still working on it: a call without
 * a result is then in progress; otherwise it never finished (a Stop or an interrupted turn).
 */
export function plainActivitySteps(messages: readonly Message[], live: boolean): PlainStep[] {
  const responses = new Map<string, FunctionResponse>()
  for (const message of messages) {
    for (const part of message.parts) {
      const response = part.functionResponse
      if (response?.tool_use_id) responses.set(response.tool_use_id, response)
    }
  }
  // A hosted search's result can arrive in another part or message; its tool ID pairs them.
  const parts = messages.flatMap(message => message.parts)
  const steps: PlainStep[] = []
  const seen = new Set<string>()
  messages.forEach((message, messageIndex) => {
    if (!isCommittedHistoryMessage(message) || message.__meta?.queuedPreview) return
    message.parts.forEach((part, partIndex) => {
      const key = `${messageIndex}:${partIndex}`
      const action = getPartWebSearchAction(part, parts)
      if (action && getPartWebSearchOutputItem(part)?.type !== 'web_search_tool_result') {
        const id = String(record(getPartWebSearchOutputItem(part)).id || key)
        if (seen.has(id)) return
        seen.add(id)
        if (action.type === 'search') steps.push({ key, text: action.query ? t('timeline.plain.search', { query: action.query }) : t('timeline.plain.webSearch'), state: action.error ? 'failed' : 'done' })
        else if (action.type === 'open_page') steps.push({ key, text: t('timeline.plain.openPage', { site: site(action.url) }), state: 'done' })
        return
      }
      const call = part.functionCall
      if (!call) return
      const id = call.id || key
      if (seen.has(id)) return
      seen.add(id)
      const response = call.id ? responses.get(call.id) : undefined
      const state: PlainStepState = response
        ? getToolResponseStatus(response) === 'error' || commandFailed(call, response) ? 'failed' : 'done'
        : live ? 'running' : 'unfinished'
      steps.push({ key: id, text: plainCallText(call), state })
    })
  })
  return steps
}
