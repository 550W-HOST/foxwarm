import type { HTMLAttributes } from 'react'
import { useI18n } from '../i18n/react'

/**
 * A wait's stated reason shown in place of the generic wait text. Assistive technology reads the
 * wait kind before the reason; the visible reason alone is hidden from it. Model text: rendered as
 * plain text only.
 */
export default function WaitReasonText({ kind, reason, ...props }: { kind: string; reason: string } & HTMLAttributes<HTMLSpanElement>) {
  const { t } = useI18n()
  return <>
    <span className="sr-only">{t('runtimeStatus.wait.withReason', { kind, reason })}</span>
    <span aria-hidden="true" {...props}>{reason}</span>
  </>
}
