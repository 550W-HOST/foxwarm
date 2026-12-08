import { lazy, Suspense, useEffect, useState } from 'react'
import { API_BASE_PATH } from './config'
import { enableWebUiModeSwitch, loadWebUiMode, useWebUiMode } from './webUiMode'

const App = lazy(() => import('./App'))
const SimpleApp = lazy(() => import('./SimpleApp'))
const ModeChoiceScreen = lazy(() => import('./components/ModeChoiceScreen'))

const Shell = () => <div className="foxwarm-fixed-viewport-shell h-full bg-fw-canvas" />

/**
 * The standalone administrator page: the workbench in full mode, the single conversation in
 * simple mode, and the first-run mode choice over either while it is pending. First-run Setup
 * always uses the workbench's own surface.
 */
export default function WebUiModeRoot() {
  const mode = useWebUiMode()
  const [setupPending, setSetupPending] = useState<boolean | null>(null)

  useEffect(() => {
    enableWebUiModeSwitch()
    void loadWebUiMode()
  }, [])

  // Simple mode needs a model configuration; until first-run Setup is done the workbench shows it.
  useEffect(() => {
    let active = true
    fetch(`${API_BASE_PATH}/setup/status`).then(response => response.ok ? response.json() : null)
      .then(data => { if (active) setSetupPending(!!data?.oobe) })
      .catch(() => { if (active) setSetupPending(false) })
    return () => { active = false }
  }, [mode.mode, mode.choicePending])

  if (!mode.loaded || setupPending === null) return <Shell />
  const simple = mode.mode === 'simple' && !setupPending
  return (
    <>
      <Suspense fallback={<Shell />}>
        {simple ? <SimpleApp /> : <App />}
      </Suspense>
      {/* Its own boundary: loading the screen must not hide the page under it. */}
      {mode.choicePending && <Suspense fallback={null}><ModeChoiceScreen /></Suspense>}
    </>
  )
}
