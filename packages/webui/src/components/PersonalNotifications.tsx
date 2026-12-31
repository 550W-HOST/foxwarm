import { lazy, Suspense, useEffect, useState } from 'react'
import { useI18n } from '../i18n/react'
import FormDialog from './FormDialog'

const NotificationSettings = lazy(() => import('./NotificationSettings'))
const openEvent = 'foxwarm-open-notifications'
export const openPersonalNotifications = () => window.dispatchEvent(new Event(openEvent))

/** Personal settings are also available outside Management, including to members. */
export function PersonalNotifications() {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const show = () => setOpen(true)
    window.addEventListener(openEvent, show)
    return () => window.removeEventListener(openEvent, show)
  }, [])
  if (!open) return null
  const close = () => setOpen(false)
  return <FormDialog title={t('management.section.notifications')} hideCancel submitLabel={t('common.close')} onClose={close} onSubmit={close}>
    <Suspense fallback={null}><NotificationSettings /></Suspense>
  </FormDialog>
}
