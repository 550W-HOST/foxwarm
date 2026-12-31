import { useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { copyTextToClipboard } from '../clipboard'
import { useI18n } from '../i18n/react'

/** One line to copy, such as a command or an address. It wraps instead of scrolling sideways. */
export default function CopyLine({ value, label, copyLabel, ...rest }: {
  value: string
  /** Names the line for screen readers. */
  label: string
  /** The copy button's accessible name and tooltip. */
  copyLabel: string
} & { [data: `data-${string}`]: string | boolean | undefined }) {
  const { t } = useI18n()
  const [state, setState] = useState<'copied' | 'failed' | null>(null)
  useEffect(() => { setState(null) }, [value])
  const copy = async () => {
    try { await copyTextToClipboard(value); setState('copied') } catch { setState('failed') }
  }
  return <div {...rest}>
    <div className="flex items-center gap-2 rounded-fw-md border border-fw-border bg-fw-canvas py-1 pl-3 pr-1">
      <code aria-label={label} className="min-w-0 flex-1 select-all font-mono [overflow-wrap:anywhere] text-fw-control text-fw-text-strong">{value}</code>
      <button type="button" aria-label={copyLabel} data-copy-line onClick={() => void copy()} className="fw-button fw-button-compact fw-button-ghost shrink-0">
        {state === 'copied' ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}{state === 'copied' ? t('nodeSetup.copied') : t('nodeSetup.copy')}
      </button>
    </div>
    {state === 'failed' ? <p role="alert" className="mt-1 text-fw-small text-fw-danger">{t('nodeSetup.copyFailed')}</p> : null}
  </div>
}
