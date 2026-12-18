import { useEffect, useId, useRef, useState } from 'react'
import { Check, CircleHelp, LayoutPanelLeft, LoaderCircle, LogOut, Menu, SlidersHorizontal } from 'lucide-react'
import { useTheme } from '../theme/useTheme'
import { LOCALE_NAMES, type LocalePreference } from '../i18n'
import { useI18n, useLocalePreference } from '../i18n/react'
import { formatRelativeTime } from '../i18n/format'
import { fetchTopics, type TopicSummary } from '../simpleTopic'
import type { TopicMark } from '../topicActivity'
import { canSignOut, signedInAccount, signOutAccount } from '../accountLogin'
import { cloudHelpUrl, useHostedSpace } from '../cloudSpace'
import { refreshPlatformUsage, usePlatformUsageSnapshot } from '../platformUsage'
import SimpleAllowance from './SimpleAllowance'

const COLOR_MODES = ['auto', 'light', 'dark'] as const
const COLOR_MODE_KEYS = {
  auto: 'sidebar.settings.colorMode.auto',
  light: 'sidebar.settings.colorMode.light',
  dark: 'sidebar.settings.colorMode.dark',
} as const

const MARKS = {
  running: { key: 'simple.menu.mark.running', tone: 'text-fw-text-muted' },
  waiting: { key: 'simple.menu.mark.waiting', tone: 'text-fw-warning' },
  new: { key: 'simple.menu.mark.new', tone: 'text-fw-accent' },
} as const

/** A topic row's state, in place of its time: working, waiting for an answer, or a new reply. */
function TopicMarkLabel({ mark }: { mark: TopicMark }) {
  const { t } = useI18n()
  const { key, tone } = MARKS[mark]
  return (
    <span data-simple-topic-mark={mark} className={`inline-flex shrink-0 items-center gap-1 text-xs ${tone}`}>
      {mark === 'running'
        ? <LoaderCircle className="h-3 w-3 motion-safe:animate-spin" aria-hidden="true" />
        : <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />}
      {t(key)}
    </span>
  )
}

/**
 * Simple mode's header menu: earlier topics (newest first), this week's free allowance on a
 * Cloud space with platform models, appearance and language, model settings, help on a Cloud
 * space, the switch to full mode, and the signed-in account with Sign out. Nothing here names
 * Sessions, Agents, Nodes or Tasks.
 */
export default function SimpleMenu({ currentTopicId, onOpenTopic, onOpenModels, onSwitchToFull, topicMarks = {}, attention = 0 }: {
  currentTopicId: string | null
  /** Other topics that are working, wait for the user, or have a reply the user hasn't seen. */
  topicMarks?: Readonly<Record<string, TopicMark>>
  /** How many topics wait for the user or have something new; the trigger shows a dot. */
  attention?: number
  onOpenTopic: (sessionId: string) => void
  onOpenModels: () => void
  onSwitchToFull: () => Promise<void>
}) {
  const { t, locale } = useI18n()
  const theme = useTheme()
  const usage = usePlatformUsageSnapshot()
  const cloud = useHostedSpace()
  const account = signedInAccount()
  const [language, setLanguage] = useLocalePreference()
  const [open, setOpen] = useState(false)
  // The list answers for the topic that was open when it was read: the server keeps that one even
  // when it is empty, so a list read for another topic isn't shown (it would offer an empty topic
  // the user has since left).
  const [topicList, setTopicList] = useState<{ current: string | null; rows: TopicSummary[] } | null>(null)
  const topics = topicList?.current === currentTopicId ? topicList.rows : null
  const [topicsFailed, setTopicsFailed] = useState(false)
  const [switchError, setSwitchError] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [signOutFailed, setSignOutFailed] = useState(false)
  const menuId = useId()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return
    setSwitchError(false)
    const controller = new AbortController()
    setTopicsFailed(false)
    const current = currentTopicId
    fetchTopics(20, controller.signal, { empty: 'hide', current }).then(rows => setTopicList({ current, rows })).catch(() => { if (!controller.signal.aborted) setTopicsFailed(true) })
    // The allowance shows what this read finds; without platform models (404) it stays hidden.
    if (usage !== null) void refreshPlatformUsage().catch(() => undefined)
    const handlePointer = (event: MouseEvent) => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false) }
    const handleKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); triggerRef.current?.focus() } }
    document.addEventListener('mousedown', handlePointer)
    document.addEventListener('keydown', handleKey)
    return () => {
      controller.abort()
      document.removeEventListener('mousedown', handlePointer)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  const languages: Array<{ value: LocalePreference; label: string; lang?: string }> = [
    { value: 'auto', label: t('language.followBrowser') },
    { value: 'en', label: LOCALE_NAMES.en, lang: 'en' },
    { value: 'zh-CN', label: LOCALE_NAMES['zh-CN'], lang: 'zh-CN' },
  ]
  const segment = (active: boolean) => `flex-1 rounded px-2 py-1 text-xs ${active ? 'bg-fw-accent text-fw-accent-text' : 'bg-fw-neutral-surface text-fw-text hover:bg-fw-hover dark:bg-fw-surface-raised'}`
  const item = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-fw-text hover:bg-fw-hover disabled:opacity-50'

  return (
    <div ref={rootRef} className="relative">
      <button ref={triggerRef} type="button" data-simple-menu-trigger onClick={() => setOpen(value => !value)}
        aria-label={attention > 0 ? t('simple.header.menuAttention', { count: attention }) : t('simple.header.menu')} title={t('simple.header.menu')} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? menuId : undefined}
        className={`relative inline-flex h-9 w-9 items-center justify-center rounded-full text-fw-text-strong hover:bg-fw-hover ${open ? 'bg-fw-hover' : ''}`}>
        <Menu className="h-5 w-5" aria-hidden="true" />
        {attention > 0 && <span data-simple-menu-attention aria-hidden="true" className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-fw-accent ring-2 ring-fw-canvas" />}
      </button>
      {open && (
        <div id={menuId} role="dialog" aria-label={t('simple.header.menu')} data-simple-menu
          className="absolute right-0 top-full z-50 mt-2 max-h-[calc(100dvh-5rem)] w-80 max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-lg border border-fw-border bg-fw-surface shadow-lg">
          <div className="border-b border-fw-border px-3 py-3">
            <div className="mb-1.5 px-1 text-xs font-medium text-fw-text-muted">{t('simple.menu.topics')}</div>
            {topicsFailed ? <div className="px-1 text-sm text-fw-danger">{t('simple.menu.topicsFailed')}</div>
              : topics === null ? <div className="px-1 text-sm text-fw-text-muted">{t('common.loading')}</div>
                : topics.length === 0 ? <div className="px-1 text-sm text-fw-text-muted">{t('simple.menu.noTopics')}</div>
                  : (
                    <ul data-simple-topics className="flex flex-col gap-0.5">
                      {topics.map(topic => (
                        <li key={topic.id}>
                          <button type="button" data-simple-topic={topic.id} aria-current={topic.id === currentTopicId ? 'true' : undefined}
                            onClick={() => { setOpen(false); onOpenTopic(topic.id) }} className={`${item} ${topic.id === currentTopicId ? 'bg-fw-selected' : ''}`}>
                            <span className={`min-w-0 flex-1 truncate ${topicMarks[topic.id] === 'new' ? 'font-semibold text-fw-text-strong' : ''}`}>{topic.displayName?.trim() || t('simple.header.untitled')}</span>
                            {topic.id === currentTopicId
                              ? <span className="inline-flex shrink-0 items-center gap-1 text-xs text-fw-accent"><Check className="h-3.5 w-3.5" aria-hidden="true" />{t('simple.menu.current')}</span>
                              : topicMarks[topic.id] ? <TopicMarkLabel mark={topicMarks[topic.id]} />
                              : topic.lastMessageTime ? <span className="shrink-0 text-xs text-fw-text-muted">{formatRelativeTime(topic.lastMessageTime)}</span> : null}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
          </div>
          {usage && <SimpleAllowance usage={usage} onOpen={() => { setOpen(false); onOpenModels() }} />}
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
            <button type="button" data-simple-menu-models className={item} onClick={() => { setOpen(false); onOpenModels() }}>
              <SlidersHorizontal className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />{t('simple.menu.models')}
            </button>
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
            {canSignOut(cloud) && <div data-simple-account className="mt-1 space-y-0.5 border-t border-fw-border pt-2">
              {account && <div data-simple-account-name className="flex min-w-0 items-center gap-2 px-2 py-1.5 text-sm text-fw-text">
                {account.avatarUrl
                  ? <img src={account.avatarUrl} alt="" width={20} height={20} referrerPolicy="no-referrer" className="h-5 w-5 shrink-0 rounded-full" />
                  : <span aria-hidden="true" className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-fw-accent text-[10px] font-semibold text-fw-accent-text">{account.displayName.slice(0, 1).toUpperCase()}</span>}
                <span className="min-w-0 flex-1 truncate">{account.displayName}
                  {account.provider && account.handle && <span className="text-xs text-fw-text-muted"> · {t('simple.menu.accountHandle', { provider: account.provider === 'github' ? 'GitHub' : 'Google', handle: account.handle })}</span>}
                </span>
              </div>}
              <button type="button" data-account-sign-out className={item} disabled={signingOut} onClick={async () => {
                setSigningOut(true)
                setSignOutFailed(false)
                if (!await signOutAccount()) { setSignOutFailed(true); setSigningOut(false) }
              }}>
                <LogOut className="h-4 w-4 shrink-0 text-fw-text-muted" aria-hidden="true" />{t('simple.menu.signOut')}
              </button>
              {signOutFailed && <div role="alert" className="px-2 text-xs text-fw-danger">{t('simple.menu.signOutFailed')}</div>}
            </div>}
          </div>
        </div>
      )}
    </div>
  )
}
