// Purpose templates of New agent. The built-in ones are files of the agent-management skill
// (skills/agent-management/references/agent-templates/<id>/): `template.json` holds what doesn't
// depend on language, `<locale>.md` the copy in its front matter and the memory as its body.
import { parse } from 'yaml'
import { PERMISSION_TEMPLATES, type PermissionTemplate } from './agentPermissions'
import { t } from './i18n/core'
import type { Locale } from './i18n/locale'

export const AGENT_TEMPLATE_ICONS = ['workflow', 'git-pull-request', 'stethoscope', 'book-open-check', 'messages-square', 'newspaper', 'bot'] as const
export const AGENT_TEMPLATE_NEEDS = ['node', 'channel', 'webSearchModel'] as const
export type AgentTemplateNeed = typeof AGENT_TEMPLATE_NEEDS[number]

export type AgentTemplate = {
  id: string
  /** Suggested Agent ID. */
  agentId: string
  icon: typeof AGENT_TEMPLATE_ICONS[number]
  /** `none` sets no rules of its own. */
  permissions: PermissionTemplate | 'none'
  /** Whether the form requires a working directory. */
  directory: boolean
  /** The template's own question; its answer replaces `{{id}}` in the memory. */
  field?: { id: string; required: boolean }
  timer?: { cron: string }
  needs: AgentTemplateNeed[]
  name: string
  summary: string
  /** Markdown: what a result looks like. */
  sample: string
  firstRun: string
  permissionReason: string
  firstMessage: string
  directoryLabel?: string
  fieldLabel?: string
  fieldPlaceholder?: string
  timerLabel?: string
  timerMessage?: string
  memory: string
}

/** A template's files by name, such as `template.json` and `en.md`. */
export type AgentTemplateFiles = Record<string, string>

const LOCALE_FILES: Record<Locale, string> = { en: 'en.md', 'zh-CN': 'zh-CN.md' }

function parsed(file: string, read: () => unknown): Record<string, unknown> {
  let value: unknown
  try { value = read() } catch { /* Reported below. */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(t('agentCreation.templates.invalid.format', { file }))
  return value as Record<string, unknown>
}

/** Reads one template in the given language, or in the one it has. Throws a readable reason. */
export function readAgentTemplate(id: string, files: AgentTemplateFiles, locale: Locale): AgentTemplate {
  if (!files['template.json']) throw new Error(t('agentCreation.templates.invalid.file', { file: 'template.json' }))
  const settings = parsed('template.json', () => JSON.parse(files['template.json']))
  const file = [LOCALE_FILES[locale], ...Object.values(LOCALE_FILES)].find(name => files[name])
  if (!file) throw new Error(t('agentCreation.templates.invalid.file', { file: 'en.md / zh-CN.md' }))
  const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(files[file])
  if (!parts) throw new Error(t('agentCreation.templates.invalid.format', { file }))
  const copy = parsed(file, () => parse(parts[1]))
  const text = (key: string) => typeof copy[key] === 'string' && (copy[key] as string).trim() ? (copy[key] as string).trim() : undefined
  const required = (key: string) => {
    const value = text(key)
    if (!value) throw new Error(t('agentCreation.templates.invalid.key', { file, key }))
    return value
  }
  const presets = ['none', ...Object.keys(PERMISSION_TEMPLATES)]
  if (!presets.includes(settings.permissions as string)) throw new Error(t('agentCreation.templates.invalid.permissions', { presets: presets.join(', ') }))
  const field = settings.field as { id?: unknown; required?: unknown } | undefined
  const timer = settings.timer as { cron?: unknown } | undefined
  return {
    id,
    agentId: typeof settings.agentId === 'string' ? settings.agentId : id,
    icon: AGENT_TEMPLATE_ICONS.find(icon => icon === settings.icon) ?? 'bot',
    permissions: settings.permissions as AgentTemplate['permissions'],
    directory: settings.directory === true,
    ...(typeof field?.id === 'string' ? { field: { id: field.id, required: field.required === true }, fieldLabel: required('fieldLabel'), fieldPlaceholder: text('fieldPlaceholder') } : {}),
    ...(typeof timer?.cron === 'string' ? { timer: { cron: timer.cron }, timerLabel: text('timerLabel') ?? timer.cron, timerMessage: required('timerMessage') } : {}),
    needs: AGENT_TEMPLATE_NEEDS.filter(need => Array.isArray(settings.needs) && settings.needs.includes(need)),
    name: required('name'), summary: required('summary'), sample: required('sample'), firstRun: required('firstRun'),
    permissionReason: required('permissionReason'), firstMessage: required('firstMessage'),
    directoryLabel: text('directoryLabel'),
    memory: parts[2].trim() + '\n',
  }
}

const BUILT_IN_ORDER = ['project-lead', 'weekly-check', 'channel-assistant', 'topic-watch']

/** One template as `GET /api/agent-templates` returns it; `invalidCron` is a timer schedule Main refuses. */
export type AgentTemplateEntry = { id: string; shared: boolean; files: AgentTemplateFiles; invalidCron?: string | null }
export type AgentTemplates = { builtIn: AgentTemplate[]; shared: AgentTemplate[]; invalid: Array<{ id: string; reason: string }> }

export function readAgentTemplates(entries: readonly AgentTemplateEntry[], locale: Locale): AgentTemplates {
  const result: AgentTemplates = { builtIn: [], shared: [], invalid: [] }
  for (const { id, shared, files, invalidCron } of entries) {
    try {
      const template = readAgentTemplate(id, files, locale)
      if (invalidCron != null) throw new Error(t('agentCreation.templates.invalid.cron', { cron: invalidCron }))
      // A shared template can have the name of a built-in one.
      if (shared) result.shared.push({ ...template, id: `shared:${id}` })
      else result.builtIn.push(template)
    }
    catch (cause) { result.invalid.push({ id, reason: cause instanceof Error ? cause.message : String(cause) }) }
  }
  result.builtIn.sort((left, right) => BUILT_IN_ORDER.indexOf(left.id) - BUILT_IN_ORDER.indexOf(right.id))
  return result
}

/** The memory with the answer to the template's question in place. An optional one left empty takes its whole line out. */
export function templateMemory({ field, memory }: AgentTemplate, answer: string) {
  if (!field) return memory
  const placeholder = `{{${field.id}}}`, value = answer.trim()
  return value || field.required ? memory.replaceAll(placeholder, () => value) : memory.split('\n').filter(line => !line.includes(placeholder)).join('\n')
}
