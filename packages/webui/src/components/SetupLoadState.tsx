import { useI18n } from '../i18n/react'
import { FoxPaneLoader } from './FoxLoaders'

/**
 * Stands in for a Setup panel whose content comes from a load that hasn't succeeded yet, so no
 * placeholder or default content is ever shown as if it were the saved configuration.
 */
export default function SetupLoadState({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  const { t } = useI18n()
  if (error) {
    return (
      <div data-setup-load-error className="flex flex-col items-start gap-3 rounded-xl border border-fw-danger-border bg-fw-danger-surface p-4 text-sm text-fw-danger dark:border-fw-danger-border/60 dark:bg-fw-danger-surface-strong/30">
        <p role="alert" className="break-words">{error}</p>
        <button type="button" data-setup-load-retry onClick={onRetry} className="rounded-lg border border-fw-border bg-fw-surface px-3 py-1.5 text-sm font-medium text-fw-text-strong hover:bg-fw-hover">
          {t('common.retry')}
        </button>
      </div>
    )
  }
  return (
    <div data-setup-loading className="flex min-h-48 flex-1 items-center justify-center text-sm text-fw-text-muted">
      <FoxPaneLoader label={t('common.loading')} />
    </div>
  )
}
