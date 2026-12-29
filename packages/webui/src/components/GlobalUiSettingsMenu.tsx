import { isMember } from '../memberAccess'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Bell, CircleHelp, Contrast, Download, FileText, LogOut, MessageCircle, Monitor, Moon, Palette, RefreshCw, Settings, Sun } from 'lucide-react'
import { openPersonalNotifications } from './PersonalNotifications'
import { useTheme } from '../theme/useTheme'
import ReloadAppButton from './ReloadAppButton'
import { MENU_VIEWPORT_GUTTER, clampAnchoredMenuHorizontally, listenForFocusIntoFrame, readHorizontalViewportBounds } from './menuPositioning'
import { useI18n } from '../i18n/react'
import { saveWebUiMode, useWebUiMode } from '../webUiMode'
import { confirmDiscardModels } from '../management/modelsDraft'
import { canSignOut, signOutAccount } from '../accountLogin'
import { downloadBrowserLog } from '../browserLog/client'
import { cloudHelpUrl, useHostedSpace } from '../cloudSpace'
import SegmentedControl from './SegmentedControl'

const COLOR_MODE_KEYS = {
  auto: 'sidebar.settings.colorMode.auto',
  light: 'sidebar.settings.colorMode.light',
  dark: 'sidebar.settings.colorMode.dark',
} as const
const COLOR_MODE_ICONS = { auto: Monitor, light: Sun, dark: Moon } as const

interface GlobalUiSettingsMenuProps {
  menuAlign?: 'start' | 'end'
  menuSide?: 'top' | 'bottom'
  /** `rail` is the collapsed sidebar's smaller button. */
  variant?: 'toolbar' | 'rail'
  onOpenSetup: () => void
  onOpenLogs?: () => void
  setupActive?: boolean
}

/** The settings button: its menu opens Appearance, sets the color mode and holds the Application actions. */
export default function GlobalUiSettingsMenu({ menuAlign = 'end', menuSide = 'bottom', variant = 'toolbar', onOpenSetup, onOpenLogs, setupActive = false }: GlobalUiSettingsMenuProps) {
  const theme = useTheme()
  const { t, locale } = useI18n()
  const [open, setOpen] = useState(false)
  // Only the standalone page switches modes; popups and embedded roots never do.
  const modeSwitch = useWebUiMode().switchable
  const [switching, setSwitching] = useState(false)
  const [switchFailed, setSwitchFailed] = useState(false)
  // A Cloud space's login can sign out (an account login is revoked on the server); file mode has no sign-out.
  const cloud = useHostedSpace()
  const signOut = canSignOut(cloud)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  const menuId = useId()
  // The mode names are lowercase for use inside sentences; as labels they start capitalized, as in Appearance.
  const colorModeOptions = (['auto', 'light', 'dark'] as const).map(mode => { const text = t(COLOR_MODE_KEYS[mode]); return { value: mode, label: text.charAt(0).toLocaleUpperCase() + text.slice(1), icon: COLOR_MODE_ICONS[mode] } })
  const chooseColorMode = (mode: 'auto' | 'light' | 'dark') => {
    theme.setColorMode(mode)
    setOpen(false)
  }
  const rail = variant === 'rail'
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null)
  const [menuOffset, setMenuOffset] = useState(0)
  const [menuPositioned, setMenuPositioned] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node) && !menuRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false)
        menuTriggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleEscape)
    const stopFrameFocus = listenForFocusIntoFrame(() => setOpen(false))
    return () => {
      stopFrameFocus()
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!open) {
      setMenuOffset(0)
      setMenuPositioned(false)
      return
    }
    let animationFrame = 0
    let lastGeometry = ''
    const updatePosition = () => {
      const anchor = rootRef.current
      const menu = menuRef.current
      if (!anchor || !menu) return
      const viewport = readHorizontalViewportBounds()
      const maxWidth = Math.max(0, viewport.right - viewport.left - MENU_VIEWPORT_GUTTER * 2)
      menu.style.maxWidth = `${maxWidth}px`
      const anchorRect = anchor.getBoundingClientRect()
      if (menuSide === 'top') {
        const viewportTop = window.visualViewport?.offsetTop || 0
        menu.style.maxHeight = `${Math.max(0, anchorRect.top - viewportTop - MENU_VIEWPORT_GUTTER - 8)}px`
      } else {
        menu.style.maxHeight = ''
      }
      const menuRect = menu.getBoundingClientRect()
      const geometry = [anchorRect.left, anchorRect.right, menuRect.width, viewport.left, viewport.right, menuAlign].join(':')
      if (geometry !== lastGeometry) {
        lastGeometry = geometry
        const placement = clampAnchoredMenuHorizontally({
          anchorLeft: anchorRect.left,
          anchorRight: anchorRect.right,
          menuWidth: menuRect.width,
          viewport,
          align: menuAlign,
        })
        setMenuOffset(current => Math.abs(current - placement.offset) < 0.25 ? current : placement.offset)
        setMenuPositioned(true)
      }
    }
    const watchGeometry = () => {
      updatePosition()
      animationFrame = window.requestAnimationFrame(watchGeometry)
    }
    watchGeometry()
    return () => window.cancelAnimationFrame(animationFrame)
  }, [menuAlign, menuSide, open])

  const menuButtonClass = 'fw-panel-row flex w-full items-center justify-between px-2 py-1.5 text-left text-xs text-fw-text'
  const menuAlignClass = menuAlign === 'start' ? 'left-0' : 'right-0'

  return (
    <div ref={rootRef} className="relative">
      {/* One button: the menu leads with Appearance, so every setting and the switch to simple mode
          are one click away. The wrapper keeps its frame and test hook. */}
      <div
        data-global-ui-settings-split
        className={`flex overflow-hidden rounded-lg border ${setupActive ? 'border-fw-accent-border dark:border-fw-accent-border' : 'border-fw-border dark:border-fw-border'}`}
      >
        <button
          ref={menuTriggerRef}
          type="button"
          onClick={() => setOpen(current => !current)}
          className={`inline-flex items-center justify-center transition focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-fw-focus-ring/40 ${rail ? 'h-8 w-8' : 'h-[34px] w-[34px]'} ${setupActive ? 'bg-fw-accent-surface text-fw-accent dark:bg-fw-accent-surface-strong/40 dark:text-fw-accent' : open ? 'bg-fw-hover text-fw-text-strong dark:text-fw-text-inverse' : 'text-fw-text hover:bg-fw-hover hover:text-fw-text-strong dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse'}`}
          data-tooltip={t('sidebar.settings.menu')}
          aria-label={t('sidebar.settings.openMenu')}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
        >
          <Settings className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="dialog"
          aria-label={t('sidebar.settings.menu')}
          data-global-ui-settings-menu
          className={`absolute ${menuAlignClass} ${menuSide === 'top' ? 'bottom-full mb-2 overflow-y-auto' : 'top-full mt-2'} fw-popover z-50 w-72`}
          style={{ transform: `translateX(${menuOffset}px)`, visibility: menuPositioned ? 'visible' : 'hidden' }}
        >
          {/* Same inset, icon and text size as the Application rows below, so all rows line up. */}
          <div className="border-b border-fw-border px-4 py-2 dark:border-fw-border">
            {!isMember() && (
              <button type="button" data-open-appearance="" aria-current={setupActive ? 'page' : undefined} className={menuButtonClass} onClick={() => { setOpen(false); onOpenSetup() }}>
                <span className="inline-flex items-center gap-2"><Palette className="h-3.5 w-3.5" aria-hidden="true" />{t('sidebar.settings.appearance')}</span>
              </button>
            )}
            {/* One row beside Appearance: the label, then the three modes as icons with their names as tooltips. */}
            <div data-color-mode-row className="mt-0.5 flex items-center justify-between gap-2 pl-2">
              <span className="inline-flex items-center gap-2 text-xs text-fw-text"><Contrast className="h-3.5 w-3.5" aria-hidden="true" />{t('sidebar.settings.colorMode')}</span>
              <SegmentedControl label={t('sidebar.settings.colorMode')} value={theme.selection.colorMode} options={colorModeOptions}
                onChange={chooseColorMode} attribute="data-color-mode" size="compact" display="icon" />
            </div>
          </div>

          <div className="px-4 py-3">
            <div className="mb-2 text-xs font-medium text-fw-text-muted">{t('sidebar.settings.application')}</div>
            <div className="space-y-1">
              <ReloadAppButton className={menuButtonClass}>
                <span className="inline-flex items-center gap-2"><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{t('sidebar.settings.reload')}</span>
              </ReloadAppButton>
              {!isMember() && onOpenLogs && <button type="button" className={menuButtonClass} onClick={() => { onOpenLogs(); setOpen(false) }}><span className="inline-flex items-center gap-2"><FileText className="h-3.5 w-3.5" aria-hidden="true" />{t('sidebar.settings.openLogs')}</span></button>}
              {isMember() && <button type="button" className={menuButtonClass} onClick={() => { setOpen(false); openPersonalNotifications() }}><span className="inline-flex items-center gap-2"><Bell className="h-3.5 w-3.5" aria-hidden="true" />{t('management.section.notifications')}</span></button>}
              {isMember() && <button type="button" data-download-browser-log className={menuButtonClass} onClick={() => { void downloadBrowserLog(); setOpen(false) }}><span className="inline-flex items-center gap-2"><Download className="h-3.5 w-3.5" aria-hidden="true" />{t('sidebar.settings.downloadBrowserLog')}</span></button>}
              {modeSwitch && <button type="button" data-switch-simple-mode className={menuButtonClass} disabled={switching} onClick={async () => {
                if (!confirmDiscardModels()) return
                setSwitching(true)
                setSwitchFailed(false)
                try { await saveWebUiMode('simple') } catch { setSwitchFailed(true) } finally { setSwitching(false) }
              }}><span className="inline-flex items-center gap-2"><MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />{t('simple.menu.switchToSimple')}</span></button>}
              {switchFailed && <div role="alert" className="px-2 text-xs text-fw-danger">{t('simple.menu.switchFailed')}</div>}
              {cloud && <a data-cloud-help href={cloudHelpUrl(locale)} target="_blank" rel="noopener noreferrer" className={menuButtonClass} onClick={() => setOpen(false)}><span className="inline-flex items-center gap-2"><CircleHelp className="h-3.5 w-3.5" aria-hidden="true" />{t('sidebar.settings.help')}</span></a>}
              {signOut && <button type="button" data-account-sign-out className={menuButtonClass} disabled={signingOut} onClick={async () => {
                if (!confirmDiscardModels()) return
                setSigningOut(true)
                setSignOutFailed(false)
                if (!await signOutAccount()) { setSignOutFailed(true); setSigningOut(false) }
              }}><span className="inline-flex items-center gap-2"><LogOut className="h-3.5 w-3.5" aria-hidden="true" />{t('sidebar.settings.signOut')}</span></button>}
              {signOutFailed && <div role="alert" className="px-2 text-xs text-fw-danger">{t('sidebar.settings.signOutFailed')}</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
