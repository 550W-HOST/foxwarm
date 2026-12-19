// The app routes with the location hash, and so does the browser's Back and Forward. Menus close
// when the user navigates, but not when the app moves the hash for the click that opened them
// (activating a tab on right-click, for one), so the app's own hash changes are marked here.

let appHash: string | null = null
let appHashAt = 0
let assigning = false

/** Sets the location hash as the app's own navigation. */
export function setAppHash(hash: string) {
  // The browser fires `popstate` during the assignment itself and `hashchange` after it.
  assigning = true
  try { window.location.hash = hash } finally { assigning = false }
  appHash = window.location.hash
  appHashAt = performance.now()
}

/** Whether the `popstate` or `hashchange` being handled comes from `setAppHash` rather than the user. */
export function isAppNavigation(): boolean {
  return assigning || appHash === window.location.hash && performance.now() - appHashAt < 1000
}

/** Calls `onNavigate` when the user goes Back or Forward or edits the hash. Returns the unsubscribe. */
export function listenForUserNavigation(onNavigate: () => void): () => void {
  const handle = () => { if (!isAppNavigation()) onNavigate() }
  window.addEventListener('popstate', handle)
  window.addEventListener('hashchange', handle)
  return () => {
    window.removeEventListener('popstate', handle)
    window.removeEventListener('hashchange', handle)
  }
}
