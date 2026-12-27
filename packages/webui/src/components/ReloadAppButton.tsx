import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { tooltip } from '../tooltip'

async function hardReloadApp() {
  if ('serviceWorker' in navigator) {
    const registrations = await navigator.serviceWorker.getRegistrations()
    await Promise.all(registrations.map((registration) => registration.unregister().catch(() => false)))
  }

  if ('caches' in window) {
    const cacheNames = await caches.keys()
    await Promise.all(cacheNames.map((cacheName) => caches.delete(cacheName).catch(() => false)))
  }

  window.location.reload()
}

export default function ReloadAppButton({ className, children }: { className?: string; children?: React.ReactNode }) {
  const [reloading, setReloading] = useState(false)
  const { t } = useI18n()

  return (
    <button
      type="button"
      onClick={() => {
        if (reloading) return
        setReloading(true)
        void hardReloadApp()
      }}
      className={className || 'inline-flex h-9 w-9 items-center justify-center rounded-lg border border-fw-border text-fw-text transition hover:bg-fw-hover hover:text-fw-text-strong disabled:cursor-wait disabled:opacity-70 dark:border-fw-border dark:text-fw-text dark:hover:bg-fw-hover dark:hover:text-fw-text-inverse'}
      {...tooltip({ name: t('sidebar.settings.reloadTitle'), describe: true })}
      aria-label={t('sidebar.settings.reloadLabel')}
      disabled={reloading}
    >
      {children || <RefreshCw className={`h-4 w-4 ${reloading ? 'animate-spin' : ''}`} />}
    </button>
  )
}
