// The page catalog (D-webui-global-search, pages): the Management center's sections, the settings
// inside them that search can jump to, and the workbench pages global search opens directly.
// Management's own search and global search read the same entries, availability rules and
// matcher, so both find the same pages in the same order. Names also match in English, so an
// English word finds a page in any interface language.
import en from './i18n/en'
import { t, type PlainMessageKey } from './i18n'
import { MANAGEMENT_GROUPS, MANAGEMENT_SECTIONS, SECTION_TEXT, sectionText, type ManagementSection } from './management/sections'
import type { ModelsSource } from './platformUsage'

/** A setting inside a section that navigation scrolls to and focuses once the section shows it. */
export type ManagementFocusTarget =
  | 'instanceName' | 'tabIcon' | 'timeZone' | 'theme' | 'language' | 'interfaceMode'
  | 'defaultModel' | 'childModel' | 'effort' | 'advisor' | 'aliases'
  | { authorizationNode: string | undefined }
  | { approvalRule: string }
  /** The model whose request the service refused for its key: Models opens that key for replacement. */
  | { modelKey: string }

export interface ManagementAnchor {
  label: PlainMessageKey
  section: ManagementSection
  /** Extra search words, in any language; the label is matched in the interface language and in English. */
  keywords?: string
  focus?: ManagementFocusTarget
  /** Opens that half of Models where the tenant has platform models. */
  models?: ModelsSource
  /** Offered only where the control exists. */
  requires?: 'weixin' | 'exportAgents' | 'importAgents' | 'platform' | 'timeZone' | 'switchable'
  /** Simple mode's Appearance leaves out the instance identity. */
  fullOnly?: boolean
}

/** Settings inside sections that search also finds. */
export const MANAGEMENT_ANCHORS: readonly ManagementAnchor[] = [
  { label: 'management.anchor.defaultModel', section: 'models', keywords: 'default', focus: 'defaultModel' },
  { label: 'management.anchor.childModel', section: 'models', keywords: 'child children subagent delegated 子会话 委派', focus: 'childModel' },
  // Effort is chosen in the default model's picker.
  { label: 'management.anchor.effort', section: 'models', keywords: 'effort reasoning thinking 推理 思考 强度', focus: 'effort' },
  { label: 'management.anchor.aliases', section: 'models', keywords: 'alias', focus: 'aliases' },
  { label: 'management.anchor.advisor', section: 'models', keywords: 'advisor', focus: 'advisor' },
  { label: 'management.anchor.addProvider', section: 'models', keywords: 'provider endpoint', models: 'own' },
  { label: 'management.anchor.modelsYaml', section: 'models', keywords: 'yaml', models: 'own' },
  { label: 'management.anchor.language', section: 'appearance', keywords: 'language locale', focus: 'language' },
  { label: 'management.anchor.theme', section: 'appearance', keywords: 'theme dark light', focus: 'theme' },
  { label: 'management.anchor.instanceName', section: 'appearance', keywords: 'name general', focus: 'instanceName', fullOnly: true },
  { label: 'management.anchor.tabIcon', section: 'appearance', keywords: 'icon favicon', focus: 'tabIcon', fullOnly: true },
  { label: 'appearance.timeZone', section: 'appearance', keywords: 'time zone timezone 时区', focus: 'timeZone', requires: 'timeZone' },
  { label: 'appearance.interfaceMode', section: 'appearance', keywords: 'simple full mode interface 简洁 完整 模式', focus: 'interfaceMode', requires: 'switchable' },
  { label: 'management.anchor.weixin', section: 'channels', keywords: 'weixin wechat qr', requires: 'weixin' },
  { label: 'management.anchor.oauth', section: 'mcp', keywords: 'oauth' },
  { label: 'management.anchor.agentRules', section: 'agents', keywords: 'rules' },
  { label: 'management.anchor.agentMemory', section: 'agents', keywords: 'memory' },
  { label: 'management.anchor.pairNode', section: 'nodes', keywords: 'pair' },
  { label: 'management.anchor.nodeApprovals', section: 'nodes', keywords: 'approval' },
  { label: 'management.anchor.approvalRules', section: 'authorization', keywords: 'approve ask' },
  { label: 'management.anchor.platform', section: 'models', keywords: 'platform budget', models: 'platform', requires: 'platform' },
  { label: 'management.anchor.importAgent', section: 'transfers', keywords: 'import', requires: 'importAgents' },
  { label: 'management.anchor.exportAgent', section: 'transfers', keywords: 'export', requires: 'exportAgents' },
  { label: 'management.anchor.browserNotifications', section: 'notifications', keywords: 'push' },
]

/** What this place offers: the sections its navigation lists and the controls anchors need. */
export interface PageAvailability {
  /** Simple mode's Settings: its section names and its Appearance. */
  simple?: boolean
  /** The sections the navigation lists here (`useOfferedSections`). */
  sections: readonly ManagementSection[]
  weixin?: boolean
  exportAgents?: boolean
  importAgents?: boolean
  platform?: boolean
  timeZone?: boolean
  switchable?: boolean
}

export function anchorOffered(anchor: ManagementAnchor, offered: PageAvailability): boolean {
  if (!offered.sections.includes(anchor.section)) return false
  if (anchor.fullOnly && offered.simple) return false
  return !anchor.requires || !!offered[anchor.requires]
}

/** A message's English text, for matching English words in any interface language. */
export function englishText(key: PlainMessageKey): string {
  const message = (en as Record<string, unknown>)[key]
  return typeof message === 'string' ? message : ''
}

export type PageEntry = {
  key: string
  /** The name in the interface language, and its message. */
  label: string
  labelKey: PlainMessageKey
  /** Names a typed query can equal: the label, its English text, and other names of the same page. */
  names: string[]
  /** Further words that find the page, in the interface language and in English. */
  keywords: string[]
  /** Where the page is: the Management center, or the section an anchor belongs to. */
  hint?: string
} & (
  | { kind: 'section'; section: ManagementSection }
  | { kind: 'anchor'; section: ManagementSection; focus?: ManagementFocusTarget; models?: ModelsSource }
  | { kind: 'search' }
  | { kind: 'code' }
)

export interface PageCatalogOptions extends PageAvailability {
  /** The Search tab can open here (not on the phone, which is already on its Search page). */
  search?: boolean
  /** Code can open here, at this folder (shown as the row's hint); absent or null leaves Code out. */
  code?: string | null
}

const both = (key: PlainMessageKey) => [t(key), englishText(key)]

/**
 * Every page offered here, in catalog order: sections in navigation order, then the workbench
 * pages, then anchors. Uses the interface language at the time of the call.
 */
export function buildPageCatalog(options: PageCatalogOptions): PageEntry[] {
  const simple = !!options.simple
  const offered = new Set(options.sections)
  const title = t(simple ? 'simple.settings.title' : 'management.title')
  const entries: PageEntry[] = []
  for (const section of MANAGEMENT_SECTIONS) {
    if (!offered.has(section)) continue
    const own = sectionText(section, simple).label
    const full = SECTION_TEXT[section].label
    // The navigation's group names find their sections too (not Simple mode's single list).
    const group = simple ? null : MANAGEMENT_GROUPS.find(item => item.sections.includes(section))?.label
    entries.push({
      key: `section:${section}`, kind: 'section', section, label: t(own), labelKey: own, hint: title,
      names: [...both(own), ...(own === full ? [] : both(full)), section],
      keywords: [...both(SECTION_TEXT[section].keywords), ...(group ? both(group) : [])],
    })
  }
  if (options.search) entries.push({ key: 'search', kind: 'search', label: t('historySearch.title'), labelKey: 'historySearch.title', names: both('historySearch.title'), keywords: both('globalSearch.keywords.search') })
  if (options.code) entries.push({ key: 'code', kind: 'code', label: t('globalSearch.page.code'), labelKey: 'globalSearch.page.code', names: both('globalSearch.page.code'), keywords: both('globalSearch.keywords.code'), hint: options.code })
  for (const anchor of MANAGEMENT_ANCHORS) {
    if (!anchorOffered(anchor, options)) continue
    entries.push({
      key: `anchor:${anchor.label}`, kind: 'anchor', section: anchor.section, focus: anchor.focus, models: anchor.models,
      label: t(anchor.label), labelKey: anchor.label, names: both(anchor.label),
      keywords: [anchor.keywords || '', ...(anchor.focus === 'instanceName' ? both('management.keywords.identity') : [])],
      hint: t('globalSearch.page.path', { parent: title, page: t(sectionText(anchor.section, simple).label) }),
    })
  }
  return entries
}

// Latin words match from their start; text in scripts written without spaces (Chinese) matches anywhere.
const UNSPACED = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/
const lower = (text: string) => text.toLocaleLowerCase()
const words = (text: string) => [...text.split(/\s+/), ...text.split(/[^\p{L}\p{N}]+/u)].filter(Boolean)

/**
 * How well a page matches: 3 when the query is one of its names, 2 when a name starts with it at
 * a word, 1 when every term starts a word of its names or keywords; 0 is no match.
 */
export function pageMatchTier(entry: PageEntry, query: string): 0 | 1 | 2 | 3 {
  const q = lower(query.trim()).replace(/\s+/g, ' ')
  if (!q || (q.length < 2 && !UNSPACED.test(q))) return 0
  const names = entry.names.filter(Boolean).map(lower)
  if (names.includes(q)) return 3
  const unspaced = UNSPACED.test(q)
  if (names.some(name => name.startsWith(q) || name.includes(` ${q}`) || unspaced && name.includes(q))) return 2
  const texts = [...names, ...entry.keywords.filter(Boolean).map(lower)]
  const tokens = texts.flatMap(words)
  const matched = q.split(' ').every(term => UNSPACED.test(term) ? texts.some(text => text.includes(term)) : tokens.some(token => token.startsWith(term)))
  return matched ? 1 : 0
}

export interface PageMatch { entry: PageEntry; tier: 1 | 2 | 3 }

/** Matching pages, best first: by tier, then pages before the settings inside them, then catalog order. */
export function matchPages(entries: readonly PageEntry[], query: string): PageMatch[] {
  return entries
    .map((entry, index) => ({ entry, index, tier: pageMatchTier(entry, query) }))
    .filter((match): match is { entry: PageEntry; index: number; tier: 1 | 2 | 3 } => match.tier > 0)
    .sort((a, b) => b.tier - a.tier || Number(a.entry.kind === 'anchor') - Number(b.entry.kind === 'anchor') || a.index - b.index)
    .map(({ entry, tier }) => ({ entry, tier }))
}

/**
 * Whether the pages go above the Sessions: the query names a page exactly, and no Session (or
 * topic) of the current answer has that exact name, ID or alias, which keeps a Session's name
 * opening the Session.
 */
export function pagesLead(matches: readonly PageMatch[], sessions: ReadonlyArray<{ id: string; displayName?: string; aliases?: string[] }>, query: string): boolean {
  if (matches[0]?.tier !== 3) return false
  const q = lower(query.trim()).replace(/\s+/g, ' ')
  return !sessions.some(session => [session.displayName?.trim() || '', session.id, ...(session.aliases || [])].some(value => lower(value) === q))
}
