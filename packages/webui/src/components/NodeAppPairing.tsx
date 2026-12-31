import { useEffect, useMemo, useState } from 'react'
import { Check, Copy, ExternalLink } from 'lucide-react'
import { nodeAppPairingLink, type NodePairing } from '../nodeAppPairing'
import { copyTextToClipboard } from '../clipboard'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'

/**
 * The Foxwarm Node desktop app's pairing link and code for a mounted credential: the Open anchor
 * that hands it to the app on this computer and the code to paste into the app on another one.
 * `elsewhere`: the app is on another computer, so only the code is offered.
 */
export default function NodeAppPairing({ pairing, elsewhere = false }: { pairing: NodePairing; elsewhere?: boolean }) {
  useI18n()
  const link = useMemo(() => nodeAppPairingLink(pairing), [pairing])
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { setCopied(false); setError('') }, [link])
  const copy = () => {
    setError('')
    void copyTextToClipboard(link).then(() => setCopied(true)).catch(() => { setCopied(false); setError(t('nodeSetup.app.copyFailed')) })
  }
  return <div className="space-y-3" data-node-app-pairing>
    <div className="flex flex-wrap items-center gap-2">
      {elsewhere ? null : <a href={link} data-node-app-open className="fw-button fw-button-primary"><ExternalLink className="h-4 w-4" />{t('nodeSetup.app.open')}</a>}
      <button type="button" data-node-app-copy onClick={copy} className={`fw-button ${elsewhere ? 'fw-button-primary' : ''}`}>{copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}{copied ? t('nodeSetup.copied') : t('nodeSetup.app.copyCode')}</button>
    </div>
    <label className="block text-xs font-medium">{t('nodeSetup.app.code')}<input aria-label={t('nodeSetup.app.codeField')} readOnly value={link} onFocus={event => event.currentTarget.select()} className="mt-1 w-full rounded-lg border border-fw-border bg-fw-canvas px-3 py-2 font-mono text-xs text-fw-text-strong" /></label>
    <p className="text-xs text-fw-text-muted">{elsewhere ? t('nodeSetup.app.codePrivate') : t('nodeSetup.app.pasteHint')}</p>
    {error ? <p role="alert" className="text-sm text-fw-danger">{error}</p> : null}
  </div>
}
