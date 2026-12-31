import { useEffect, useState, useSyncExternalStore } from 'react'
import { pushChoices, requestSessionIdleNotificationPermission, useQuestionNotificationMode, type QuestionNotificationMode } from '../sessionIdleNotifications'
import { enablePush, pushObstacle, pushRequest, pushSnapshot, refreshPush, removePush, subscribePush, testPush, type Platform } from '../pushDevice'
import { formatRelativeTime } from '../i18n'
import Switch from './Switch'
import { useConfirm } from './ConfirmDialog'
import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n'
import { SavedStatus, useSavedStatus } from './SaveBar'

type PermissionState = NotificationPermission | 'unsupported'

const readPermission = (): PermissionState => typeof Notification === 'undefined' ? 'unsupported' : Notification.permission

const QUESTION_CHOICES: Array<{ value: QuestionNotificationMode; label: PlainMessageKey; description: PlainMessageKey }> = [
  { value: 'all', label: 'notifications.questions.all', description: 'notifications.questions.allHint' },
  { value: 'watched', label: 'notifications.questions.watched', description: 'notifications.questions.watchedHint' },
  { value: 'off', label: 'notifications.questions.off', description: 'notifications.questions.offHint' },
]

const PERMISSION_LABEL: Record<PermissionState, PlainMessageKey> = {
  granted: 'notifications.permission.granted',
  denied: 'notifications.permission.denied',
  default: 'notifications.permission.default',
  unsupported: 'notifications.permission.unsupported',
}

const platformName: Record<Platform, PlainMessageKey> = {
  iphone: 'notifications.push.iphone', ipad: 'notifications.push.ipad', android: 'notifications.push.android', desktop: 'notifications.push.desktop',
}

function pushFailure(code: string): PlainMessageKey {
  switch (code) {
    case 'expired': return 'notifications.push.expired'
    case 'rateLimited': return 'notifications.push.rateLimited'
    case 'rejected': return 'notifications.push.rejected'
    case 'unreachable': return 'notifications.push.unreachable'
    case 'deviceLimit': return 'notifications.push.deviceLimit'
    case 'deviceInUse': return 'notifications.push.deviceInUse'
    default: return 'notifications.push.failed'
  }
}

export default function NotificationSettings() {
  const { t, rich } = useI18n()
  const [permission, setPermission] = useState<PermissionState>(readPermission)
  const [requesting, setRequesting] = useState(false)
  const [questionMode, setQuestionMode] = useQuestionNotificationMode()
  const questionStatus = useSavedStatus()
  const push = useSyncExternalStore(subscribePush, pushSnapshot)
  const { confirm, dialog } = useConfirm()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<PlainMessageKey | null>(null)
  const obstacle = pushObstacle()
  const current = push.current
  const run = async (action: () => Promise<void>, success?: PlainMessageKey) => {
    setBusy(true)
    setMessage(null)
    try { await action(); setMessage(success ?? null) }
    catch (error) { setMessage(pushFailure(error instanceof Error ? error.message : '')) }
    finally { setPermission(readPermission()); setBusy(false) }
  }
  useEffect(() => { void refreshPush(pushChoices()).catch(() => {}) }, [])

  useEffect(() => {
    // The user can change the permission in browser settings while the page stays open.
    const refresh = () => setPermission(readPermission())
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    // Desktop finishes checking the OS setting asynchronously after focus returns.
    window.addEventListener('foxwarm-notification-permission', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('foxwarm-notification-permission', refresh)
    }
  }, [])

  const requestPermission = async () => {
    setRequesting(true)
    try { await requestSessionIdleNotificationPermission() }
    finally { setRequesting(false); setPermission(readPermission()) }
  }

  return (
    <div className="flex flex-col gap-6">
      <section data-push-settings={current ? 'on' : 'off'}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('notifications.push.title')}</h2>
          {push.unreadable ? <button type="button" className="fw-button foxwarm-touch-target" disabled={busy} onClick={async () => {
            if (await confirm({ title: t('notifications.push.resetTitle'), body: t('notifications.push.resetHint'), confirmLabel: t('notifications.push.reset') })) {
              void run(async () => { await pushRequest('reset', {}); await refreshPush(pushChoices()) })
            }
          }}>{t('notifications.push.resetAction')}</button> : current ? <Switch checked disabled={busy} aria-label={t('notifications.push.title')} onChange={() => void run(() => removePush(push.id!))} />
            : !obstacle && <button type="button" className="fw-button fw-button-primary foxwarm-touch-target" disabled={busy} onClick={() => void run(() => enablePush(pushChoices()))}>{t('notifications.push.enable')}</button>}
        </div>
        <p className="mt-1 text-sm text-fw-text-muted">{t(push.unreadable ? 'notifications.push.unreadable' : obstacle ?? 'notifications.push.lead')}</p>
        {current && <>
          <div className="mt-3 divide-y divide-fw-border-muted">
            <label className="flex min-h-11 items-center justify-between gap-3 py-2 text-sm">
              {t('notifications.push.completion')}
              <Switch checked={current.completion} disabled={busy} onChange={completion => void run(() => refreshPush(pushChoices(), { completion }))} />
            </label>
            <label className="flex min-h-11 items-center justify-between gap-3 py-2 text-sm">
              <span>{t('notifications.push.preview')}<span className="block text-xs text-fw-text-muted">{t('notifications.push.previewHint')}</span></span>
              <Switch checked={current.preview} disabled={busy} onChange={preview => void run(() => refreshPush(pushChoices(), { preview }))} />
            </label>
          </div>
          <button type="button" className="fw-button foxwarm-touch-target mt-2" disabled={busy} onClick={() => void run(() => testPush(pushChoices()), 'notifications.push.sent')}>{t('notifications.push.test')}</button>
        </>}
        {(message || push.failed && !push.unreadable) && <div role="status" className="mt-2 flex flex-wrap items-center gap-2 text-sm">
          <span className={message === 'notifications.push.sent' ? 'text-fw-success' : 'text-fw-danger'}>{t(message ?? 'notifications.push.syncFailed')}</span>
          {push.failed && <button type="button" className="fw-button foxwarm-touch-target" disabled={busy} onClick={() => void run(() => refreshPush(pushChoices()))}>{t('common.retry')}</button>}
        </div>}
      </section>
      <section data-notification-permission={permission}>
        <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('notifications.permission.title')}</h2>
        <p className="mt-1 text-sm text-fw-text">{t('notifications.permission.lead')}</p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <span className="text-sm text-fw-text">{rich('notifications.permission.status', { state: <span key="state" className={`font-medium ${permission === 'granted' ? 'text-fw-success' : permission === 'denied' ? 'text-fw-danger' : 'text-fw-text-strong'}`}>{t(PERMISSION_LABEL[permission])}</span> })}</span>
          {permission === 'default' && window.isSecureContext && (
            <button type="button" disabled={requesting} onClick={() => void requestPermission()} className="fw-button foxwarm-touch-target">
              {t('notifications.permission.allow')}
            </button>
          )}
        </div>
        {permission === 'denied' && (push.unreadable || obstacle !== 'notifications.permission.blocked') && <p className="mt-2 text-sm text-fw-text-muted">{t('notifications.permission.blocked')}</p>}
        {permission === 'unsupported' && <p className="mt-2 text-sm text-fw-text-muted">{t('notifications.permission.noSupport')}</p>}
      </section>

      <section className="border-t border-fw-border pt-5 dark:border-fw-border-muted">
        <div className="flex flex-wrap items-center gap-x-3">
          <h2 id="question-notifications-heading" className="text-fw-ui font-semibold text-fw-text-strong">{t('notifications.questions.title')}</h2>
          <SavedStatus show={questionStatus.saved} />
        </div>
        <p className="mt-1 text-sm text-fw-text">{t('notifications.questions.lead')}</p>
        <div role="radiogroup" aria-labelledby="question-notifications-heading" className="mt-3 flex flex-col gap-2">
          {QUESTION_CHOICES.map(choice => (
            <label key={choice.value} data-question-notification-choice={choice.value} className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 ${questionMode === choice.value ? 'border-fw-accent-border bg-fw-accent-surface dark:bg-fw-accent-surface-strong/30' : 'border-fw-border hover:bg-fw-hover'}`}>
              <input type="radio" name="question-notifications" value={choice.value} checked={questionMode === choice.value} onChange={() => { setQuestionMode(choice.value); questionStatus.markSaved() }} className="mt-0.5" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-fw-text-strong">{t(choice.label)}</span>
                <span className="block text-xs text-fw-text-muted">{t(choice.description)}</span>
              </span>
            </label>
          ))}
        </div>
      </section>

      <section className="border-t border-fw-border pt-5 dark:border-fw-border-muted">
        <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('notifications.idle.title')}</h2>
        <p className="mt-1 text-sm text-fw-text">{t('notifications.idle.lead')}</p>
      </section>
      {push.devices.length > 0 && <section className="border-t border-fw-border pt-5 dark:border-fw-border-muted">
        <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('notifications.push.devices')}</h2>
        <ul className="mt-2 divide-y divide-fw-border-muted">
          {push.devices.map(device => <li key={device.id} className="flex items-center justify-between gap-3 py-2 text-sm">
            <span>{t(platformName[device.platform])}{device.id === push.id && <span className="ml-2 text-fw-text-muted">{t('notifications.push.here')}</span>}
              <span className="block text-xs text-fw-text-muted">{formatRelativeTime(device.updated)}</span>
              {device.error && <span className="block text-xs text-fw-danger">{t(pushFailure(device.error))}</span>}
            </span>
            <button type="button" disabled={busy} className="fw-button foxwarm-touch-target" onClick={async () => {
              if (device.id !== push.id && !await confirm({ title: t('notifications.push.removeTitle'), body: t(platformName[device.platform]), confirmLabel: t('notifications.push.remove') })) return
              void run(() => removePush(device.id))
            }}>{t(device.id === push.id ? 'notifications.push.disable' : 'notifications.push.removeAction')}</button>
          </li>)}
        </ul>
      </section>}
      {dialog}
    </div>
  )
}
