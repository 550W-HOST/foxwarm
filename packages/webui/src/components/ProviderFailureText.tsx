import { useI18n } from '../i18n/react'

/** A failure in the interface language, with the original text one click away. */
export default function ProviderFailureText({ message, detail }: { message: string; detail?: string }) {
  const { t } = useI18n()
  return (
    <div className="min-w-0 break-words">
      <div>{message}</div>
      {detail && (
        <details data-failure-details>
          <summary className="w-fit cursor-pointer rounded-fw-sm py-0.5 underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-fw-focus-ring [@media(pointer:coarse)]:py-2">
            {t('timeline.notice.details')}
          </summary>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words pb-1 font-mono text-fw-small text-fw-text">{detail}</pre>
        </details>
      )}
    </div>
  )
}
