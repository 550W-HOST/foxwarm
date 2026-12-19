import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { ArrowLeft, ChevronDown, ChevronRight, Columns2, LayoutDashboard, PanelLeftClose, PanelLeftOpen, Search, SquareArrowOutUpRight, Undo2, X } from 'lucide-react'
import { SECTION_ICONS } from '../management/icons'
import { WorkbenchHeaderDragArea, WorkbenchPaneControls, WorkbenchTabClose, WorkbenchTabIcon } from './WorkbenchTabHeader'
import { useWorkbenchContentActivation } from './WorkbenchContentHost'
import MobilePageHeader from './MobilePageHeader'
import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n/core'
import { sectionText, SECTION_TEXT, MANAGEMENT_GROUPS, SIMPLE_GROUPS, type ManagementSection } from '../management/sections'
import { AppearanceSearch, useManagementHost, type AppearanceTarget } from '../management/ManagementRuntime'
import { MANAGEMENT_DETAIL_BACK_EVENT, MANAGEMENT_HEADER_BACK_ATTRIBUTE } from '../management/sectionActions'
import { ManagementOffers, useOfferedSections, type ManagementAvailability } from '../management/offered'
import { writeModelsSource, type ModelsSource } from '../platformUsage'
import { useWebUiMode } from '../webUiMode'

/** Settings inside sections that search also finds. */
// `models` opens that half of Models where the tenant has platform models.
const ANCHORS: ReadonlyArray<{ label: PlainMessageKey; section: ManagementSection; keywords?: string; focus?: AppearanceTarget; models?: ModelsSource }> = [
  { label: 'management.anchor.defaultModel', section: 'models', keywords: 'default' },
  { label: 'management.anchor.aliases', section: 'models', keywords: 'alias' },
  { label: 'management.anchor.advisor', section: 'models', keywords: 'advisor' },
  { label: 'management.anchor.addProvider', section: 'models', keywords: 'provider', models: 'own' },
  { label: 'management.anchor.modelsYaml', section: 'models', keywords: 'yaml', models: 'own' },
  { label: 'management.anchor.language', section: 'appearance', keywords: 'language', focus: 'language' },
  { label: 'management.anchor.theme', section: 'appearance', keywords: 'theme dark', focus: 'theme' },
  { label: 'management.anchor.instanceName', section: 'appearance', keywords: 'name general', focus: 'instanceName' },
  { label: 'management.anchor.tabIcon', section: 'appearance', keywords: 'icon favicon', focus: 'tabIcon' },
  { label: 'appearance.timeZone', section: 'appearance', keywords: 'time zone timezone 时区', focus: 'timeZone' },
  { label: 'appearance.interfaceMode', section: 'appearance', keywords: 'simple full mode interface 简洁 完整 模式', focus: 'interfaceMode' },
  { label: 'management.anchor.weixin', section: 'channels', keywords: 'weixin wechat qr' },
  { label: 'management.anchor.oauth', section: 'mcp', keywords: 'oauth' },
  { label: 'management.anchor.agentRules', section: 'agents', keywords: 'rules' },
  { label: 'management.anchor.agentMemory', section: 'agents', keywords: 'memory' },
  { label: 'management.anchor.pairNode', section: 'nodes', keywords: 'pair' },
  { label: 'management.anchor.nodeApprovals', section: 'nodes', keywords: 'approval' },
  { label: 'management.anchor.approvalRules', section: 'authorization', keywords: 'approve ask' },
  { label: 'management.anchor.platform', section: 'models', keywords: 'platform budget', models: 'platform' },
  { label: 'management.anchor.importAgent', section: 'transfers', keywords: 'import' },
  { label: 'management.anchor.exportAgent', section: 'transfers', keywords: 'export' },
  { label: 'management.anchor.browserNotifications', section: 'notifications', keywords: 'push' },
]

export type ManagementBadge = { text: string; long?: string; tone?: 'muted' | 'accent' | 'warning' | 'danger'; dot?: boolean }
export type ManagementBadges = Partial<Record<ManagementSection, ManagementBadge>>

const TONES: Record<NonNullable<ManagementBadge['tone']>, string> = {
  muted: 'text-fw-text-muted', accent: 'text-fw-accent', warning: 'text-fw-warning', danger: 'text-fw-danger',
}

function Badge({ badge, long = false }: { badge?: ManagementBadge; long?: boolean }) {
  if (!badge) return null
  return <span data-management-badge className={`ml-auto flex shrink-0 items-center gap-1 tabular-nums ${long ? 'text-[13px]' : 'text-[11px]'} ${TONES[badge.tone || 'muted']}`}>
    {badge.dot && <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />}{long && badge.long ? badge.long : badge.text}
  </span>
}

const COLLAPSED_GROUPS_KEY = 'foxwarm_management_nav_groups_v1'
const NAV_HIDDEN_KEY = 'foxwarm_management_nav_hidden_v1'
/** The navigation column shows when the place is at least this wide, leaving the section room for its own list and details. */
export const NAVIGATION_MIN_WIDTH = 1004

function readStored<T>(key: string, parse: (value: string) => T, fallback: T): T {
  try { const value = localStorage.getItem(key); return value === null ? fallback : parse(value) } catch { return fallback }
}
function writeStored(key: string, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value) } catch { /* storage unavailable */ }
}

type NavRow = { key: string; section: ManagementSection; label?: PlainMessageKey; focus?: AppearanceTarget; models?: ModelsSource }

function useNavSearch(query: string, sections: readonly ManagementSection[], availability: ManagementAvailability | undefined, platform: boolean, simple: boolean) {
  const { t, locale } = useI18n()
  const { timeZone, switchable } = useWebUiMode()
  return useMemo(() => {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
    if (!words.length) return null
    const offered = new Set(sections)
    const groupOf = (section: ManagementSection) => (simple ? SIMPLE_GROUPS : MANAGEMENT_GROUPS).find(group => group.sections.includes(section))?.label
    const matches = (texts: string[]) => { const haystack = texts.join(' ').toLocaleLowerCase(); return words.every(word => haystack.includes(word)) }
    const rows: NavRow[] = []
    for (const section of sections) {
      const group = groupOf(section)
      const text = sectionText(section, simple)
      if (matches([section, t(text.label), t(text.description), t(SECTION_TEXT[section].keywords), group ? t(group) : ''])) rows.push({ key: section, section })
    }
    for (const anchor of ANCHORS) {
      if (anchor.focus === 'timeZone' && !timeZone) continue
      if (anchor.focus === 'interfaceMode' && !switchable) continue
      // Simple mode's Appearance leaves out the instance identity.
      if (simple && (anchor.focus === 'instanceName' || anchor.focus === 'tabIcon')) continue
      if (anchor.label === 'management.anchor.weixin' && !availability?.weixin) continue
      if (anchor.label === 'management.anchor.exportAgent' && !availability?.transfers?.export) continue
      if (anchor.label === 'management.anchor.importAgent' && !availability?.transfers?.import) continue
      if (anchor.label === 'management.anchor.platform' && !platform) continue
      const synonyms = anchor.focus === 'instanceName' ? t('management.keywords.identity') : ''
      if (offered.has(anchor.section) && matches([t(anchor.label), anchor.keywords || '', synonyms])) {
        rows.push({ key: `anchor:${anchor.label}`, section: anchor.section, label: anchor.label, focus: anchor.focus, models: anchor.models })
      }
    }
    return rows
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, sections, locale, availability, platform, timeZone, switchable, simple])
}

function SearchField({ value, onChange, onKeyDown, inputRef, autoFocus, phone }: {
  value: string; onChange: (value: string) => void; onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void
  inputRef?: React.RefObject<HTMLInputElement>; autoFocus?: boolean; phone?: boolean
}) {
  const { t } = useI18n()
  if (phone) return <input ref={inputRef} data-management-search type="search" value={value} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown}
    placeholder={t('management.search')} aria-label={t('management.search')} className="mobile-header-search w-full" />
  return <label className="flex h-8 items-center gap-2 rounded-md border border-fw-border bg-fw-surface px-2 text-[13px] text-fw-text-muted focus-within:border-fw-accent-border">
    <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    <input ref={inputRef} data-management-search autoFocus={autoFocus} value={value} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown}
      placeholder={t('management.search')} aria-label={t('management.search')}
      className="min-w-0 flex-1 bg-transparent text-fw-text-strong outline-none placeholder:text-fw-text-muted" />
    {value ? <button type="button" aria-label={t('management.search.clear')} onClick={() => onChange('')} className="text-fw-text-muted hover:text-fw-text"><X className="h-3.5 w-3.5" /></button>
      : <kbd className="rounded border border-fw-border px-1 text-[10px]" aria-hidden="true">/</kbd>}
  </label>
}

function NavList({ section, sections, rows, highlighted, onSelect, badges, elsewhere, variant, collapsedGroups, onToggleGroup, simple }: {
  section: ManagementSection | null
  sections: readonly ManagementSection[]
  rows: NavRow[] | null
  highlighted: number
  onSelect: (row: NavRow) => void
  badges: ManagementBadges
  elsewhere: ReadonlySet<ManagementSection>
  variant: 'column' | 'popover' | 'phone'
  collapsedGroups: ReadonlySet<string>
  onToggleGroup: (id: string) => void
  simple: boolean
}) {
  const { t } = useI18n()
  const phone = variant === 'phone'
  const groups = simple ? SIMPLE_GROUPS : MANAGEMENT_GROUPS
  const sectionLabel = (id: ManagementSection) => sectionText(id, simple).label
  const groupLabel = (id: ManagementSection) => groups.find(group => group.sections.includes(id))?.label
  const item = (row: NavRow, index = -1) => {
    const Icon = SECTION_ICONS[row.section]
    const current = row.section === section && !row.label
    const hint = rows ? (row.label ? t(sectionLabel(row.section)) : groupLabel(row.section) ? t(groupLabel(row.section)!) : null) : null
    const label = row.label ? t(row.label) : t(sectionLabel(row.section))
    if (phone) return <button key={row.key} type="button" data-management-nav={row.label ? undefined : row.section} data-management-nav-anchor={row.label ? row.section : undefined}
      onClick={() => onSelect(row)} className="flex min-h-11 w-full items-center gap-3 border-t border-fw-border-muted px-3.5 py-1.5 text-left first:border-t-0 active:bg-fw-hover">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-fw-surface-sunken text-fw-text"><Icon className="h-4 w-4" /></span>
      <span className="min-w-0 flex-1 truncate text-[15px] text-fw-text-strong">{label}</span>
      {hint && <span className="shrink-0 text-[13px] text-fw-text-muted">{hint}</span>}
      {!rows && <Badge badge={badges[row.section]} long />}
      <ChevronRight className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
    </button>
    return <button key={row.key} type="button" data-management-nav={row.label ? undefined : row.section} data-management-nav-anchor={row.label ? row.section : undefined}
      aria-current={current ? 'page' : undefined} data-highlighted={index >= 0 && index === highlighted || undefined} onClick={() => onSelect(row)}
      className={`group flex h-7 w-full items-center gap-2.5 rounded-md px-2 text-left text-[13px] ${current ? 'bg-fw-accent-surface font-medium text-fw-accent' : index >= 0 && index === highlighted ? 'bg-fw-hover text-fw-text-strong' : 'text-fw-text hover:bg-fw-hover hover:text-fw-text-strong'}`}>
      <Icon className={`h-4 w-4 shrink-0 ${current ? '' : 'text-fw-text-muted group-hover:text-fw-text'}`} aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="max-w-[45%] shrink-0 truncate text-[11px] text-fw-text-muted">{hint}</span>}
      {!row.label && elsewhere.has(row.section) && <span title={t('management.openElsewhere')} aria-label={t('management.openElsewhere')} className="shrink-0"><SquareArrowOutUpRight className="h-3.5 w-3.5 text-fw-text-muted" /></span>}
      {!rows && <Badge badge={badges[row.section]} />}
    </button>
  }
  if (rows) {
    return <div data-management-search-results className={phone ? 'mt-2 overflow-hidden rounded-2xl bg-fw-surface' : 'space-y-0.5'}>
      {!phone && <p className="px-2 pb-1 pt-1 text-[11px] text-fw-text-muted" role="status">{rows.length ? t('management.search.results', { count: rows.length }) : t('management.search.empty')}</p>}
      {rows.length ? rows.map((row, index) => item(row, index)) : phone ? <p className="px-4 py-3 text-sm text-fw-text-muted">{t('management.search.empty')}</p> : null}
    </div>
  }
  const offered = new Set(sections)
  return <div className={phone ? 'space-y-5 pb-8' : 'space-y-2'}>
    {groups.map(group => {
      const items = group.sections.filter(id => offered.has(id))
      if (!items.length) return null
      const collapsed = !phone && !!group.label && collapsedGroups.has(group.id)
      const shown = collapsed ? items.filter(id => id === section) : items
      if (phone) return <section key={group.id} data-management-group={group.id}>
        {group.label && <h3 className="px-4 pb-1.5 text-xs font-medium text-fw-text-muted">{t(group.label)}</h3>}
        <div className="overflow-hidden rounded-2xl bg-fw-surface">{items.map(id => item({ key: id, section: id }))}</div>
      </section>
      return <section key={group.id} data-management-group={group.id}>
        {group.label && <button type="button" onClick={() => onToggleGroup(group.id)} aria-expanded={!collapsed}
          className="flex h-6 w-full items-center gap-1 rounded px-1 text-[11px] font-medium text-fw-text-muted hover:text-fw-text">
          {collapsed ? <ChevronRight className="h-3 w-3" aria-hidden="true" /> : <ChevronDown className="h-3 w-3" aria-hidden="true" />}{t(group.label)}
        </button>}
        <div className="space-y-px">{shown.map(id => item({ key: id, section: id }))}</div>
      </section>
    })}
  </div>
}

export interface ManagementCenterProps {
  /** Identifies this place among the places showing sections. */
  hostId: string
  /**
   * `center`: the Management center tab; `detached`: a section's own tab; `standalone`: a popup,
   * embedded or overlay root; `phone`: the phone's section list and section pages.
   */
  variant: 'center' | 'detached' | 'standalone' | 'phone'
  /** The section shown; on a phone, null shows the section list. */
  section: ManagementSection | null
  availability?: ManagementAvailability
  settingsOnly?: boolean
  onSelect: (section: ManagementSection) => void
  badges?: ManagementBadges
  /** Sections open in their own tab: selecting one shows that tab. */
  elsewhere?: ReadonlySet<ManagementSection>
  onOpenBeside?: (section: ManagementSection) => void
  onMoveBack?: (section: ManagementSection) => void
  /** Phone: returns to the index. */
  onBack?: () => void
  visible?: boolean
  /** Simple mode's Settings: its section whitelist and names, titled Settings. */
  simple?: boolean
  /** Shown below the navigation (column, switcher and phone index). */
  footer?: ReactNode
}

/**
 * The Management center: grouped, searchable navigation beside the shown section. Section
 * content comes from the Management runtime, which places one instance of each section wherever
 * it is shown.
 */
export default function ManagementCenter({
  hostId, variant, section, availability, settingsOnly = false, onSelect, badges = {}, elsewhere = new Set(), onOpenBeside, onMoveBack, onBack,
  visible = true, simple = false, footer,
}: ManagementCenterProps) {
  const { t } = useI18n()
  const phone = variant === 'phone'
  const sections = useOfferedSections(section, availability, settingsOnly, simple)
  const title = t(simple ? 'simple.settings.title' : 'management.title')
  const rootRef = useRef<HTMLDivElement>(null)
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  // On a phone the header's Back first leaves a details page the slot shows (`SystemSplit`).
  const [detailShown, setDetailShown] = useState(false)
  useEffect(() => {
    if (!slot || !phone) return
    const DETAIL = '[data-system-split-layout="detail"]'
    const update = () => setDetailShown(!!slot.querySelector(DETAIL))
    update()
    const observer = new MutationObserver(update)
    observer.observe(slot, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-system-split-layout'] })
    return () => observer.disconnect()
  }, [slot, phone])
  const leaveDetail = () => slot?.querySelector('[data-system-split-layout="detail"]')?.dispatchEvent(new CustomEvent(MANAGEMENT_DETAIL_BACK_EVENT))
  const [actions, setActions] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    const sync = () => setWidth(root.clientWidth)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(root)
    return () => observer.disconnect()
  }, [])

  useManagementHost(hostId, { section, slot, actions, visible, phone, navigation: variant !== 'detached' })

  // A press or focus in section content (rendered through a portal) activates this tab's pane.
  const activation = useWorkbenchContentActivation()
  useEffect(() => {
    if (!activation) return
    const elements = [slot, actions].filter((element): element is HTMLDivElement => !!element)
    const press = (event: PointerEvent | MouseEvent) => { activation.notePress(event.button); activation.activate(event.target as HTMLElement) }
    const note = (event: MouseEvent) => activation.notePress(event.button)
    const focus = (event: FocusEvent) => activation.activate(event.target as HTMLElement)
    for (const element of elements) {
      element.addEventListener('pointerdown', press, true)
      element.addEventListener('mousedown', note, true)
      element.addEventListener('focusin', focus)
    }
    return () => {
      for (const element of elements) {
        element.removeEventListener('pointerdown', press, true)
        element.removeEventListener('mousedown', note, true)
        element.removeEventListener('focusin', focus)
      }
    }
  }, [slot, actions, activation])

  const [navHidden, setNavHidden] = useState(() => readStored(NAV_HIDDEN_KEY, value => value === '1', false))
  const navVisible = (variant === 'center' || variant === 'standalone') && !navHidden && width >= NAVIGATION_MIN_WIDTH
  const [query, setQuery] = useState('')
  const [highlighted, setHighlighted] = useState(0)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => readStored(COLLAPSED_GROUPS_KEY, value => new Set<string>(JSON.parse(value)), new Set<string>()))
  const toggleGroup = (id: string) => setCollapsedGroups(current => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id); else next.add(id)
    writeStored(COLLAPSED_GROUPS_KEY, JSON.stringify([...next]))
    return next
  })
  const { platform, platformFailed } = useContext(ManagementOffers)
  const rows = useNavSearch(query, sections, availability, !!platform, simple)
  // No own catalog is needed where the platform supplies a usable model budget.
  const modelsAttention = availability?.ownModels ? availability.placeholderKeys
    : availability?.ownModels === false && (platformFailed || platform !== undefined) && !((platform?.budgetUsd ?? 0) > 0)
  if (modelsAttention) badges = { ...badges, models: { text: t('management.attention'), tone: 'warning', dot: true } }
  useEffect(() => setHighlighted(0), [query])
  const searchRef = useRef<HTMLInputElement>(null)
  const switcherRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (rows) rootRef.current?.querySelector('[data-highlighted]')?.scrollIntoView({ block: 'nearest' })
  }, [rows, highlighted])

  const [, setAppearanceFocus] = useContext(AppearanceSearch)
  const select = (row: NavRow) => {
    setSwitcherOpen(false)
    setQuery('')
    setAppearanceFocus(row.focus ?? null)
    // Also while the catalog answer is pending: Models applies it if a catalog arrives.
    if (row.models && platform !== null) writeModelsSource(row.models)
    onSelect(row.section)
  }
  const onSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return
    if (!rows) { if (event.key === 'Escape' && switcherOpen) setSwitcherOpen(false); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlighted(index => rows.length ? (index + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length : 0)
    } else if (event.key === 'Enter' && rows[highlighted]) {
      event.preventDefault()
      select(rows[highlighted])
    } else if (event.key === 'Escape') {
      event.preventDefault()
      if (query) setQuery(''); else setSwitcherOpen(false)
    }
  }
  // `/` moves to the search field from anywhere in this place that isn't taking text.
  useEffect(() => {
    const root = rootRef.current
    if (!root || phone || variant === 'detached') return
    const onRootKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return
      const target = event.target as HTMLElement
      if (target.closest('input, textarea, select, [contenteditable="true"], .cm-editor, [role="textbox"]')) return
      if (!navVisible) setSwitcherOpen(true)
      event.preventDefault()
      requestAnimationFrame(() => searchRef.current?.focus())
    }
    root.addEventListener('keydown', onRootKey)
    return () => root.removeEventListener('keydown', onRootKey)
  }, [navVisible, phone, variant])
  useEffect(() => {
    if (!switcherOpen) return
    const close = (event: PointerEvent) => { if (!switcherRef.current?.contains(event.target as Node)) setSwitcherOpen(false) }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [switcherOpen])

  const label = section ? t(sectionText(section, simple).label) : title
  const body = <div ref={setSlot} data-management-slot={section || ''} {...(phone && onBack ? { [MANAGEMENT_HEADER_BACK_ATTRIBUTE]: '' } : {})} className="flex min-h-0 min-w-0 flex-1 flex-col" />

  if (phone) {
    return <div ref={rootRef} data-management-center="phone" data-management-section={section || undefined} className="h-full min-h-0 overflow-hidden bg-fw-canvas">
      <div hidden={!!section} data-management-index className="mobile-page-root h-full min-h-0 overflow-hidden">
        <MobilePageHeader title={simple ? title : t('sidebar.nav.management')}>
          <SearchField phone value={query} onChange={setQuery} inputRef={searchRef} onKeyDown={onSearchKey} />
        </MobilePageHeader>
        <div className="h-full overflow-y-auto px-4" style={{ paddingTop: 'calc(var(--mobile-page-header-height, 120px) + 8px)', paddingBottom: 'calc(var(--foxwarm-app-safe-area-bottom) + 96px)' }}>
          <NavList section={null} sections={sections} rows={rows} highlighted={-1} onSelect={select} badges={badges} elsewhere={elsewhere} variant="phone" collapsedGroups={collapsedGroups} onToggleGroup={toggleGroup} simple={simple} />
          {footer && <div data-management-footer className="mt-5 overflow-hidden rounded-2xl bg-fw-surface">{footer}</div>}
        </div>
      </div>
      {section && <div className="mobile-page-root mobile-management-section flex h-full min-h-0 flex-col overflow-hidden">
        <MobilePageHeader title={label} leading={onBack && <button type="button" onClick={detailShown ? leaveDetail : onBack} aria-label={detailShown ? t('common.back') : t('management.back')} className="mobile-header-circle"><ArrowLeft size={20} /></button>}
          actions={<div ref={setActions} data-management-actions className="flex items-center gap-2" />} />
        {body}
      </div>}
    </div>
  }

  const tabClose = <WorkbenchTabClose className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-hover hover:text-fw-text" iconClassName="h-4 w-4" />
  const tabIcon = (icon: ReactNode) => <WorkbenchTabIcon className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-fw-text-strong text-fw-surface">{icon}</WorkbenchTabIcon>
  const SectionIcon = section ? SECTION_ICONS[section] : LayoutDashboard
  const switcher = <div ref={switcherRef} className="relative min-w-0">
    <button type="button" data-management-switcher aria-expanded={switcherOpen} aria-haspopup="dialog" aria-label={t('management.switchSection')}
      onClick={() => setSwitcherOpen(open => !open)} className="flex h-fw-control-compact w-full min-w-0 items-center gap-1.5 rounded-fw-control border border-fw-border bg-fw-surface px-2 text-left hover:bg-fw-hover">
      {width >= 570 && <><span className="shrink truncate text-[13px] text-fw-text-muted">{title}</span>
        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" aria-hidden="true" /></>}
      <span className="truncate text-[15px] font-semibold text-fw-text-strong">{label}</span>
      <ChevronDown className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
    </button>
    {switcherOpen && <div role="dialog" aria-label={t('management.navigation')} data-management-switcher-menu
      className="absolute left-0 top-full z-30 mt-1 flex max-h-[min(640px,calc(100vh-140px))] w-[260px] flex-col rounded-xl border border-fw-border bg-fw-surface p-2 shadow-xl">
      <SearchField value={query} onChange={setQuery} onKeyDown={onSearchKey} inputRef={searchRef} autoFocus />
      <nav aria-label={t('management.navigation')} className="mt-2 min-h-0 flex-1 overflow-y-auto pr-0.5">
        <NavList section={section} sections={sections} rows={rows} highlighted={highlighted} onSelect={select} badges={badges} elsewhere={elsewhere} variant="popover" collapsedGroups={collapsedGroups} onToggleGroup={toggleGroup} simple={simple} />
      </nav>
      {footer && <div data-management-footer className="mt-2 border-t border-fw-border-muted pt-2">{footer}</div>}
      {navHidden && width >= NAVIGATION_MIN_WIDTH && <button type="button" onClick={() => { setNavHidden(false); setSwitcherOpen(false); writeStored(NAV_HIDDEN_KEY, null) }}
        className="mt-2 flex h-8 items-center gap-2 rounded-md border-t border-fw-border-muted px-2 pt-2 text-[12px] text-fw-text-muted hover:text-fw-text"><PanelLeftOpen className="h-4 w-4" />{t('management.pinNavigation')}</button>}
    </div>}
  </div>

  const workbench = variant !== 'standalone'
  return <div ref={rootRef} data-management-center={variant} data-management-section={section || undefined} data-management-nav-visible={navVisible || undefined}
    className="flex h-full min-h-0 min-w-0 bg-fw-canvas">
    {navVisible && <nav aria-label={t('management.navigation')} className="flex w-[212px] shrink-0 flex-col border-r border-fw-border-muted bg-fw-canvas">
      <WorkbenchHeaderDragArea className="flex h-12 shrink-0 items-center gap-1.5 px-2.5">
        {workbench && tabClose}
        {tabIcon(<LayoutDashboard className="h-4 w-4" />)}
        {/* The 212px column fits one line; English uses a shorter name than the tab title. */}
        <span data-workbench-pane-drag-blank data-management-column-title className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-4 text-fw-text-strong" title={title}>{simple ? title : t('management.columnTitle')}</span>
        <button type="button" title={t('management.collapseNavigation')} aria-label={t('management.collapseNavigation')} onClick={() => { setNavHidden(true); writeStored(NAV_HIDDEN_KEY, '1') }}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-fw-text-muted hover:bg-fw-hover hover:text-fw-text"><PanelLeftClose className="h-4 w-4" /></button>
      </WorkbenchHeaderDragArea>
      <div className="px-2.5 pb-2"><SearchField value={query} onChange={setQuery} onKeyDown={onSearchKey} inputRef={searchRef} /></div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <NavList section={section} sections={sections} rows={rows} highlighted={highlighted} onSelect={select} badges={badges} elsewhere={elsewhere} variant="column" collapsedGroups={collapsedGroups} onToggleGroup={toggleGroup} simple={simple} />
      </div>
      {footer && <div data-management-footer className="shrink-0 border-t border-fw-border-muted px-2 py-2">{footer}</div>}
    </nav>}
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <WorkbenchHeaderDragArea data-management-header className="flex h-12 shrink-0 items-center gap-2 border-b border-fw-border-muted px-3 md:px-4">
        {variant === 'detached' ? <>
          {tabClose}
          {tabIcon(<SectionIcon className="h-4 w-4" />)}
          {width >= 600 && onMoveBack && section && <><button type="button" onClick={() => onMoveBack(section)} className="shrink-0 rounded px-1 text-[13px] text-fw-text-muted hover:text-fw-accent">{t('management.title')}</button>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fw-text-muted" aria-hidden="true" /></>}
          <h1 className="min-w-0 truncate text-[15px] font-semibold text-fw-text-strong">{label}</h1>
        </> : navVisible ? <>
          <h1 className="shrink-0 text-[15px] font-semibold text-fw-text-strong">{label}</h1>
          {section && <span data-workbench-pane-drag-blank className="hidden min-w-0 truncate text-[13px] text-fw-text-muted lg:block">{t(sectionText(section, simple).description)}</span>}
        </> : <>
          {workbench && tabClose}
          {workbench && tabIcon(<LayoutDashboard className="h-4 w-4" />)}
          {switcher}
        </>}
        <div data-workbench-pane-drag-blank className="min-w-2 flex-1 self-stretch" />
        <div ref={setActions} data-management-actions className="flex shrink-0 items-center gap-2" />
        {variant === 'center' && onOpenBeside && section && sections.includes(section) && <button type="button" data-management-open-beside title={t('management.openBesideTitle')} aria-label={t('management.openBeside')}
          onClick={() => onOpenBeside(section)} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-fw-border text-fw-text-muted hover:bg-fw-hover hover:text-fw-text"><Columns2 className="h-4 w-4" /></button>}
        {variant === 'detached' && onMoveBack && section && <button type="button" data-management-move-back title={t('management.moveBack')} aria-label={t('management.moveBack')}
          onClick={() => onMoveBack(section)} className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-fw-border text-fw-text-muted hover:bg-fw-hover hover:text-fw-text"><Undo2 className="h-4 w-4" /></button>}
        {workbench && <WorkbenchPaneControls />}
      </WorkbenchHeaderDragArea>
      {body}
    </div>
  </div>
}
