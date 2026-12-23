import { ExternalLink } from 'lucide-react'
import { signOutAccount } from '../accountLogin'
import { useAccountsUrl } from '../cloudSpace'
import type { PlainMessageKey } from '../i18n/core'
import { useI18n } from '../i18n/react'

/** The way around a `connectObstacle`, where there is one. */
export default function ConnectionObstacleAction({ obstacle }: { obstacle: PlainMessageKey }) {
  const { t } = useI18n()
  const accountsUrl = useAccountsUrl()
  if (obstacle === 'connections.needsAccount') return <button type="button" className="fw-button fw-button-compact" onClick={() => void signOutAccount()}>{t('connections.useAccount')}</button>
  if (obstacle === 'connections.inBrowser' && accountsUrl) return <a href={accountsUrl} target="_blank" rel="noopener noreferrer" className="fw-button fw-button-compact"><ExternalLink size={16} />{t('connections.openBrowser')}</a>
  return null
}
