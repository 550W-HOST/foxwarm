import { useEffect, useState } from 'react'
import { requestSessionIdleNotificationPermission, useQuestionNotificationMode, type QuestionNotificationMode } from '../sessionIdleNotifications'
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

/** Browser-local notification preferences shown in Setup. */
export default function NotificationSettings() {
  const { t, rich } = useI18n()
  const [permission, setPermission] = useState<PermissionState>(readPermission)
  const [requesting, setRequesting] = useState(false)
  const [questionMode, setQuestionMode] = useQuestionNotificationMode()
  const questionStatus = useSavedStatus()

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
      <section data-notification-permission={permission}>
        <h2 className="text-fw-ui font-semibold text-fw-text-strong">{t('notifications.permission.title')}</h2>
        <p className="mt-1 text-sm text-fw-text">{t('notifications.permission.lead')}</p>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <span className="text-sm text-fw-text">{rich('notifications.permission.status', { state: <span key="state" className={`font-medium ${permission === 'granted' ? 'text-fw-success' : permission === 'denied' ? 'text-fw-danger' : 'text-fw-text-strong'}`}>{t(PERMISSION_LABEL[permission])}</span> })}</span>
          {permission === 'default' && (
            <button type="button" disabled={requesting} onClick={() => void requestPermission()} className="fw-button fw-button-primary">
              {t('notifications.permission.allow')}
            </button>
          )}
        </div>
        {permission === 'denied' && <p className="mt-2 text-sm text-fw-text-muted">{t('notifications.permission.blocked')}</p>}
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
    </div>
  )
}
