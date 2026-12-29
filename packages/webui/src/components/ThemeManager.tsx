import { useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Download, Trash2, Upload, Sun, Moon, Check, X, Expand } from 'lucide-react'
import { DEFAULT_THEME_ID } from '../theme/builtins'
import { THEME_FILE_SUFFIX, themeVariantCssVariables, type ThemeManifest, type ThemeVariant } from '../theme/manifest'
import { useTheme } from '../theme/useTheme'
import ThemeWorkbenchPreview from './ThemeWorkbenchPreview'
import { useI18n } from '../i18n/react'
import { useConfirm } from './ConfirmDialog'
import { SavedStatus, useSavedStatus } from './SaveBar'
import SegmentedControl from './SegmentedControl'

function downloadTheme(serialized: string, name: string) {
  const safeName = name.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'foxwarm-theme'
  const url = URL.createObjectURL(new Blob([serialized], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${safeName}${THEME_FILE_SUFFIX}`
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
}

function ThemePreview({ variant }: { variant: ThemeVariant }) {
  return <span className="theme-card-preview theme-thumb" aria-hidden="true" style={themeVariantCssVariables(variant) as CSSProperties}>
    <span className="theme-thumb-sidebar"><i /><b /></span>
    <span className="theme-thumb-workspace">
      <span className="theme-thumb-tabs"><i /></span>
      <span className="theme-thumb-chat"><i className="theme-thumb-user" /><i className="theme-thumb-assistant" /><i className="theme-thumb-tool" /></span>
      <span className="theme-thumb-composer" />
    </span>
  </span>
}

/** Both variants in one drawing, cut along a diagonal: light on the left, dark on the right. */
function ThemeSplitPreview({ variants }: { variants: ThemeManifest['variants'] }) {
  return <span className="theme-card-preview theme-split" aria-hidden="true">
    {(['light', 'dark'] as const).map(mode => <span key={mode} className={`theme-half theme-half-${mode}`} style={themeVariantCssVariables(variants[mode]) as CSSProperties}>
      <span className="theme-half-tabs" /><span className="theme-half-sidebar" /><i className="theme-half-accent" /><i className="theme-half-selected" />
      <i className="theme-half-user" /><i className="theme-half-assistant" /><i className="theme-half-tool" /><i className="theme-half-composer" />
    </span>)}
  </span>
}

export default function ThemeManager() {
  const theme = useTheme()
  const { t } = useI18n()
  const modeText = (mode: 'auto' | 'light' | 'dark') => t(`sidebar.settings.colorMode.${mode}`)
  const panelTitle = (mode: 'light' | 'dark') => t(mode === 'light' ? 'appearance.lightTheme' : 'appearance.darkTheme')
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const [message, setMessage] = useState<{ kind: 'error' | 'warning' | 'success'; text: string } | null>(null)
  const [preview, setPreview] = useState<{ id: string; mode: 'light' | 'dark' } | null>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  const openerRef = useRef<HTMLButtonElement | null>(null)
  const titleId = useId()
  const previewTheme = preview ? theme.registry.themes.find(candidate => candidate.id === preview.id) : undefined
  const closePreview = () => { setPreview(null) }

  useEffect(() => {
    if (preview && !previewTheme) setPreview(null)
  }, [preview, previewTheme])

  useEffect(() => {
    if (!preview) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const modal = modalRef.current
    const root = modal?.parentElement
    const siblings = [...document.body.children].filter((element): element is HTMLElement => element instanceof HTMLElement && element !== root)
    const previousInert = siblings.map(element => element.inert)
    siblings.forEach(element => { element.inert = true })
    modal?.querySelector<HTMLButtonElement>('[data-theme-preview-close]')?.focus({ preventScroll: true })
    const keydown = (event: KeyboardEvent) => {
      // A confirmation opened from the preview (Delete theme) handles its own keys.
      if (document.querySelector('dialog[open]:modal')) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setPreview(null); return }
      if (event.key !== 'Tab' || !modal) return
      const controls = [...modal.querySelectorAll<HTMLElement>('button:not(:disabled), input, select, [tabindex="0"]')]
      const first = controls[0], last = controls[controls.length - 1]
      if (!first || !last) { event.preventDefault(); modal.focus(); return }
      if (event.shiftKey && (document.activeElement === first || !modal.contains(document.activeElement))) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && (document.activeElement === last || !modal.contains(document.activeElement))) { event.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', keydown, true)
    return () => {
      document.body.style.overflow = previousOverflow
      siblings.forEach((element, index) => { element.inert = previousInert[index] })
      document.removeEventListener('keydown', keydown, true)
      if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true })
      else document.querySelector<HTMLButtonElement>('[data-theme-color-mode]')?.focus({ preventScroll: true })
    }
  }, [!!preview])

  const reportInstall = (result: ReturnType<typeof theme.installTheme>) => {
    if (!result.ok) {
      setMessage({ kind: 'error', text: result.errors.join('\n') })
      return false
    }
    setMessage(result.warnings.length > 0
      ? { kind: 'warning', text: t('appearance.importWarnings', { warnings: result.warnings.join('\n') }) }
      : { kind: 'success', text: t('appearance.imported', { name: result.theme.name }) })
    return true
  }

  const importTheme = async (file: File | undefined) => {
    if (!file) return
    setMessage(null)
    try {
      const serialized = await file.text()
      let result = theme.installTheme(serialized)
      if (!result.ok && result.conflictTheme && window.confirm(t('appearance.confirmReplace', { name: result.conflictTheme.name }))) {
        result = theme.installTheme(serialized, { replace: true })
      }
      if (reportInstall(result) && result.ok) setPreview({ id: result.theme.id, mode: theme.effectiveMode })
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const exportTheme = () => {
    if (!previewTheme) return
    const serialized = theme.exportTheme(previewTheme.id)
    if (!serialized) { setMessage({ kind: 'error', text: t('appearance.exportFailed') }); return }
    downloadTheme(serialized, previewTheme.name)
  }

  const { confirm, dialog: confirmDialog } = useConfirm()
  const status = useSavedStatus()
  const deleteTheme = async () => {
    if (!previewTheme || previewTheme.id.startsWith('foxwarm.')) return
    if (!await confirm({ title: t('appearance.confirmDelete', { name: previewTheme.name }), confirmLabel: t('appearance.delete') })) return
    if (theme.removeTheme(previewTheme.id)) { closePreview(); setMessage({ kind: 'success', text: t('appearance.deleted') }) }
    else setMessage({ kind: 'error', text: t('appearance.deleteFailed') })
  }

  const separate = theme.selection.separateThemes
  /** The theme a mode shows: the default stands in for a choice that is no longer installed. */
  const chosenId = (mode: 'light' | 'dark') => {
    const stored = mode === 'light' ? theme.selection.lightThemeId : theme.selection.darkThemeId
    return theme.registry.themes.some(option => option.id === stored) ? stored : DEFAULT_THEME_ID
  }
  // While one theme serves both modes, choosing it for either mode chooses it for both.
  const applyTheme = (mode: 'light' | 'dark') => {
    if (!previewTheme) return
    theme.setThemeForMode(mode, previewTheme.id)
    status.markSaved()
    closePreview()
    setMessage(null)
  }

  const actionClass = 'inline-flex items-center justify-center gap-1.5 rounded-lg border border-fw-border bg-fw-surface px-3 py-2 text-xs font-medium text-fw-text hover:bg-fw-hover disabled:cursor-not-allowed disabled:opacity-40'

  const auto = theme.selection.colorMode === 'auto'
  // Auto shows one split card per theme, or a column for each mode; a fixed mode shows its own.
  const panels: Array<'both' | 'light' | 'dark'> = !auto ? [theme.effectiveMode] : separate ? ['light', 'dark'] : ['both']
  const panelNote = (mode: 'light' | 'dark') => {
    if (auto) return theme.effectiveMode === mode ? t('appearance.active') : ''
    const other = mode === 'light' ? 'dark' : 'light'
    if (!separate) return t('appearance.alsoUsed', { mode: modeText(other) })
    return t('appearance.otherTheme', { theme: panelTitle(other), name: theme.registry.themes.find(option => option.id === chosenId(other))!.name })
  }

  return (
    <div data-theme-manager className="theme-manager">
      {confirmDialog}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-x-3">
          <h3 className="text-fw-control font-semibold text-fw-text-strong">{t('appearance.theme')}</h3>
          <SavedStatus show={status.saved} />
        </div>
        <div className="flex flex-wrap gap-2">
          <SegmentedControl label={t('sidebar.settings.colorMode')} attribute="data-theme-color-mode" value={theme.selection.colorMode}
            options={(['auto', 'light', 'dark'] as const).map(mode => { const text = modeText(mode); return { value: mode, label: text.charAt(0).toLocaleUpperCase() + text.slice(1) } })}
            onChange={mode => { if (mode !== theme.selection.colorMode) { theme.setColorMode(mode); status.markSaved() } setMessage(null) }} />
          <button type="button" data-theme-control onClick={event => { openerRef.current = event.currentTarget; fileInputRef.current?.click() }} className={`appearance-control ${actionClass}`}><Upload className="h-3.5 w-3.5" />{t('appearance.import')}</button>
        </div>
      </div>
      <input ref={fileInputRef} type="file" accept=".json,.foxwarm-theme.json,application/json" className="hidden" onChange={event => { void importTheme(event.currentTarget.files?.[0]) }} />
      <label className="mt-3 flex min-h-fw-control w-fit cursor-pointer items-center gap-2 text-fw-control text-fw-text max-md:min-h-11">
        <input type="checkbox" data-theme-separate checked={separate} className="size-4 shrink-0 accent-fw-accent"
          onChange={event => { theme.setSeparateThemes(event.target.checked); status.markSaved(); setMessage(null) }} />
        {t('appearance.separateThemes')}
      </label>
      <div className={`theme-choice-columns mt-3 ${panels.length === 2 ? 'theme-choice-paired' : ''}`}>
        {panels.map(panel => {
          const mode = panel === 'both' ? theme.effectiveMode : panel
          const ModeIcon = mode === 'light' ? Sun : Moon
          return <section key={panel} data-theme-mode-panel={panel} aria-label={panel === 'both' ? t('appearance.sharedTheme') : panelTitle(panel)}>
            {panel !== 'both' && <div className="mb-2 flex items-center gap-2 text-fw-ui font-medium text-fw-text-strong"><ModeIcon className="h-4 w-4 shrink-0 text-fw-text-muted" /><h4 className="shrink-0">{panelTitle(panel)}</h4><span data-theme-panel-note className="ml-auto min-w-0 truncate text-fw-small font-normal text-fw-text-muted">{panelNote(panel)}</span></div>}
            <div className="theme-card-grid">
              {theme.registry.themes.map(option => {
                const selected = option.id === chosenId(mode)
                return <div key={option.id} className={`theme-option-card relative ${selected ? 'border-fw-accent-border bg-fw-accent-surface' : 'border-fw-border bg-fw-surface hover:bg-fw-hover'}`}>
                  <button type="button" data-theme-option={option.id} data-theme-option-mode={panel} data-theme-surface="medium" aria-pressed={selected}
                    aria-label={separate ? t('appearance.applyTheme', { name: option.name, mode: modeText(mode) }) : t('appearance.applyShared', { name: option.name })}
                    onClick={() => { theme.setThemeForMode(mode, option.id); if (!selected) status.markSaved(); setMessage(null) }} className="theme-option-select w-full text-left">
                    {panel === 'both' ? <ThemeSplitPreview variants={option.variants} /> : <ThemePreview variant={option.variants[panel]} />}
                    <span className="theme-option-caption flex min-w-0 items-center gap-1 pl-1 pr-8"><span title={option.name} className="min-w-0 flex-1 truncate text-fw-control font-medium text-fw-text-strong">{option.name}</span>{selected && <Check className="h-3 w-3 shrink-0 text-fw-accent" aria-hidden="true" />}</span>
                  </button>
                  <button type="button" data-theme-preview={option.id} data-theme-preview-mode={panel} data-tooltip={t('appearance.previewTheme')}
                    aria-label={panel === 'both' ? t('appearance.previewNamed', { name: option.name }) : t('appearance.previewVariant', { name: option.name, mode: modeText(panel) })}
                    onClick={event => { openerRef.current = event.currentTarget; setPreview({ id: option.id, mode }); setMessage(null) }} className="theme-preview-open"><Expand className="h-3.5 w-3.5" aria-hidden="true" /></button>
                </div>
              })}
            </div>
          </section>
        })}
      </div>
      {preview && previewTheme && createPortal(
        <div className="theme-preview-backdrop" data-theme-preview-backdrop onPointerDown={event => { if (event.target === event.currentTarget) closePreview() }}>
          <div ref={modalRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-theme-preview-dialog className="theme-preview-dialog">
            <header className="flex shrink-0 items-center gap-3 border-b border-fw-border px-5 py-4">
              <div className="min-w-0 flex-1"><h2 id={titleId} className="truncate text-base font-semibold text-fw-text-strong">{previewTheme.name}</h2><span className="text-xs text-fw-text-muted">{t(previewTheme.id.startsWith('foxwarm.') ? 'appearance.builtIn' : 'appearance.custom')}</span></div>
              <button type="button" data-theme-preview-close aria-label={t('appearance.closePreview')} data-tooltip onClick={closePreview} className="rounded p-2 text-fw-text-muted hover:bg-fw-hover hover:text-fw-text-strong"><X className="h-4 w-4" /></button>
            </header>
            <div className="min-h-0 overflow-y-auto px-5 py-4">
              <div className="mb-3 flex justify-center gap-1" aria-label={t('appearance.previewMode')}>
                {(['light', 'dark'] as const).map(mode => { const Icon = mode === 'light' ? Sun : Moon; return <button key={mode} type="button" aria-pressed={preview.mode === mode} aria-label={t('appearance.previewAs', { mode: modeText(mode) })} onClick={() => setPreview({ ...preview, mode })} className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs capitalize ${preview.mode === mode ? 'bg-fw-selected text-fw-accent' : 'text-fw-text-muted hover:bg-fw-hover'}`}><Icon className="h-3.5 w-3.5" />{modeText(mode)}</button> })}
              </div>
              <ThemeWorkbenchPreview variant={previewTheme.variants[preview.mode]} />
            </div>
            <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-fw-border px-5 py-4">
              <button type="button" aria-label={t('appearance.exportTheme')} onClick={exportTheme} className={actionClass}><Download className="h-3.5 w-3.5" />{t('appearance.export')}</button>
              {!previewTheme.id.startsWith('foxwarm.') && <button type="button" aria-label={t('appearance.deleteTheme')} onClick={deleteTheme} className={`${actionClass} border-fw-danger-border text-fw-danger hover:bg-fw-danger-surface`}><Trash2 className="h-3.5 w-3.5" />{t('appearance.delete')}</button>}
              <div className="ml-auto flex flex-wrap gap-2">
                {(separate ? ['light', 'dark'] as const : ['both'] as const).map(slot => {
                  const mode = slot === 'both' ? preview.mode : slot
                  const selected = chosenId(mode) === previewTheme.id
                  const Icon = selected || slot === 'both' ? Check : slot === 'light' ? Sun : Moon
                  const label = slot === 'both'
                    ? t(selected ? 'appearance.active' : 'appearance.useTheme')
                    : t(selected ? 'appearance.selectedMode' : 'appearance.applyMode', { mode: modeText(slot) })
                  return <button key={slot} type="button" data-theme-apply={slot} disabled={selected} onClick={() => applyTheme(mode)} className={`inline-flex items-center gap-1.5 rounded border px-3 py-2 text-xs font-medium ${selected ? 'border-fw-border text-fw-text-muted' : preview.mode === mode ? 'border-fw-accent bg-fw-accent text-fw-accent-text hover:bg-fw-accent-muted' : 'border-fw-border bg-fw-surface text-fw-text hover:bg-fw-hover'}`}><Icon className="h-3.5 w-3.5" />{label}</button>
                })}
              </div>
            </footer>
          </div>
        </div>, document.body)}
      {theme.registry.errors.length > 0 && <div role="alert" className="mt-4 text-xs text-fw-warning">{theme.registry.errors.join('\n')}</div>}
      {message && <div role={message.kind === 'error' ? 'alert' : 'status'} className={`mt-4 whitespace-pre-wrap rounded-lg border px-3 py-2 text-xs ${message.kind === 'error' ? 'border-fw-danger-border bg-fw-danger-surface text-fw-danger' : message.kind === 'warning' ? 'border-fw-warning-border bg-fw-warning-surface text-fw-warning' : 'border-fw-success-border bg-fw-success-surface text-fw-success'}`}>{message.text}</div>}
    </div>
  )
}
