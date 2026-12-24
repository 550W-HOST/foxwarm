import { type HTMLAttributes, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useI18n } from '../i18n/react'

export const noticeActionClass = 'shrink-0 rounded-full px-2.5 py-0.5 text-sm font-medium text-fw-accent hover:bg-fw-hover disabled:opacity-50 [@media(pointer:coarse)]:min-h-11'

/** A short non-blocking notice over the page: its text and actions, and a close button. */
export default function NoticeToast({ onClose, children, ...attributes }: { onClose: () => void; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const { t } = useI18n()
  return (
    <div role="status" {...attributes}
      className="fixed inset-x-0 top-14 z-[60] mx-auto flex w-fit max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-fw-border bg-fw-surface py-1.5 pl-4 pr-1.5 text-sm text-fw-text shadow-lg">
      {children}
      <button type="button" data-notice-close onClick={onClose} aria-label={t('common.close')} className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-fw-text-muted hover:bg-fw-hover [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}
