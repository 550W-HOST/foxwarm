import { useEffect, useState } from 'react'
import NodeSetupQr from './NodeSetupQr'
import { copyTextToClipboard } from '../clipboard'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'

type Pairing = { type: string; version: number; baseUrl: string; nodeId: string; authToken: string }

/** Credential display belongs only to the mounted onboarding dialog. */
export default function AndroidPairingDetails({ pairing }: { pairing: Pairing }) {
  useI18n()
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    setError(''); setCopied(false)
  }, [pairing])
  return <div className="mt-4 space-y-3" data-android-pairing>
    <NodeSetupQr value={JSON.stringify(pairing)} alt={t('nodeSetup.android.pairAlt')} failure={t('nodeSetup.android.pairQrFailed')} />
    <label className="block text-xs font-medium">{t('nodeSetup.android.credential')}<input aria-label={t('nodeSetup.android.credentialField')} readOnly value={pairing.authToken} className="mt-1 w-full rounded-lg border border-fw-border bg-fw-canvas px-3 py-2 font-mono text-sm text-fw-text-strong" /></label>
    <button type="button" className="text-sm font-medium text-fw-accent" onClick={() => {
      setError('')
      void copyTextToClipboard(pairing.authToken).then(() => setCopied(true)).catch(() => setError(t('nodeSetup.android.copyFailed')))
    }}>{copied ? t('nodeSetup.copied') : t('nodeSetup.android.copyCredential')}</button>
    {error ? <p role="alert" className="text-sm text-fw-danger">{error}</p> : null}
  </div>
}
