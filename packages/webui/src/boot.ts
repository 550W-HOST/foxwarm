import { isStandaloneWebUi, requestUpdateReload } from './updateReload'
import { DEFAULT_THEME_ID } from './theme/builtins'
import { readThemeRegistry, readThemeSelection } from './theme/storage'
import { parseFoxwarmEmbeddedTarget } from './embeddedWebUi'
import { parseFoxwarmPopupTarget } from './popupWebUi'
import { bootText } from './i18n/bootText'
import { isCloudSpace } from './cloudSpace'
import { takeConnectionArrival } from './connectionReturn'

// Bundled directly into index.html, before any external module can fail.
// Reuse the real manifest registry/validator and preference compatibility path.
// Before anything reads the address: a return from an external authorization carries a ticket.
const connection = takeConnectionArrival()
let storage: Storage | null = null
try { storage = window.localStorage } catch { /* Browser storage can be disabled. */ }
const selection = readThemeSelection(storage)
const mode = selection.colorMode === 'auto'
  ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
  : selection.colorMode
const themes = readThemeRegistry(storage).themes
const chosenId = mode === 'light' ? selection.lightThemeId : selection.darkThemeId
const theme = themes.find(theme => theme.id === chosenId) || themes.find(theme => theme.id === DEFAULT_THEME_ID)!
const colors = theme.variants[mode].colors
const root = document.documentElement
for (const name of ['canvas', 'accent', 'text', 'accentText'] as const) {
  root.style.setProperty(`--foxwarm-color-${name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}`, colors[name])
}
root.style.setProperty('--foxwarm-app-background', colors.canvas)
root.style.colorScheme = mode
root.classList.toggle('dark', mode === 'dark')
document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colors.canvas)

const leaf = !!(parseFoxwarmPopupTarget(location.search) || parseFoxwarmEmbeddedTarget(location.search))
root.toggleAttribute('data-foxwarm-boot-leaf', leaf)
// A Cloud space says what is starting under the fox; the line has its place from the first paint.
const cloudSpace = isCloudSpace()
root.toggleAttribute('data-foxwarm-boot-cloud', cloudSpace)
// From readiness the screen is gone within 300ms: an unfinished draw-in is
// fast-forwarded to its final frame, then the screen fades and is removed.
const FINISH_DRAW_MS = 140
const FADE_MS = 120
let contentReady = false
let ready = false
let failure: string | null = null
let resourceFailure: string | null = null
let availableBuild: string | null = null
let dismissedBuild: string | null = null
let reloadBlocked = false
let leaveTimer: number | undefined
let removeTimer: number | undefined
let screen: HTMLElement | null = null

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : typeof error === 'string' ? error : '')
    || bootText('boot.unexpectedError')
}

function showRecovery(message: string, state: 'error' | 'notice') {
  screen ||= document.getElementById('foxwarm-boot')
  if (!screen) return
  if (!screen.isConnected) document.body.append(screen)
  screen.hidden = false
  screen.dataset.state = state
  screen.toggleAttribute('data-fox-splash', state === 'error')
  screen.setAttribute('role', 'alert')
  screen.removeAttribute('aria-label')
  screen.setAttribute('aria-labelledby', 'foxwarm-boot-title')
  screen.setAttribute('aria-describedby', 'foxwarm-boot-description')
  document.getElementById('foxwarm-boot-title')!.textContent = state === 'error' ? bootText('boot.failedTitle')
    : availableBuild && availableBuild !== dismissedBuild ? bootText('boot.updateTitle') : bootText('boot.partialTitle')
  document.getElementById('foxwarm-boot-description')!.textContent = reloadBlocked
    ? bootText('boot.reloadBlocked')
    : state === 'error'
    ? bootText('boot.retry')
    : bootText('boot.keepWorking')
  document.querySelector('#foxwarm-boot-details > summary')!.textContent = bootText('boot.errorDetails')
  document.getElementById('foxwarm-boot-error')!.textContent = message
  document.getElementById('foxwarm-boot-recovery')!.hidden = false
  document.getElementById('foxwarm-boot-details')!.hidden = !message
  const reload = document.getElementById('foxwarm-boot-reload')!
  reload.textContent = bootText('boot.reload')
  reload.onclick = () => {
    const blocked = !requestUpdateReload(contentReady)
    if (blocked !== reloadBlocked) {
      reloadBlocked = blocked
      showRecovery(message, state)
    }
  }
  const dismiss = document.getElementById('foxwarm-boot-dismiss')!
  dismiss.hidden = state !== 'notice'
  dismiss.textContent = bootText('boot.dismiss')
  dismiss.onclick = () => {
    resourceFailure = null
    dismissedBuild = availableBuild
    reloadBlocked = false
    screen!.remove()
  }
}

function showFailure() {
  if (failure !== null) showRecovery(failure, 'error')
}

function showNotice() {
  if (!isStandaloneWebUi() || failure !== null || !ready) return
  if (resourceFailure !== null || (availableBuild && availableBuild !== dismissedBuild)) {
    showRecovery(resourceFailure || '', 'notice')
  } else if (screen?.dataset.state === 'notice') screen.remove()
}

function updateBuild(build: string | null) {
  if (availableBuild === build) return
  availableBuild = build
  reloadBlocked = false
  // Let the startup animation finish before presenting a live notice.
  if (screen && (!screen.isConnected || screen.dataset.state === 'notice')) showNotice()
}

function finishSplash() {
  screen!.remove()
  showNotice()
}

function reportResourceFailure(error: unknown) {
  if (!contentReady) {
    fail(error)
    return
  }
  if (failure !== null) return
  resourceFailure ||= errorMessage(error)
  // Mounted content may already have a supported local fallback. Keep it usable;
  // the specific module-load error remains visible without taking over the app.
  if (ready && screen && (!screen.isConnected || screen.dataset.state === 'notice')) showNotice()
}

function fail(error: unknown) {
  if (failure !== null) return
  failure = errorMessage(error)
  window.clearTimeout(leaveTimer)
  window.clearTimeout(removeTimer)
  showFailure()
}

function markReady() {
  if (ready || failure !== null) return
  contentReady = true
  if (document.querySelector('link[data-foxwarm-boot-style]')) return
  ready = true
  root.setAttribute('data-foxwarm-boot-ready', '')
  window.removeEventListener('error', onStartupError, true)
  document.removeEventListener('load', onStyleLoad, true)
  screen = document.getElementById('foxwarm-boot')
  if (!screen) return
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
  if (leaf || reduced) {
    finishSplash()
    return
  }
  // Only the fox is fast-forwarded; a status line still waiting to fade in leaves with the screen.
  const { drawing, duration } = finishDrawing(screen.querySelector('svg') ?? screen)
  screen.style.transitionDuration = `${FADE_MS}ms`
  // Both timers count from readiness, so a late leave timer does not also delay removal.
  leaveTimer = window.setTimeout(() => {
    for (const animation of drawing) animation.finish()
    screen!.dataset.state = 'leaving'
  }, duration)
  removeTimer = window.setTimeout(finishSplash, duration + FADE_MS)
}

/** Speed up unfinished draw-in animations so they end within FINISH_DRAW_MS. */
function finishDrawing(screen: Element): { drawing: Animation[], duration: number } {
  if (!screen.getAnimations) return { drawing: [], duration: 0 }
  // Draw-in strokes and the nose fade are finite; the dozing loops are infinite.
  const drawing = screen.getAnimations({ subtree: true }).filter(animation => {
    const end = animation.effect?.getComputedTiming().endTime
    return animation.playState !== 'finished' && typeof end === 'number' && Number.isFinite(end)
  })
  let remaining = 0
  for (const animation of drawing) {
    const end = animation.effect!.getComputedTiming().endTime as number
    remaining = Math.max(remaining, end - Number(animation.currentTime ?? 0))
  }
  if (remaining <= 0) return { drawing: [], duration: 0 }
  // One shared rate keeps the stroke order and easing, only faster.
  const rate = Math.max(1, remaining / FINISH_DRAW_MS)
  for (const animation of drawing) animation.playbackRate = rate
  return { drawing, duration: remaining / rate }
}

function onStartupError(event: Event) {
  if (ready) return
  if (event instanceof ErrorEvent) {
    // Module errors expose their source URL, including cross-origin CORS assets.
    // Initial static dependencies are represented by Vite's modulepreload links;
    // lazy imports and React root failures have their own explicit callbacks.
    // Anonymous classic-script errors cannot be attributed to the application.
    if (event.filename && Array.from(document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>('[data-foxwarm-boot-resource]'))
      .some(resource => (resource instanceof HTMLScriptElement ? resource.src : resource.rel === 'modulepreload' ? resource.href : '') === event.filename)) {
      fail(event.error || event.message)
    }
    return
  }
  const target = event.target
  if (!(target instanceof Element) || !target.hasAttribute('data-foxwarm-boot-resource')) return
  if (target instanceof HTMLScriptElement && target.type === 'module') {
    fail(bootText('boot.moduleFailed', { url: target.src }))
  } else if (target instanceof HTMLLinkElement && (target.rel === 'modulepreload' || target.rel === 'stylesheet')) {
    fail(bootText('boot.resourceFailed', { url: target.href }))
  }
}

function onStyleLoad(event: Event) {
  const target = event.target
  if (!(target instanceof HTMLLinkElement) || !target.hasAttribute('data-foxwarm-boot-style')) return
  target.media = 'all'
  target.removeAttribute('data-foxwarm-boot-style')
  if (contentReady) markReady()
}

document.addEventListener('load', onStyleLoad, true)
window.addEventListener('error', onStartupError, true)
window.addEventListener('vite:preloadError', event => {
  reportResourceFailure((event as Event & { payload: unknown }).payload)
  // Preserve Vite's throw/console diagnostics. No automatic reload or data reset.
})
// Parsing ends before the deferred app modules run, so the line is filled as the screen appears.
document.addEventListener('readystatechange', () => {
  const status = cloudSpace && document.getElementById('foxwarm-boot-status')
  if (!status || status.textContent) return
  status.textContent = bootText('boot.openingSpace')
  status.closest('[aria-label]')?.setAttribute('aria-label', status.textContent)
})
document.addEventListener('DOMContentLoaded', () => {
  const splash = document.getElementById('foxwarm-boot')
  if (splash?.hasAttribute('aria-label')) splash.setAttribute('aria-label', bootText(cloudSpace ? 'boot.openingSpace' : 'boot.loading'))
  showFailure()
}, { once: true })
window.foxwarmBoot = { ready: markReady, fail, update: updateBuild, connection }
