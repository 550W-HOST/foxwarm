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
  /** Asks for a name, which the Agent's display name and ID come from and which replaces `{{name}}` in the memory. */
  asksName: boolean
  /** The template's own question; its answer replaces `{{id}}` in the memory. */
  field?: { id: string; required: boolean }
  timer?: { cron: string }
  needs: AgentTemplateNeed[]
  /** What to choose to have it work on master after all, without limits, although its preset refuses that. */
  masterLabel?: string
  name: string
  summary: string
  /** Markdown: what a result looks like. */
  sample: string
  firstRun: string
  permissionReason: string
  firstMessage: string
  /** The first message when no directory was given. */
  firstMessageNoDirectory?: string
  nameLabel?: string
  namePlaceholder?: string
  /** The form asks for the directory up front when it is required or named here. */
  directoryLabel?: string
  directoryHint?: string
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
    asksName: settings.asksName === true,
    ...(settings.asksName === true ? { nameLabel: required('nameLabel'), namePlaceholder: text('namePlaceholder') } : {}),
    ...(typeof field?.id === 'string' ? { field: { id: field.id, required: field.required === true }, fieldLabel: required('fieldLabel'), fieldPlaceholder: text('fieldPlaceholder') } : {}),
    ...(typeof timer?.cron === 'string' ? { timer: { cron: timer.cron }, timerLabel: text('timerLabel') ?? timer.cron, timerMessage: required('timerMessage') } : {}),
    needs: AGENT_TEMPLATE_NEEDS.filter(need => Array.isArray(settings.needs) && settings.needs.includes(need)),
    ...(settings.onMaster === true ? { masterLabel: required('masterLabel') } : {}),
    firstMessageNoDirectory: text('firstMessageNoDirectory'),
    name: required('name'), summary: required('summary'), sample: required('sample'), firstRun: required('firstRun'),
    permissionReason: required('permissionReason'), firstMessage: required('firstMessage'),
    directoryLabel: text('directoryLabel'),
    directoryHint: text('directoryHint'),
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

export type TemplateAnswers = { name: string; answer: string }

const oneLine = (text: string) => text.trim().replace(/\s+/g, ' ')

/**
 * The memory with the answers in place. One left empty takes its line out, and the heading above it
 * when nothing else is left there. `create-from-template.py` of the agent-management skill does the same.
 */
export const templateMemory = (template: AgentTemplate, answers: TemplateAnswers): string => withAnswers(template.memory, template, answers)

/** The first message can name the project, so conversations that all start from one template get different titles. */
export const templateFirstMessage = (template: AgentTemplate, answers: TemplateAnswers & { defaultCwd: string }): string =>
  withAnswers(!answers.defaultCwd.trim() && template.firstMessageNoDirectory || template.firstMessage, template, answers).trim()

function withAnswers(text: string, { asksName, field }: AgentTemplate, answers: TemplateAnswers): string {
  const values = new Map<string, string>()
  if (asksName) values.set('name', oneLine(answers.name))
  if (field) values.set(field.id, answers.answer.trim())
  const kept: string[] = []
  let heading = -1, emptied = false, dropped = false
  const closeSection = () => { if (emptied && heading >= 0 && !kept.slice(heading + 1).some(line => line.trim())) kept.length = heading }
  for (const line of text.split('\n')) {
    if (/^#+ /.test(line)) { closeSection(); heading = kept.length; emptied = false }
    if ([...values].some(([key, value]) => !value && line.includes(`{{${key}}}`))) { emptied = dropped = true; continue }
    // The blank lines around a line that went become one.
    if (dropped && !line.trim() && kept.length && !kept.at(-1)!.trim()) continue
    dropped = false
    kept.push(line.replace(/\{\{([^{}]+)\}\}/g, (placeholder, key: string) => values.get(key) ?? placeholder))
  }
  closeSection()
  return kept.join('\n').trimEnd() + '\n'
}

const MAX_ID_FROM_NAME = 40

/** An Agent ID from the Latin letters and digits of a name, or null when they don't make a recognizable one. */
export function agentIdFromName(name: string): string | null {
  let id = ''
  for (const word of name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    if (id && id.length + word.length >= MAX_ID_FROM_NAME) break
    id = id ? `${id}-${word}` : word.slice(0, MAX_ID_FROM_NAME)
  }
  return /[a-z]{2}/.test(id) ? id : null
}

/** The display name and ID an Agent from this template gets unless the user sets others; neither repeats an existing one. */
export function templateIdentity(template: AgentTemplate, name: string, agents: readonly { id: string; displayName?: string | null }[], takenIds: readonly string[] = []): { agentId: string; displayName: string } {
  const free = (base: string, separator: string, taken: Iterable<string>) => {
    const used = new Set([...taken].map(item => item.toLowerCase()))
    let result = base
    for (let number = 2; used.has(result.toLowerCase()); number++) result = `${base}${separator}${number}`
    return result
  }
  const title = template.asksName ? oneLine(name) : ''
  return {
    agentId: free(agentIdFromName(title) ?? template.agentId, '-', [...agents.map(agent => agent.id), ...takenIds]),
    displayName: free(title || template.name, ' ', agents.flatMap(agent => agent.displayName?.trim() || [])),
  }
}
