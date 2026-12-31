import { useState, type ReactNode } from 'react'
import { Archive, Bell, Copy, GitFork, Inbox, Layers, LayoutList, ListTree, MessagesSquare, MoreHorizontal, Pencil, Pin, Plus, RefreshCw, Search, TextQuote, Trash2 } from 'lucide-react'
import ContextMenu, { type ContextMenuEntry } from '../components/ContextMenu'
import Select, { type SelectOption } from '../components/Select'
import MultiSelect from '../components/MultiSelect'
import SegmentedControl from '../components/SegmentedControl'
import Switch from '../components/Switch'
import SecretInput from '../components/SecretInput'
import FormDialog from '../components/FormDialog'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { StatusBadge } from '../components/StatusBadge'
import EmptyState from '../components/EmptyState'
import { SelectionActionBar } from '../components/SelectionActionBar'
import { useI18n } from '../i18n/react'
import { setLocalePreference } from '../i18n'
import { setThemeSelection, useTheme } from '../theme'
import { tooltip } from '../tooltip'

/*
 * The component gallery is the visual reference for shared WebUI components: each specimen is the
 * real component, never a lookalike. Section and specimen captions are development chrome in
 * English; sample content uses the product catalogs, so the gallery also shows both languages.
 *
 * Screenshot tests force pseudo-classes on marked elements: `data-gallery-force="hover"`,
 * `"focus-visible"` or `"active"` (CDP `CSS.forcePseudoState`), so one image shows every state.
 */

type SectionId = 'buttons' | 'fields' | 'select' | 'menus' | 'segmented' | 'dialogs' | 'surfaces'
const SECTIONS: SectionId[] = ['buttons', 'fields', 'select', 'menus', 'segmented', 'dialogs', 'surfaces']

export default function ComponentGallery({ sections }: { sections?: string[] }) {
  const shown = SECTIONS.filter(id => !sections?.length || sections.includes(id))
  return (
    <div data-component-gallery className="min-h-screen bg-fw-canvas font-fw-ui text-fw-text">
      <GalleryToolbar />
      <main className="mx-auto max-w-[1100px] space-y-6 px-4 py-6 lg:px-6">
        {shown.includes('buttons') && <ButtonsSection />}
        {shown.includes('fields') && <FieldsSection />}
        {shown.includes('select') && <SelectSection />}
        {shown.includes('menus') && <MenusSection />}
        {shown.includes('segmented') && <SegmentedSection />}
        {shown.includes('dialogs') && <DialogsSection />}
        {shown.includes('surfaces') && <SurfacesSection />}
      </main>
    </div>
  )
}

function GalleryToolbar() {
  const theme = useTheme()
  const { locale, setLocale } = useLocaleSwitch()
  const themes: SelectOption[] = theme.registry.themes.map(item => ({ value: item.id, label: item.name }))
  return (
    <header data-gallery-toolbar className="sticky top-0 z-10 flex flex-wrap items-center gap-3 border-b border-fw-border bg-fw-surface px-4 py-2">
      <h1 className="mr-auto text-fw-title font-semibold text-fw-text-strong">Component gallery</h1>
      <Select aria-label="Theme" variant="toolbar" value={theme.activeTheme.id} options={themes}
        onChange={id => setThemeSelection({ lightThemeId: id, darkThemeId: id })} />
      <SegmentedControl label="Color mode" size="toolbar" attribute="data-gallery-mode" value={theme.effectiveMode}
        options={[{ value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]}
        onChange={mode => setThemeSelection({ colorMode: mode })} />
      <SegmentedControl label="Language" size="toolbar" attribute="data-gallery-locale" value={locale}
        options={[{ value: 'en', label: 'English' }, { value: 'zh-CN', label: '中文', lang: 'zh-CN' }]}
        onChange={setLocale} />
    </header>
  )
}

function useLocaleSwitch() {
  const { locale } = useI18n()
  return { locale, setLocale: (next: 'en' | 'zh-CN') => { void setLocalePreference(next) } }
}

function Section({ id, title, children }: { id: SectionId; title: string; children: ReactNode }) {
  return (
    <section data-gallery-section={id} className="rounded-fw-md border border-fw-border bg-fw-surface p-4 lg:p-5">
      <h2 className="mb-4 text-fw-ui font-semibold text-fw-text-strong">{title}</h2>
      <div className="space-y-5">{children}</div>
    </section>
  )
}

/** One labelled specimen; `name` is what screenshot tests select. */
function Specimen({ name, label, children, className = '' }: { name: string; label: string; children: ReactNode; className?: string }) {
  return (
    <div data-gallery-specimen={name} className={`min-w-0 ${className}`}>
      <div className="mb-2 text-fw-small text-fw-text-muted">{label}</div>
      {children}
    </div>
  )
}

const STATES = ['rest', 'hover', 'focus-visible', 'active', 'disabled'] as const

function ButtonsSection() {
  const { t } = useI18n()
  const variants = [
    { name: 'primary', className: 'fw-button fw-button-primary', label: t('common.save') },
    { name: 'secondary', className: 'fw-button', label: t('common.cancel') },
    { name: 'ghost', className: 'fw-button fw-button-ghost', label: t('common.refresh') },
    { name: 'danger', className: 'fw-button fw-button-danger', label: t('sessionList.menu.delete') },
  ]
  return (
    <Section id="buttons" title="Buttons">
      <Specimen name="button-states" label="Variant × state: rest, hover, focus-visible, pressed, disabled">
        <div className="grid grid-cols-[6rem_repeat(5,minmax(0,1fr))] items-center gap-x-3 gap-y-3">
          <span />
          {STATES.map(state => <span key={state} className="text-fw-caption text-fw-text-subtle">{state}</span>)}
          {variants.map(variant => (
            <Row key={variant.name} label={variant.name}>
              {STATES.map(state => (
                <span key={state}>
                  <button type="button" className={variant.className} disabled={state === 'disabled'}
                    data-gallery-force={state === 'rest' || state === 'disabled' ? undefined : state}>{variant.label}</button>
                </span>
              ))}
            </Row>
          ))}
        </div>
      </Specimen>
      <Specimen name="button-sizes" label="Sizes: default, compact, icon (compact icon in rows)">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="fw-button fw-button-primary"><Plus className="h-4 w-4" aria-hidden="true" />{t('members.invite.title')}</button>
          <button type="button" className="fw-button fw-button-compact">{t('common.retry')}</button>
          <button type="button" className="fw-button fw-button-icon" aria-label={t('common.refresh')} data-tooltip><RefreshCw className="h-4 w-4" aria-hidden="true" /></button>
          <button type="button" className="fw-button fw-button-ghost fw-button-icon fw-button-compact" aria-label={t('common.copy')} data-tooltip><Copy className="h-4 w-4" aria-hidden="true" /></button>
          <button type="button" className="fw-button fw-button-ghost fw-button-icon fw-button-compact" aria-label="⋯" data-tooltip data-gallery-force="hover"><MoreHorizontal className="h-4 w-4" aria-hidden="true" /></button>
        </div>
      </Specimen>
    </Section>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <><span className="text-fw-small text-fw-text-muted">{label}</span>{children}</>
}

/** The field look of Management forms and dialogs (`MemberAccessDialog`, `FormDialog` content). */
export const GALLERY_FIELD_CLASS = 'fw-field'

function SecretInputSpecimen() {
  const [values, setValues] = useState(['', 'synthetic-value', 'first line\nsecond line\nthird line', 'synthetic-value'])
  return (
    <div className="space-y-2">
      {values.map((value, index) => <SecretInput key={index} aria-label={`secret ${index + 1}`} value={value} disabled={index === 3}
        onChange={next => setValues(current => current.map((item, at) => at === index ? next : item))} />)}
    </div>
  )
}

function FieldsSection() {
  const { t } = useI18n()
  const roles = useRoleOptions()
  return (
    <Section id="fields" title="Fields">
      <div className="grid gap-5 md:grid-cols-2">
        <Specimen name="input-states" label="Text input: rest, hover, focus-visible, invalid, disabled">
          <div className="space-y-2">
            <input className={GALLERY_FIELD_CLASS} aria-label="rest" placeholder={t('members.invite.github')} />
            <input className={GALLERY_FIELD_CLASS} aria-label="hover" defaultValue="octocat" data-gallery-force="hover" />
            <input className={GALLERY_FIELD_CLASS} aria-label="focus" defaultValue="octocat" data-gallery-force="focus-visible" />
            <input className={GALLERY_FIELD_CLASS} aria-label="invalid" defaultValue="@octocat" aria-invalid="true" />
            <input className={GALLERY_FIELD_CLASS} aria-label="disabled" defaultValue="octocat" disabled />
          </div>
        </Specimen>
        <Specimen name="secret-input" label="Secret value: empty, one line, several lines, disabled">
          <SecretInputSpecimen />
        </Specimen>
        <Specimen name="select-states" label="Select trigger: value, placeholder, detail, focus-visible, disabled">
          <div className="space-y-2">
            <Select aria-label="role" className={GALLERY_FIELD_CLASS} value="member" options={roles} onChange={() => {}} />
            <Select aria-label="placeholder" className={GALLERY_FIELD_CLASS} value="" placeholder={t('members.addAgent')} searchable options={AGENTS} onChange={() => {}} />
            <Select aria-label="detail" className={GALLERY_FIELD_CLASS} value="alice" options={PEOPLE} onChange={() => {}} />
            <Select aria-label="focus" className={GALLERY_FIELD_CLASS} value="member" options={roles} onChange={() => {}} data-gallery-force="focus-visible" />
            <Select aria-label="disabled" className={GALLERY_FIELD_CLASS} value="member" options={roles} onChange={() => {}} disabled />
          </div>
        </Specimen>
        <Specimen name="switch-states" label="Switch: off, on, focus-visible, disabled">
          <div className="flex flex-wrap items-center gap-4">
            <Switch aria-label="off" checked={false} onChange={() => {}} />
            <Switch aria-label="on" checked onChange={() => {}} />
            <Switch aria-label="focus" checked onChange={() => {}} data-gallery-force="focus-visible" />
            <Switch aria-label="disabled" checked={false} disabled onChange={() => {}} />
          </div>
        </Specimen>
        <Specimen name="toolbar-filters" label="Toolbar filters: search, Select variant=toolbar, SegmentedControl size=toolbar" className="md:col-span-2">
          <div className="flex flex-wrap items-center gap-2">
            <input className="h-9 w-56 rounded-lg border border-fw-border bg-fw-surface px-3 text-fw-control" placeholder={t('common.search')} aria-label={t('common.search')} />
            <Select variant="toolbar" aria-label="agent" value="" options={[{ value: '', label: t('members.allInAgent', { agent: '*' }) }, ...AGENTS]} onChange={() => {}} />
            <Select variant="toolbar" aria-label="role" value="member" options={roles} onChange={() => {}} />
          </div>
        </Specimen>
      </div>
    </Section>
  )
}

function useRoleOptions(): SelectOption[] {
  const { t } = useI18n()
  return [{ value: 'guest', label: t('members.guest') }, { value: 'member', label: t('members.member') }, { value: 'admin', label: t('members.admin') }]
}

const AGENTS: SelectOption[] = ['main', 'research', 'sandbox', 'support', 'release', 'design-review', 'billing', 'infra', 'docs', 'mobile'].map(id => ({ value: id, label: id }))
const PEOPLE: SelectOption[] = [
  { value: 'alice', label: 'Alice Example', detail: 'alice' },
  { value: 'bob', label: 'Bob Example', detail: 'bob@example.test' },
  { value: 'carol', label: 'Carol Example', detail: 'carol', disabled: true },
]

function SelectSection() {
  const { t } = useI18n()
  const roles = useRoleOptions()
  const [role, setRole] = useState('admin')
  const [agent, setAgent] = useState('')
  const [person, setPerson] = useState('bob')
  const [agents, setAgents] = useState(['research', 'support', 'main'])
  // Applies each change after a short save, as Agent sharing does with one request per change.
  const [shared, setShared] = useState(['research'])
  const [saving, setSaving] = useState(false)
  const saveShared = (next: string[]) => {
    setSaving(true)
    window.setTimeout(() => { setShared(next); setSaving(false) }, 300)
  }
  return (
    <Section id="select" title="Select and multi-select">
      <p className="text-fw-small text-fw-text-muted">Open a list to see it: tests open each one and drive hover and keyboard highlight.</p>
      <div className="grid gap-5 md:grid-cols-3">
        <Specimen name="select-plain" label="Plain list (role)">
          <Select data-gallery-select="plain" aria-label={t('members.role')} className={GALLERY_FIELD_CLASS} value={role} options={roles} onChange={setRole} />
        </Specimen>
        <Specimen name="select-detail" label="Two-line options, disabled option with tag">
          <Select data-gallery-select="detail" aria-label={t('members.share.recipient')} className={GALLERY_FIELD_CLASS} value={person}
            options={PEOPLE.map(option => option.disabled ? { ...option, tag: t('members.share.hasAccess') } : option)} onChange={setPerson} />
        </Specimen>
        <Specimen name="select-searchable" label="Searchable (long list)">
          <Select data-gallery-select="searchable" aria-label={t('members.work')} className={GALLERY_FIELD_CLASS} searchable value={agent}
            placeholder={t('members.addAgent')} options={AGENTS} onChange={setAgent} />
        </Specimen>
      </div>
      <div className="grid gap-5 md:grid-cols-2">
        <Specimen name="multi-select" label="Multi-select: chips in the field, one locked; the list stays open while checking">
          <MultiSelect data-gallery-select="multi" aria-label={t('members.work')} placeholder={t('members.addAgent')} value={agents} options={AGENTS}
            lockedNote={value => value === 'main' ? t('members.personalAssistant') : undefined} onChange={setAgents} />
        </Specimen>
        <Specimen name="multi-select-saving" label="Multi-select that saves each change: the list stays open while saving">
          <MultiSelect data-gallery-select="multi-saving" aria-label={t('members.work')} placeholder={t('members.addAgent')} value={shared} options={AGENTS}
            busy={saving} onChange={saveShared} />
        </Specimen>
        <Specimen name="multi-select-empty" label="Multi-select: empty, disabled">
          <div className="space-y-2">
            <MultiSelect aria-label={t('members.extra')} placeholder={t('members.pickSession')} value={[]} options={AGENTS} onChange={() => {}} />
            <MultiSelect aria-label={t('members.extra')} placeholder={t('members.pickSession')} value={['research']} options={AGENTS} onChange={() => {}} disabled />
          </div>
        </Specimen>
      </div>
      <div className="h-96" aria-hidden="true" />
    </Section>
  )
}

function useSessionMenu(): ContextMenuEntry[] {
  const { t } = useI18n()
  const [notify, setNotify] = useState<'off' | 'once' | 'always'>('once')
  const [view, setView] = useState('grouped')
  const [flags, setFlags] = useState({ usage: true, nodes: false })
  return [
    { key: 'pin', label: t('sessionList.menu.pin'), icon: <Pin size={16} /> },
    { key: 'rename', label: t('sessionList.menu.rename'), icon: <Pencil size={16} /> },
    { key: 'copy', label: t('sessionList.menu.copyId'), icon: <Copy size={16} /> },
    { key: 'sep-1', type: 'separator' },
    { key: 'fork', label: t('sessionList.menu.fork'), icon: <GitFork size={16} /> },
    { key: 'child', label: t('sessionList.menu.createChild'), icon: <ListTree size={16} />, disabled: true },
    { key: 'child-note', type: 'note', label: 'Archived sessions can’t have new child sessions.' },
    { key: 'sep-2', type: 'separator' },
    {
      key: 'notify', label: t('sessionList.menu.notifyIdle'), icon: <Bell size={16} />, value: t(`sessionList.menu.notify.${notify}`),
      submenu: (['off', 'once', 'always'] as const).map(value => ({ key: value, label: t(`sessionList.menu.notify.${value}`), selection: 'radio' as const, checked: notify === value, onSelect: () => setNotify(value) })),
    },
    { key: 'view-header', type: 'header', label: 'View' },
    { key: 'conversation', label: 'Conversation', icon: <MessagesSquare size={16} />, selection: 'radio', checked: view === 'conversation', keepOpen: true, onSelect: () => setView('conversation') },
    { key: 'grouped', label: 'Grouped', icon: <LayoutList size={16} />, selection: 'radio', checked: view === 'grouped', keepOpen: true, onSelect: () => setView('grouped') },
    { key: 'toggles-header', type: 'header', label: 'Show' },
    { key: 'usage', label: 'Usage', icon: <Inbox size={16} />, checked: flags.usage, keepOpen: true, onSelect: () => setFlags(value => ({ ...value, usage: !value.usage })) },
    { key: 'nodes', label: 'Nodes', icon: <Inbox size={16} />, checked: flags.nodes, keepOpen: true, onSelect: () => setFlags(value => ({ ...value, nodes: !value.nodes })) },
    { key: 'sep-3', type: 'separator' },
    { key: 'archive', label: t('sessionList.menu.archive'), icon: <Archive size={16} /> },
    { key: 'delete', label: t('sessionList.menu.delete'), icon: <Trash2 size={16} />, danger: true },
  ]
}

function MenusSection() {
  const { t } = useI18n()
  const entries = useSessionMenu()
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(true)
  return (
    <Section id="menus" title="Context menu">
      <Specimen name="context-menu" label="Groups, disabled item with note, submenu with current value, radio and toggle items, danger item">
        <div className="relative h-[640px]">
          <button ref={setAnchor} type="button" data-gallery-menu-trigger className="fw-button fw-button-icon" aria-label="⋯" data-tooltip
            aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}><MoreHorizontal className="h-4 w-4" aria-hidden="true" /></button>
          <ContextMenu open={open && !!anchor} anchor={anchor} trigger={anchor} preferredPlacement="bottom-start" entries={entries} title="Ship the proration fix" onClose={() => setOpen(false)} />
        </div>
      </Specimen>
      <Specimen name="selection-actions" label="Actions beside selected text">
        <SelectionActionBar label={t('timeline.quote.selection')} actions={[{ id: 'quote', label: t('timeline.quote.action'), icon: <TextQuote size={14} aria-hidden="true" />, run: () => {} }]} />
      </Specimen>
    </Section>
  )
}

function SegmentedSection() {
  const [view, setView] = useState<'list' | 'timeline'>('list')
  const [mode, setMode] = useState<'conversation' | 'grouped' | 'detailed'>('grouped')
  const [period, setPeriod] = useState<'day' | 'week' | 'month'>('week')
  return (
    <Section id="segmented" title="Segmented control">
      <div className="flex flex-wrap items-start gap-6">
        <Specimen name="segmented-text" label="Text (default)">
          <SegmentedControl label="View" attribute="data-gallery-view" value={view} onChange={setView}
            options={[{ value: 'list', label: 'List' }, { value: 'timeline', label: 'Timeline' }]} />
        </Specimen>
        <Specimen name="segmented-compact" label="Compact (page header)">
          <SegmentedControl label="Period" size="compact" attribute="data-gallery-period" value={period} onChange={setPeriod}
            options={[{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }]} />
        </Specimen>
        <Specimen name="segmented-icon" label="Icon">
          <SegmentedControl label="Timeline view" display="icon" attribute="data-gallery-timeline" value={mode} onChange={setMode}
            options={[{ value: 'conversation', label: 'Conversation', icon: MessagesSquare }, { value: 'grouped', label: 'Grouped', icon: LayoutList }, { value: 'detailed', label: 'Detailed', icon: ListTree }]} />
        </Specimen>
        <Specimen name="segmented-icon-compact" label="Icon, compact and toolbar">
          <div className="flex items-center gap-3">
            {(['compact', 'toolbar'] as const).map(size => <SegmentedControl key={size} label={`Timeline view, ${size}`} size={size} display="icon" attribute="data-gallery-timeline" value={mode} onChange={setMode}
              options={[{ value: 'conversation', label: 'Conversation', icon: MessagesSquare }, { value: 'grouped', label: 'Grouped', icon: LayoutList }, { value: 'detailed', label: 'Detailed', icon: ListTree }]} />)}
          </div>
        </Specimen>
        <Specimen name="segmented-fill" label="Fill (menu row)" className="w-72">
          <SegmentedControl label="Timeline view" fill attribute="data-gallery-fill" value={mode} onChange={setMode}
            options={[{ value: 'conversation', label: 'Conversation' }, { value: 'grouped', label: 'Grouped' }, { value: 'detailed', label: 'Detailed' }]} />
        </Specimen>
      </div>
    </Section>
  )
}

function DialogsSection() {
  const { t } = useI18n()
  const roles = useRoleOptions()
  const [dialog, setDialog] = useState<'form' | 'confirm' | null>(null)
  const [role, setRole] = useState('member')
  const [agents, setAgents] = useState(['main', 'research', 'support'])
  return (
    <Section id="dialogs" title="Dialogs">
      <div className="flex flex-wrap gap-2">
        <button type="button" data-gallery-open="form" className="fw-button" onClick={() => setDialog('form')}>{t('members.edit.title')}</button>
        <button type="button" data-gallery-open="confirm" className="fw-button fw-button-danger" onClick={() => setDialog('confirm')}>{t('members.removeAction')}</button>
      </div>
      {dialog === 'form' && (
        <FormDialog title={t('members.edit.title')} description="Alice Example" submitLabel={t('common.save')} onClose={() => setDialog(null)} onSubmit={() => setDialog(null)} data-gallery-dialog="form">
          <div>
            <label htmlFor="gallery-role" className="block text-fw-control font-medium text-fw-text-strong">{t('members.role')}</label>
            <Select id="gallery-role" className={`mt-1 ${GALLERY_FIELD_CLASS}`} value={role} options={roles} onChange={setRole} />
          </div>
          <div>
            <label htmlFor="gallery-work" className="block text-fw-control font-medium text-fw-text-strong">{t('members.work')}</label>
            <MultiSelect id="gallery-work" data-gallery-select="dialog-multi" className="mt-1" aria-label={t('members.work')} placeholder={t('members.addAgent')}
              value={agents} options={AGENTS} lockedNote={value => value === 'main' ? t('members.personalAssistant') : undefined} onChange={setAgents} />
          </div>
          <div>
            <label htmlFor="gallery-handle" className="block text-fw-control font-medium text-fw-text-strong">{t('members.invite.github')}</label>
            <input id="gallery-handle" data-autofocus className={`mt-1 ${GALLERY_FIELD_CLASS}`} defaultValue="alice" />
            <p className="mt-1 text-fw-small text-fw-text-muted">{t('members.invite.hint')}</p>
          </div>
        </FormDialog>
      )}
      {dialog === 'confirm' && (
        <ConfirmDialog title={t('members.removeTitle')} body={t('members.removeConfirm')} confirmLabel={t('members.remove')} onClose={() => setDialog(null)} />
      )}
    </Section>
  )
}

function SurfacesSection() {
  const { t } = useI18n()
  const rows = [
    { id: 'rest', title: 'Ship the proration fix', meta: 'tidepool · 2m', state: undefined },
    { id: 'hover', title: 'Billing support', meta: 'tidepool · 12m', state: 'hover' as const },
    { id: 'selected', title: 'Set up the CI runner', meta: 'infra · 1h', selected: true },
    { id: 'focus', title: 'Prepare v0.5.0', meta: 'release · 3h', state: 'focus-visible' as const },
    { id: 'menu', title: 'Fix failing invoice tests', meta: 'tidepool · 1d', menuTarget: true },
  ]
  return (
    <Section id="surfaces" title="Cards, list rows, tags">
      <div className="grid gap-5 md:grid-cols-2">
        <Specimen name="list-rows" label="List rows: rest, hover, selected, focus-visible, menu target">
          <ul className="rounded-fw-md border border-fw-border bg-fw-surface p-1">
            {rows.map(row => (
              <li key={row.id}>
                <button type="button" data-gallery-force={row.state} aria-current={row.selected || undefined}
                  className={`group flex w-full min-w-0 items-center gap-2 rounded-fw-sm px-3 py-2 text-left transition-colors duration-fw hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring ${row.selected ? 'bg-fw-accent-surface' : ''} ${row.menuTarget ? 'outline outline-1 -outline-offset-1 outline-fw-border-strong' : ''}`}>
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-fw-ui ${row.selected ? 'font-medium text-fw-accent' : 'text-fw-text-strong'}`}>{row.title}</span>
                    <span className="block truncate text-fw-small text-fw-text-muted">{row.meta}</span>
                  </span>
                  <MoreHorizontal className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </Specimen>
        <div className="space-y-5">
          <Specimen name="cards" label="Card (flat) and empty state">
            <div className="rounded-fw-md border border-fw-border bg-fw-surface">
              <div className="border-b border-fw-border px-4 py-3 text-fw-ui font-semibold text-fw-text-strong">{t('members.invites.title')}</div>
              <EmptyState icon={<Inbox />} title={t('members.empty')} description={t('members.emptyHint')} action={<button type="button" className="fw-button fw-button-primary">{t('members.invite.title')}</button>} />
            </div>
          </Specimen>
          <Specimen name="tags" label="Status badges and tags">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge tone="success">{t('common.online')}</StatusBadge>
              <StatusBadge tone="accent">{t('tasks.status.active')}</StatusBadge>
              <StatusBadge tone="warning">{t('common.unavailable')}</StatusBadge>
              <StatusBadge>{t('common.offline')}</StatusBadge>
              <span className="rounded-fw-tag bg-fw-accent-surface px-1.5 py-0.5 text-fw-caption font-medium text-fw-accent">{t('members.share.hasAccess')}</span>
              <span className="rounded-fw-tag bg-fw-neutral-surface px-1.5 py-0.5 text-fw-caption text-fw-text-muted">gallery</span>
              <kbd className="rounded-fw-sm border border-fw-border bg-fw-surface-sunken px-1.5 text-fw-caption text-fw-text-muted">Ctrl K</kbd>
            </div>
          </Specimen>
          <Specimen name="tooltip" label="Tooltip: name, name and shortcut, name and description, disabled with its reason">
            <div className="flex gap-2">
              <button type="button" className="fw-button fw-button-icon" aria-label={t('common.copy')} data-tooltip><Copy className="h-4 w-4" aria-hidden="true" /></button>
              <button type="button" className="fw-button fw-button-icon" aria-label={t('globalSearch.field')} {...tooltip({ keys: 'Ctrl+K' })}><Search className="h-4 w-4" aria-hidden="true" /></button>
              <button type="button" className="fw-button fw-button-icon" aria-label={t('sessionMenu.view.grouped')} {...tooltip({ detail: t('sessionMenu.view.groupedDetail') })}><Layers className="h-4 w-4" aria-hidden="true" /></button>
              <button type="button" className="fw-button fw-button-icon" disabled aria-label={t('sidebar.newSession')} {...tooltip({ detail: t('agentCreation.frozen') })}><Plus className="h-4 w-4" aria-hidden="true" /></button>
            </div>
          </Specimen>
        </div>
      </div>
    </Section>
  )
}
