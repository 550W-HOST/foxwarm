// Purpose templates of New agent. The built-in ones are files of the agent-management skill
// (skills/agent-management/references/agent-templates/<id>/): `template.json` holds what doesn't
// depend on language, `<locale>.md` the copy in its front matter and the memory as its body.
import { parse } from 'yaml'
import { PERMISSION_TEMPLATES, type PermissionTemplate } from './agentPermissions'
import type { Locale } from './i18n/locale'

export const AGENT_TEMPLATE_ICONS = ['git-pull-request', 'stethoscope', 'book-open-check', 'messages-square', 'newspaper', 'bot'] as const
export const AGENT_TEMPLATE_NEEDS = ['node', 'channel', 'webSearchModel'] as const
export type AgentTemplateNeed = typeof AGENT_TEMPLATE_NEEDS[number]

export type AgentTemplate = {
  id: string
  /** Suggested Agent ID. */
  agentId: string
  icon: typeof AGENT_TEMPLATE_ICONS[number]
  permissions: PermissionTemplate
  /** Whether the Agent works in one directory, which the form then asks for. */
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

/** Reads one template in the given language, or in the one it has. Throws a readable reason. */
export function readAgentTemplate(id: string, files: AgentTemplateFiles, locale: Locale): AgentTemplate {
  if (!files['template.json']) throw new Error('template.json is missing')
  const settings = JSON.parse(files['template.json']) as Record<string, unknown>
  const file = [LOCALE_FILES[locale], ...Object.values(LOCALE_FILES)].find(name => files[name])
  if (!file) throw new Error('en.md or zh-CN.md is missing')
  const parts = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(files[file])
  if (!parts) throw new Error(`${file} has no front matter`)
  const copy = parse(parts[1]) as Record<string, unknown>
  const text = (key: string) => typeof copy[key] === 'string' && (copy[key] as string).trim() ? (copy[key] as string).trim() : undefined
  const required = (key: string) => {
    const value = text(key)
    if (!value) throw new Error(`${file}: ${key} is missing`)
    return value
  }
  if (typeof settings.permissions !== 'string' || !(settings.permissions in PERMISSION_TEMPLATES)) throw new Error(`template.json: permissions must be one of ${Object.keys(PERMISSION_TEMPLATES).join(', ')}`)
  const field = settings.field as { id?: unknown; required?: unknown } | undefined
  const timer = settings.timer as { cron?: unknown } | undefined
  return {
    id,
    agentId: typeof settings.agentId === 'string' ? settings.agentId : id,
    icon: AGENT_TEMPLATE_ICONS.find(icon => icon === settings.icon) ?? 'bot',
    permissions: settings.permissions as PermissionTemplate,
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

const builtInFiles = import.meta.glob<string>('../../../skills/agent-management/references/agent-templates/*/*', { query: '?raw', import: 'default', eager: true })

export function builtInAgentTemplates(locale: Locale): AgentTemplate[] {
  const templates = new Map<string, AgentTemplateFiles>()
  for (const [path, content] of Object.entries(builtInFiles)) {
    const [id, name] = path.split('/').slice(-2)
    templates.set(id, { ...templates.get(id), [name]: content })
  }
  const order = ['code-review', 'weekly-check', 'docs-upkeep', 'channel-assistant', 'topic-watch']
  return [...templates].sort(([left], [right]) => order.indexOf(left) - order.indexOf(right)).map(([id, files]) => readAgentTemplate(id, files, locale))
}

export type SharedAgentTemplates = { templates: AgentTemplate[]; invalid: Array<{ id: string; reason: string }> }

/** The installation's own templates, from `agents/@skills/agent-templates/<id>/`. */
export function readSharedAgentTemplates(entries: ReadonlyArray<{ id: string; files: AgentTemplateFiles }>, locale: Locale): SharedAgentTemplates {
  const result: SharedAgentTemplates = { templates: [], invalid: [] }
  for (const { id, files } of entries) {
    // Its own namespace, so it can share a name with a built-in one.
    try { result.templates.push({ ...readAgentTemplate(id, files, locale), id: `shared:${id}` }) }
    catch (cause) { result.invalid.push({ id, reason: cause instanceof Error ? cause.message : String(cause) }) }
  }
  return result
}

/** The memory with the answer to the template's question in place. An optional one left empty takes its whole line out. */
export function templateMemory({ field, memory }: AgentTemplate, answer: string) {
  if (!field) return memory
  const placeholder = `{{${field.id}}}`, value = answer.trim()
  return value || field.required ? memory.replaceAll(placeholder, () => value) : memory.split('\n').filter(line => !line.includes(placeholder)).join('\n')
}

/** Whether the default model searches the web itself; null when the configuration doesn't tell. */
export function defaultModelSearchesWeb(rawYaml: string, defaultModel: string | null | undefined): boolean | null {
  try {
    const providers = (parse(rawYaml, { merge: true }) as { providers?: Record<string, { targets?: unknown; webSearch?: unknown } | null> } | null)?.providers
    let name = defaultModel || ''
    for (let depth = 0; depth < 8; depth++) {
      const provider = providers?.[name] ?? providers?.[name.split('/')[0]]
      if (!provider) return null
      if (Array.isArray(provider.targets) && typeof provider.targets[0] === 'string') { name = provider.targets[0]; continue }
      const search = provider.webSearch
      return search === true || !!search && typeof search === 'object' && (search as { enabled?: unknown }).enabled !== false
    }
  } catch { /* An unreadable file is reported by Models. */ }
  return null
}
