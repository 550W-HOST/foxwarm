import { createContext, useContext, useLayoutEffect } from 'react'
import type { SessionNotice } from '../../../shared/src/sessionNotice'
import { isMember } from '../memberAccess'
import { ManageUsageLink } from './ChatGptConnect'
import { CHATGPT_USAGE_URL } from '../chatGptAccount'
import RuntimeFox from './RuntimeFox'
import { useI18n } from '../i18n/react'

/** Opens Setup → Models from a notice, at the refused key of `modelKey` if given. Absent where the host cannot open Setup. */
export const OpenModelSettingsContext = createContext<((modelKey?: string) => void) | null>(null)

/**
 * The Session's current request failure. Its card carries Retry and tells the host it is on
 * screen (`onShown` returns the cleanup), so the live status row doesn't repeat the failure.
 */
export interface FailureRetry {
  noticeId: string
  onRetry?: () => void
  disabled: boolean
  onShown: (noticeId: string) => () => void
}
export const FailureRetryContext = createContext<FailureRetry | null>(null)

const tones = {
  error: { border: 'border-l-fw-danger', ink: 'text-fw-danger' },
  warning: { border: 'border-l-fw-warning', ink: 'text-fw-warning' },
  info: { border: 'border-l-fw-accent', ink: 'text-fw-accent' },
}

function NoticeDetails({ details, reveal, className = '' }: { details?: string; reveal: boolean; className?: string }) {
  const { t } = useI18n()
  if (!details) return null
  return <details open={reveal || undefined} data-event-details className={`text-xs text-fw-text-muted ${className}`}>
    <summary data-search-exclude className="w-fit cursor-pointer rounded py-0.5 hover:text-fw-text-strong focus-visible:underline">{t('timeline.notice.details')}</summary>
    <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-fw-canvas/60 p-3 font-mono text-xs leading-5 text-fw-text">{details}</pre>
  </details>
}

/** Operational history, visually separate from both assistant prose and tool threads. */
export default function SystemEventCard({ notice, reveal = false, searchSurface = 'system', searchPartIndex }: { notice: SessionNotice; reveal?: boolean; searchSurface?: 'system' | 'model'; searchPartIndex?: number }) {
  const { t, rich } = useI18n()
  const tone = tones[notice.severity]
  const openModelSettings = useContext(OpenModelSettingsContext)
  const failure = useContext(FailureRetryContext)
  const current = failure?.noticeId === notice.id ? failure : null
  const onShown = current?.onShown
  useLayoutEffect(() => onShown?.(notice.id), [onShown, notice.id])
  const showSettings = notice.action === 'open-model-settings' && !!openModelSettings
  const showUsage = notice.action === 'manage-chatgpt-usage' && !isMember()
  const summary = showUsage ? rich('timeline.notice.cause.chatgptUsageLimit', {
    link: <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer" className="text-fw-accent underline">{t('timeline.notice.checkChatgptUsage')}</a>,
  }) : notice.summary
  // An attempt that failed and was retried reads like the runtime status row: nothing to do here.
  if (notice.source === 'model-request' && notice.severity === 'warning') return <section aria-label={notice.title} data-system-event data-event-source={notice.source} data-event-severity={notice.severity} className="my-2 flex w-full min-w-0 items-start gap-2.5 text-fw-ui leading-7">
    <span className={`flex h-7 shrink-0 items-center ${tone.ink}`}><RuntimeFox kind="retry" animated={false} /></span>
    <div data-search-surface={searchSurface} data-search-part-index={searchPartIndex} className="min-w-0 flex-1">
      <h3 className="flex flex-wrap gap-x-3 font-normal"><span className={tone.ink}>{notice.title}</span><span className="min-w-0 break-words text-fw-text-muted">{notice.summary}</span></h3>
      <NoticeDetails details={notice.details} reveal={reveal} />
    </div>
  </section>
  const buttonClass = 'rounded-lg border border-fw-border px-3 py-1.5 text-sm font-medium text-fw-text-strong hover:bg-fw-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring disabled:cursor-not-allowed disabled:opacity-60'
  return <section aria-label={notice.title} data-system-event data-event-source={notice.source} data-event-severity={notice.severity} className={`my-2 flex w-full max-w-[52rem] gap-3 rounded-md border border-fw-border-muted border-l-2 ${tone.border} bg-fw-surface-sunken/40 p-3 text-fw-text`}>
    <span className={`shrink-0 pt-0.5 ${tone.ink}`}><RuntimeFox kind={notice.severity === 'error' ? 'error' : notice.source === 'compaction' ? 'compact' : 'unknown'} size={20} animated={false} /></span>
    <div data-search-surface={searchSurface} data-search-part-index={searchPartIndex} className="min-w-0 flex-1">
      <h3 className="whitespace-pre-wrap break-words text-sm font-normal leading-6 text-fw-text-muted">
        {notice.source === 'model-request' && notice.action === 'manage-chatgpt-usage' ? summary
          : rich('timeline.notice.heading', { title: <span className="font-semibold text-fw-text-strong">{notice.title}</span>, summary })}
      </h3>
      {(showSettings || showUsage || current?.onRetry) && <div className="mt-2 flex flex-wrap gap-2">
        {showUsage && <ManageUsageLink className="fw-button fw-button-primary" />}
        {showSettings && <button type="button" data-event-action="open-model-settings" onClick={() => openModelSettings!(notice.modelKey)} className={buttonClass}>{t('timeline.notice.openModelSettings')}</button>}
        {current?.onRetry && <button type="button" data-event-action="retry" disabled={current.disabled} onClick={current.onRetry} className={buttonClass}>{t('common.retry')}</button>}
      </div>}
      <NoticeDetails details={notice.details} reveal={reveal} className="mt-2" />
    </div>
  </section>
}
