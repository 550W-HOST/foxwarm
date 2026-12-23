import { useEffect, useMemo, useState } from 'react'
import Chat from './components/Chat'
import Select from './components/Select'
import { WebUiImageSessionContext } from './components/ImageParts'
import { API_BASE_PATH } from './config'
import { useChatPreferences } from './chatPreferences'
import { useTheme } from './theme/useTheme'

import { signedInAccount, signOutAccount } from './accountLogin'
import { downloadBrowserLog } from './browserLog/client'
import { Download } from 'lucide-react'
import { useI18n } from './i18n/react'

type WebUiAuth = { role: 'webui' | 'guest'; sessionIds: string[] }
type WebUiSession = { id: string; displayName?: string | null }

/** A restricted WebUI identity mounts only its bound chat surface, never an administrator workbench leaf. */
export default function WebUiIdentityApp({ auth }: { auth: WebUiAuth }) {
  useTheme()
  const { t } = useI18n()
  const [signingOut, setSigningOut] = useState(false)
  const [failed, setFailed] = useState(false)
  const account = signedInAccount()
  const preferences = useChatPreferences()
  const [sessions, setSessions] = useState<WebUiSession[] | null>(null)
  const [selectedId, setSelectedId] = useState(() => auth.sessionIds[0] || '')
  const allowedIds = auth.sessionIds.join('\0')

  useEffect(() => {
    let active = true
    fetch(`${API_BASE_PATH}/sessions`).then(async response => {
      if (!response.ok) throw new Error(`Failed to load sessions (${response.status})`)
      return response.json()
    }).then(data => {
      if (active) setSessions(Array.isArray(data.sessions) ? data.sessions : [])
    }).catch(() => {
      if (active) setSessions(null)
    })
    return () => { active = false }
  }, [allowedIds])

  const available = useMemo<WebUiSession[]>(() => {
    if (auth.role === 'webui' && sessions) return sessions
    // Apply the new access immediately, even while fetching the names for added Sessions.
    const byId = new Map(sessions?.map(session => [session.id, session]))
    return auth.sessionIds.map(id => byId.get(id) ?? { id })
  }, [auth, sessions])
  const sessionId = available.some(session => session.id === selectedId) ? selectedId : available[0]?.id
  const current = available.find(session => session.id === sessionId)
  return (
    <div data-webui-role="webui" className="foxwarm-fixed-viewport-shell flex h-full min-h-0 flex-col overflow-hidden bg-fw-canvas">
      {(available.length > 1 || auth.role === 'guest') && <div className="flex shrink-0 items-center gap-3 border-b border-fw-border px-4 py-2 text-fw-control text-fw-text">
        {available.length > 1 && <Select searchable aria-label={t('members.session')} value={sessionId} onChange={setSelectedId} options={available.map(session => ({ value: session.id, label: session.displayName || session.id }))} className="h-fw-control min-w-0 flex-1 rounded-fw-control border border-fw-border bg-fw-surface px-2 text-fw-text" />}
        {auth.role === 'guest' && <>
          <span data-signed-in-guest className="ml-auto min-w-0 truncate text-fw-text-strong">{account?.displayName}</span>
          <button type="button" className="fw-button fw-button-ghost shrink-0" disabled={signingOut} onClick={async () => {
            setSigningOut(true)
            if (!await signOutAccount()) { setFailed(true); setSigningOut(false) }
          }}>{t('sidebar.settings.signOut')}</button>
        </>}
        <button type="button" data-download-browser-log className={`fw-button fw-button-ghost fw-button-icon shrink-0 ${auth.role === 'guest' ? '' : 'ml-auto'}`} aria-label={t('sidebar.settings.downloadBrowserLog')} title={t('sidebar.settings.downloadBrowserLog')} onClick={() => { void downloadBrowserLog() }}>
          <Download className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>}
      {failed && <p role="alert" className="px-4 py-1 text-fw-control text-fw-danger">{t('sidebar.settings.signOutFailed')}</p>}
      <div className="min-h-0 flex-1 overflow-hidden">
        {sessionId
          ? <WebUiImageSessionContext.Provider value={sessionId}><Chat key={sessionId} sessionId={sessionId} canonicalSessionId={sessionId} sessionDisplayName={current?.displayName || undefined} webUiIdentityMode sendKeyMode={preferences.sendKeyMode} timelineView={preferences.timelineView} showUsageBadge={preferences.showUsageBadge} showUserMessageMetadata={preferences.showUserMessageMetadata} showInterAgentMessages={preferences.showInterAgentMessages} showCommentary={preferences.showCommentary} /></WebUiImageSessionContext.Provider>
          : <div className="flex h-full items-center justify-center px-4 text-fw-control text-fw-text-muted">{t('members.noSessions')}</div>}
      </div>
    </div>
  )
}
