import { lazy, Suspense, useEffect, useState } from 'react'
import { API_BASE_PATH } from './config'
import { BootReadySignal } from './components/FoxLoaders'
import { enableWebUiModeSwitch, loadWebUiMode, useWebUiMode } from './webUiMode'
import { isMember } from './memberAccess'
import { rememberBootRoot } from './bootRoot'
import { isIosApp } from './iosApp'
import { LiveCallProvider } from './components/LiveCalls'

const App = lazy(() => import('./App'))
const SimpleApp = lazy(() => import('./SimpleApp'))
const FileShareDialog = lazy(() => import('./components/FileShareDialog'))
const ModeChoiceScreen = lazy(() => import('./components/ModeChoiceScreen'))

const Shell = () => <div className="foxwarm-fixed-viewport-shell h-full bg-fw-canvas" />

/** Reports once that the content of its Suspense boundary has committed. */
function Mounted({ onMount }: { onMount: () => void }) {
  useEffect(() => { onMount() }, [onMount])
  return null
}

/**
 * The standalone administrator page: the workbench in full mode, the single conversation in
 * simple mode, and the first-run mode choice over either while it is pending. First-run Setup
 * always uses the workbench's own surface.
 *
 * The entry splash stays until the chosen app has mounted, and the choice screen too while it is
 * pending, so a hidden splash still means the application is there (App installs its test hooks
 * in its own effects, which run before the signal's).
 */
function useStableCallback(callback: () => void) {
  const [stable] = useState(() => callback)
  return stable
}

export default function WebUiModeRoot() {
  const mode = useWebUiMode()
  const [setupPending, setSetupPending] = useState<boolean | null>(null)
  const [appMounted, setAppMounted] = useState(false)
  const [choiceMounted, setChoiceMounted] = useState(false)
  const appReady = useStableCallback(() => setAppMounted(true))
  const choiceReady = useStableCallback(() => setChoiceMounted(true))

  useEffect(() => {
    enableWebUiModeSwitch()
    void loadWebUiMode()
  }, [])

  // Simple mode needs a model configuration; until first-run Setup is done the workbench shows it.
  useEffect(() => {
    if (isMember()) { setSetupPending(false); return }
    let active = true
    fetch(`${API_BASE_PATH}/setup/status`).then(response => response.ok ? response.json() : null)
      .then(data => { if (active) setSetupPending(!!data?.oobe) })
      .catch(() => { if (active) setSetupPending(false) })
    return () => { active = false }
  }, [mode.mode, mode.choicePending])

  const simple = mode.mode === 'simple' && !setupPending
  const resolved = mode.loaded && setupPending !== null
  // The next start's inline step preloads the workbench only if this one showed it.
  useEffect(() => { if (resolved) rememberBootRoot(simple ? 'simple' : 'workbench') }, [resolved, simple])

  if (!resolved) return <Shell />
  return (
    <LiveCallProvider>
      <Suspense fallback={<Shell />}>
        {simple ? <SimpleApp /> : <App initialSetupPending={setupPending} />}
        <Mounted onMount={appReady} />
      </Suspense>
      {/* Its own boundary: loading the screen must not hide the page under it. */}
      {mode.choicePending && <Suspense fallback={null}><ModeChoiceScreen /><Mounted onMount={choiceReady} /></Suspense>}
      {isIosApp() && <Suspense fallback={null}><FileShareDialog /></Suspense>}
      {appMounted && (!mode.choicePending || choiceMounted) && <BootReadySignal />}
    </LiveCallProvider>
  )
}
