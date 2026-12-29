import { isMember } from '../memberAccess'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Bell, ChevronsUpDown, CircleHelp, Cpu, Download, LayoutPanelLeft, LogOut, MessageCircle } from 'lucide-react'
import { openPersonalNotifications } from './PersonalNotifications'
import { useTheme } from '../theme/useTheme'
import { LOCALE_NAMES, type LocalePreference } from '../i18n'
import { useI18n, useLocalePreference } from '../i18n/react'
import { formattingLocale } from '../i18n/format'
import { canSignOut, signedInAccount, signOutAccount } from '../accountLogin'
import { downloadBrowserLog } from '../browserLog/client'
import { cloudHelpUrl, useHostedSpace } from '../cloudSpace'
import { allowanceUsedShare, refreshPlatformUsage, usePlatformUsageSnapshot, type PlatformUsage } from '../platformUsage'
import { API_BASE_PATH } from '../config'
import { webUiRealtime } from '../realtime'
import { useLocalDay, useUsageReport } from '../useUsageReport'
import { usageQuery, usageRange } from '../usageOverview'
import { formatUsdCost } from '../usageCost'
import SimpleAllowance from './SimpleAllowance'
import { FoxwarmMark } from './FoxwarmMark'

const COLOR_MODES = ['auto', 'light', 'dark'] as const
const COLOR_MODE_KEYS = {
  auto: 'sidebar.settings.colorMode.auto',
  light: 'sidebar.settings.colorMode.light',
  dark: 'sidebar.settings.colorMode.dark',
} as const

export type SimpleSettingsSection = 'models' | 'channels' | 'notifications'

/** Today's estimated spend from the usage ledger, refreshed on usage notices; null without prices. */
function useTodaySpend(enabled: boolean): number | null {
  const day = useLocalDay()
  const query = useMemo(() => {
    if (!enabled) return null
    const buckets = usageRange('today', new Date())!
    return usageQuery({ unit: buckets.unit, boundaries: [buckets.boundaries[0], buckets.boundaries[buckets.boundaries.length - 1]] })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, day])
  const { report } = useUsageReport(query)
  const cost = (report?.total as { cost?: unknown } | undefined)?.cost
  return typeof cost === 'number' && Number.isFinite(cost) ? cost : null
}

/** The default model's name for the menu, read when the menu opens. */
function useDefaultModelName(open: boolean) {
  const [name, setName] = useState<string | null>(null)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    fetch(`${API_BASE_PATH}/models`, { signal: controller.signal }).then(response => response.ok ? response.json() : null).then(data => {
      const models: Array<{ key?: string; displayName?: string; isDefault?: boolean }> = Array.isArray(data?.models) ? data.models : []
      const chosen = models.find(model => model.key === data?.defaultKey) ?? models.find(model => model.isDefault)
      setName(chosen?.displayName || chosen?.key || null)
    }).catch(() => {})
    return () => controller.abort()
  }, [open])
  return name
}

function AllowanceLine({ usage }: { usage: PlatformUsage }) {
  const { t } = useI18n()
  const share = allowanceUsedShare(usage)
  const exhausted = usage.budgetUsd > 0 && usage.spentUsd >= usage.budgetUsd
  const percent = new Intl.NumberFormat(formattingLocale(), { style: 'percent', maximumFractionDigits: 0 }).format(share)
  if (usage.budgetUsd <= 0) return null
  return (
    <span data-simple-account-allowance className="mt-1 block">
      <span className="flex items-baseline justify-between gap-2 text-[11px] text-fw-text-muted">
        <span className="truncate">{t('simple.account.allowance')}</span>
        <span className={`shrink-0 tabular-nums ${exhausted ? 'text-fw-warning' : ''}`}>{exhausted ? t('simple.allowance.usedUp') : t('simple.allowance.used', { percent })}</span>
      </span>
      <span aria-hidden="true" className="mt-1 block h-1 overflow-hidden rounded-full bg-fw-surface-sunken">
        <span className={`block h-full rounded-full ${share > 0 ? 'min-w-1' : ''} ${exhausted ? 'bg-fw-warning' : 'bg-fw-accent'}`} style={{ width: `${share * 100}%` }} />
      </span>
    </span>
  )
}

/**
 * The sidebar's foot: who and where (the signed-in account, or the instance) with this week's
 * allowance on a Cloud space or today's spend elsewhere. It opens the menu that held the header
 * menu's settings: model, chat apps, appearance, language, help, the switch to full mode and
 * Sign out. `rail` shows only the avatar.
 */
export default function SimpleAccountCard({ variant = 'panel', instanceName, onOpenSettings, onSwitchToFull }: {
  variant?: 'panel' | 'rail'
  instanceName: string
  onOpenSettings: (section: SimpleSettingsSection) => void
  onSwitchToFull: () => Promise<void>
}) {
  const { t, locale } = useI18n()
  const theme = useTheme()
  const usage = usePlatformUsageSnapshot()
  const cloud = useHostedSpace()
  const account = signedInAccount()
  const [language, setLanguage] = useLocalePreference()
  const [open, setOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [switchError, setSwitchError] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  const today = useTodaySpend(!isMember() && !usage)
  const modelName = useDefaultModelName(!isMember() && open)
  const menuId = useId()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => { if (!isMember() && usage === undefined) void refreshPlatformUsage().catch(() => undefined) }, [usage])
  // The allowance follows recorded usage.
  const allowance = !!usage
  useEffect(() => {
    if (!allowance) return
    let timer: number | null = null
    const unsubscribe = webUiRealtime.subscribeSessionList([], {
      onMessage: message => {
        if (message.type !== 'usage-changed' || timer !== null) return
        timer = window.setTimeout(() => { timer = null; void refreshPlatformUsage().catch(() => undefined) }, 2000)
      },
    })
    return () => { if (timer !== null) window.clearTimeout(timer); unsubscribe() }
  }, [allowance])
  useEffect(() => {
    if (!open) return
    setSwitchError(false)
    if (!isMember() && usage !== null) void refreshPlatformUsage().catch(() => undefined)
    const away = (event: MouseEvent) => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); triggerRef.current?.focus() } }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const name = account?.displayName || instanceName.trim() || 'Foxwarm'
  const avatar = account?.avatarUrl
    ? <img src={account.avatarUrl} alt="" width={28} height={28} referrerPolicy="no-referrer" className="h-7 w-7 shrink-0 rounded-full" />
    : account
      ? <span aria-hidden="true" className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-fw-accent text-xs font-semibold text-fw-accent-text">{account.displayName.slice(0, 1).toUpperCase()}</span>
      : <FoxwarmMark className="h-7 w-7 shrink-0" />
  const languages: Array<{ value: LocalePreference; label: string; lang?: string }> = [
    { value: 'auto', label: t('language.followBrowser') },
    { value: 'en', label: LOCALE_NAMES.en, lang: 'en' },
    { value: 'zh-CN', label: LOCALE_NAMES['zh-CN'], lang: 'zh-CN' },
  ]
  const segment = (active: boolean) => `flex-1 rounded px-2 py-1 text-xs ${active ? 'bg-fw-accent text-fw-accent-text' : 'bg-fw-neutral-surface text-fw-text hover:bg-fw-hover dark:bg-fw-surface-raised'}`
  const item = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-fw-text hover:bg-fw-hover disabled:opacity-50'
  const openSection = (section: SimpleSettingsSection) => { setOpen(false); onOpenSettings(section) }

  return (
    <div ref={rootRef} className={`relative ${variant === 'rail' ? '' : 'w-full'}`}>
      {variant === 'rail' ? (
        <button ref={triggerRef} type="button" data-simple-account-card="rail" onClick={() => setOpen(value => !value)} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? menuId : undefined}
          aria-label={t('simple.account.menu')} data-tooltip={name} className="inline-flex h-9 w-9 items-center justify-center rounded-lg hover:bg-fw-hover">{avatar}</button>
      ) : (
        <button ref={triggerRef} type="button" data-simple-account-card onClick={() => setOpen(value => !value)} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? menuId : undefined}
          aria-label={t('simple.account.menu')} className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-fw-hover ${open ? 'bg-fw-hover' : ''}`}>
          {avatar}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-fw-text-strong">{name}</span>
            {usage ? <AllowanceLine usage={usage} />
              : today !== null ? <span data-simple-account-today className="block truncate text-[11px] text-fw-text-muted">{t('simple.account.today', { cost: formatUsdCost(today) })}</span> : null}
          </span>
          <ChevronsUpDown className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
        </button>
      )}
      {open && (
        <div id={menuId} role="dialog" aria-label={t('simple.account.menu')} data-simple-menu
          className={`absolute bottom-full z-50 mb-2 max-h-[calc(100dvh-6rem)] overflow-y-auto rounded-lg border border-fw-border bg-fw-surface shadow-lg ${variant === 'rail' ? 'left-0 w-72' : 'left-0 w-[max(100%,20rem)] max-w-[calc(100vw-1rem)]'}`}>
          {account && <div data-simple-account-name className="border-b border-fw-border px-4 py-2.5 text-sm text-fw-text">
            <div className="truncate font-medium text-fw-text-strong">{account.displayName}</div>
            {account.provider && account.handle && <div className="truncate text-xs text-fw-text-muted">{t('simple.menu.accountHandle', { provider: account.provider === 'github' ? 'GitHub' : 'Google', handle: account.handle })}</div>}
          </div>}
          {usage && <SimpleAllowance usage={usage} onOpen={() => openSection('models')} />}
          {!usage && today !== null && <div data-simple-menu-today className="border-b border-fw-border px-4 py-2.5 text-xs text-fw-text-muted">{t('simple.account.todayLong', { cost: formatUsdCost(today) })}</div>}
          {!isMember() && (
            <div className="space-y-0.5 border-b border-fw-border px-3 py-2">
              <button type="button" data-simple-menu-model className={item} onClick={() => openSection('models')}>
                <Cpu className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />
                <span className="flex-1">{t('simple.menu.model')}</span>
                {modelName && <span className="max-w-[45%] truncate text-xs text-fw-text-muted">{modelName}</span>}
              </button>
              <button type="button" data-simple-menu-channels className={item} onClick={() => openSection('channels')}>
                <MessageCircle className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" /><span className="flex-1">{t('simple.menu.chatApps')}</span>
              </button>
            </div>
          )}
          <div className="border-b border-fw-border px-4 py-3">
            <div className="mb-2 text-xs font-medium text-fw-text-muted">{t('simple.menu.appearance')}</div>
            <div className="flex gap-1">
              {COLOR_MODES.map(mode => (
                <button key={mode} type="button" aria-pressed={theme.selection.colorMode === mode} onClick={() => theme.setColorMode(mode)} className={`${segment(theme.selection.colorMode === mode)} capitalize`}>{t(COLOR_MODE_KEYS[mode])}</button>
              ))}
            </div>
            <div className="mb-2 mt-3 text-xs font-medium text-fw-text-muted">{t('language.title')}</div>
            <div className="flex gap-1">
              {languages.map(option => (
                <button key={option.value} type="button" lang={option.lang} data-language-option={option.value} aria-pressed={language === option.value} onClick={() => { void setLanguage(option.value) }} className={segment(language === option.value)}>{option.label}</button>
              ))}
            </div>
          </div>
          <div className="space-y-0.5 px-3 py-2">
            {cloud && <a data-simple-menu-help href={cloudHelpUrl(locale)} target="_blank" rel="noopener noreferrer" className={item} onClick={() => setOpen(false)}>
              <CircleHelp className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />{t('simple.menu.help')}
            </a>}
            <button type="button" data-simple-menu-full className={item} disabled={switching} onClick={async () => {
              setSwitching(true)
              setSwitchError(false)
              try { await onSwitchToFull() } catch { setSwitchError(true) } finally { setSwitching(false) }
            }}>
              <LayoutPanelLeft className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />{t('simple.menu.switchToFull')}
            </button>
            {switchError && <div role="alert" className="px-2 text-xs text-fw-danger">{t('simple.menu.switchFailed')}</div>}
            <button type="button" data-simple-menu-notifications className={item} onClick={() => {
              if (isMember()) { setOpen(false); openPersonalNotifications() }
              else openSection('notifications')
            }}>
              <Bell size={16} aria-hidden="true" />{t('management.section.notifications')}
            </button>
            <button type="button" data-download-browser-log className={item} onClick={() => { void downloadBrowserLog(); setOpen(false) }}>
              <Download className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />{t('sidebar.settings.downloadBrowserLog')}
            </button>
            {canSignOut(cloud) && <button type="button" data-account-sign-out className={item} disabled={signingOut} onClick={async () => {
              setSigningOut(true)
              setSignOutFailed(false)
              if (!await signOutAccount()) { setSignOutFailed(true); setSigningOut(false) }
            }}>
              <LogOut className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />{t('simple.menu.signOut')}
            </button>}
            {signOutFailed && <div role="alert" className="px-2 text-xs text-fw-danger">{t('simple.menu.signOutFailed')}</div>}
          </div>
        </div>
      )}
    </div>
  )
}
