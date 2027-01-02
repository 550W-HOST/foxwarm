import { setScopedChatDefault } from './chatPreferences'
import { enterMember, isMember, sameAccess, ScopedWebUiContext, type MemberAccess } from './memberAccess'
import { capturePushArrival } from './pushArrival'
import { PersonalNotifications } from './components/PersonalNotifications'
import { discardSignInLinks, renewAuthenticatedBrowserCookie, watchBrowserLogin } from './browserAuth'
import { accountLoginId, setAccountLogin } from './accountLogin'
import { setPendingOwner } from './pendingStore'
import { webUiRealtime } from './realtime'
import { Component, lazy, StrictMode, Suspense, useEffect, useState, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import 'katex/dist/katex.min.css'
import './index.css'
import { parseFoxwarmEmbeddedTarget } from './embeddedWebUi'
import { parseFoxwarmPopupTarget } from './popupWebUi'
import { initializeThemeRuntime } from './theme/runtime'
import BuildUpdateNotice from './components/BuildUpdateNotice'
import { isStandaloneWebUi } from './updateReload'
import { isIosApp } from './iosApp'
import { initializeWindowFrame } from './windowFrame'
import { installWindowShortcuts } from './workbenchShortcuts'
import { installModalFocusTrap } from './modalFocus'
import { installTooltips } from './tooltip'
import { markIosStandaloneViewport, syncViewportHeight } from './viewportHeight'
import { API_BASE_PATH } from './config'
import { installHttpDiagnostics } from './httpDiagnostics'
import { BootReadySignal, markBootReady } from './components/FoxLoaders'
import { isPreviewEnterPath } from './nodePreviews'
import { useI18n } from './i18n/react'
import { initializeLocale } from './i18n'
import { rememberBootRoot } from './bootRoot'
import { learnHostedSpace, rememberCloudSpace } from './cloudSpace'
import { setConnectionFlowTopic } from './connectionReturn'

const WebUiModeRoot = lazy(() => import('./WebUiModeRoot'))
const WebUiIdentityApp = lazy(() => import('./WebUiIdentityApp'))
const PopupWebUiApp = lazy(() => import('./PopupWebUiApp'))
const FileShareDialog = lazy(() => import('./components/FileShareDialog'))
const PreviewEnterApp = lazy(() => import('./PreviewEnterApp'))
const ConnectionReturnDialog = lazy(() => import('./components/ConnectionReturnDialog'))
const EmbeddedSidebarApp = lazy(() => import('./EmbeddedWebUiApp').then(module => ({ default: module.EmbeddedSidebarApp })))
const EmbeddedChatApp = lazy(() => import('./EmbeddedWebUiApp').then(module => ({ default: module.EmbeddedChatApp })))
const EmbeddedAgentsApp = lazy(() => import('./EmbeddedWebUiApp').then(module => ({ default: module.EmbeddedAgentsApp })))
const EmbeddedSetupApp = lazy(() => import('./EmbeddedWebUiApp').then(module => ({ default: module.EmbeddedSetupApp })))

markIosStandaloneViewport()
syncViewportHeight()
initializeThemeRuntime()
initializeWindowFrame()
installWindowShortcuts()
installModalFocusTrap()
installTooltips()

// A file dropped where nothing takes it would replace the WebUI with that file.
const unhandledFileDrag = (event: DragEvent) => !event.defaultPrevented && !!event.dataTransfer?.types.includes('Files')
  && !(event.target instanceof HTMLInputElement && event.target.type === 'file')
window.addEventListener('dragover', event => {
  if (!unhandledFileDrag(event)) return
  event.preventDefault()
  event.dataTransfer!.dropEffect = 'none'
})
window.addEventListener('drop', event => { if (unhandledFileDrag(event)) event.preventDefault() })

window.visualViewport?.addEventListener('resize', syncViewportHeight)
window.visualViewport?.addEventListener('scroll', syncViewportHeight)
window.addEventListener('resize', syncViewportHeight)
window.addEventListener('orientationchange', syncViewportHeight)
window.addEventListener('pageshow', syncViewportHeight)

const connectionArrival = window.foxwarmBoot?.connection
delete window.foxwarmBoot?.connection
setConnectionFlowTopic(connectionArrival?.topic)
const previewEnter = isPreviewEnterPath(window.location.pathname)
const embeddedTarget = parseFoxwarmEmbeddedTarget(window.location.search)
const popupTarget = parseFoxwarmPopupTarget(window.location.search, window.location.hash)
// The standalone page's mode root signals boot readiness itself, once the chosen app has mounted.
const modeRoot = !popupTarget && !embeddedTarget
if (modeRoot && !previewEnter) capturePushArrival()
const content = popupTarget
  ? <PopupWebUiApp target={popupTarget} />
  : embeddedTarget?.kind === 'sidebar'
  ? <EmbeddedSidebarApp target={embeddedTarget} />
  : embeddedTarget?.kind === 'chat'
    ? <EmbeddedChatApp target={embeddedTarget} />
    : embeddedTarget?.kind === 'agents'
      ? <EmbeddedAgentsApp target={embeddedTarget} />
      : embeddedTarget?.kind === 'setup'
        ? <EmbeddedSetupApp target={embeddedTarget} />
    : <WebUiModeRoot />

installHttpDiagnostics(API_BASE_PATH)

type AuthSession = MemberAccess | { role: 'webui' | 'guest'; sessionIds: string[] } | { role: 'admin' }

function AuthenticatedWebUiRoot() {
  const { t } = useI18n()
  const [auth, setAuth] = useState<AuthSession | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    fetch(`${API_BASE_PATH}/auth/session`).then(async response => {
      if (!response.ok) throw new Error('Authentication required')
      return response.json()
    }).then(data => {
      if (!active) return
      discardSignInLinks()
      setPendingOwner(data)
      if (data?.role !== 'admin') setScopedChatDefault(data?.sendKeyDefault)
      // Whose browser log this is: what another account left is dropped.
      if (typeof data?.role === 'string') window.foxwarmLog?.setOwner(`${data.role}:${data.accountId ?? data.identityId ?? ''}`)
      if (Array.isArray(data?.sessionIds) && (data.role === 'webui' && typeof data.identityId === 'string' || data.role === 'guest' && typeof data.accountId === 'string')) {
        renewAuthenticatedBrowserCookie()
        if (modeRoot) rememberBootRoot('identity')
        if (data.role === 'guest') {
          setAccountLogin(data.accountId, data.account)
          rememberCloudSpace(true)
        }
        setAuth({ role: data.role, sessionIds: data.sessionIds.filter((id: unknown): id is string => typeof id === 'string') })
      } else if (data?.role === 'member' && Array.isArray(data.agents) && Array.isArray(data.sessions)) {
        renewAuthenticatedBrowserCookie()
        setAccountLogin(data.accountId ?? null, data.account)
        if (data.accountId) rememberCloudSpace(true)
        enterMember(data, data.accountId ?? data.identityId)
        setAuth(data)
      } else if (data?.role === 'admin') {
        renewAuthenticatedBrowserCookie()
        setAccountLogin(typeof data.accountId === 'string' ? data.accountId : null, data.account)
        // Only a Cloud space has account logins; the next start says it is opening the space.
        if (typeof data.accountId === 'string') rememberCloudSpace(true)
        setAuth({ role: 'admin' })
      } else setFailed(true)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [])
  const account = auth && accountLoginId()
  useEffect(() => {
    if ((!account && !isMember() && auth?.role !== 'webui') || previewEnter) return
    const login = watchBrowserLogin(API_BASE_PATH)
    const stop = webUiRealtime.watchAccountAccess((role, sessionIds, agents) => {
      if (role === 'member' || isMember()) {
        if (role !== 'member' || !sameAccess(agents, sessionIds)) location.reload()
        return
      }
      setAuth(previous => {
        if (role === 'admin') return previous?.role === role ? previous : { role }
        if (previous?.role === role && previous.sessionIds.join('\0') === sessionIds.join('\0')) return previous
        return { role, sessionIds }
      })
    }, login.check)
    return () => { stop(); login.stop() }
  }, [account, auth?.role])
  useEffect(() => {
    if (auth?.role === 'admin' || auth?.role === 'member') void learnHostedSpace(`${API_BASE_PATH}/auth/methods`)
  }, [auth?.role])
  useEffect(() => { if (failed) markBootReady() }, [failed])
  // The preview entry page signs in at its own URL, which keeps the preview to continue to.
  if (failed) return <div className="foxwarm-fixed-viewport-shell flex h-full items-center justify-center text-fw-text"><a href={previewEnter ? window.location.pathname + window.location.search : 'login.html'}>{t('login.again')}</a></div>
  if (!auth) return <div className="foxwarm-fixed-viewport-shell h-full bg-fw-canvas" />
  return <ScopedWebUiContext.Provider value={auth.role !== 'admin'}>
    {previewEnter ? <PreviewEnterApp role={auth.role} /> : auth.role === 'member' ? <WebUiModeRoot /> : auth.role !== 'admin' ? <WebUiIdentityApp auth={auth} /> : content}
    {(previewEnter || auth.role !== 'member' && (auth.role !== 'admin' || !modeRoot)) && <BootReadySignal />}
    {isStandaloneWebUi() && <BuildUpdateNotice />}
    {/* Every signed-in page can download. */}
    {isIosApp() && <Suspense fallback={null}><FileShareDialog /></Suspense>}
    {modeRoot && !previewEnter && auth.role === 'member' && <PersonalNotifications />}
    {/* Its own boundary: it opens over the page the user started from. */}
    {connectionArrival && auth.role === 'admin' && !previewEnter && <Suspense fallback={null}><ConnectionReturnDialog arrival={connectionArrival} /></Suspense>}
  </ScopedWebUiContext.Provider>
}

class StartupErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: Error) { window.foxwarmBoot?.fail(error) }
  render() { return this.state.failed ? null : this.props.children }
}

// The language and its catalog are ready before the first render, so nothing flashes in English.
void initializeLocale().finally(() => createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StartupErrorBoundary>
      <Suspense fallback={<div className="foxwarm-fixed-viewport-shell h-full bg-fw-canvas" />}>
        <AuthenticatedWebUiRoot />
      </Suspense>
    </StartupErrorBoundary>
  </StrictMode>,
))

// Leave other registrations (including Code webviews) alone. Old installations
// can still have the network-first worker at this exact mount.
if ('serviceWorker' in navigator) {
  const root = new URL('./', location.href)
  void navigator.serviceWorker.getRegistration(root).then(async reg => {
    if (reg?.scope === root.href && reg.active?.scriptURL === new URL('sw.js', root).href) {
      await reg.unregister()
    }
    if ('caches' in window) {
      for (const name of await caches.keys()) {
        if (/^foxwarm-webui-v\d+$/.test(name)) await caches.delete(name)
      }
    }
  }).catch(() => {})
}
