import { KeyRound } from 'lucide-react'
import { useI18n } from '../i18n/react'

/** A draft has a new address and still the old key: nothing is sent there until the user decides. */
export default function MovedKeyNotice({ onKeep, className = '' }: { onKeep: () => void; className?: string }) {
  const { t } = useI18n()
  return (
    <div role="status" data-key-moved className={`flex flex-wrap items-center gap-2 rounded-fw-md border border-fw-warning-border bg-fw-warning-surface px-3 py-2 text-fw-small text-fw-warning ${className}`}>
      <KeyRound className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1 basis-48">{t('setup.models.key.movedNotice')}</span>
      <button type="button" data-key-moved-keep onClick={onKeep} className="fw-button fw-button-compact">{t('setup.models.key.moveKeep')}</button>
    </div>
  )
}
