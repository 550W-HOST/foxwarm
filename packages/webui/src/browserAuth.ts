// Browser-visible deployment paths are authoritative, including prefix-stripping proxies.
const cookieName = 'foxwarm_token'
const recoveryKey = 'foxwarm_cookie_recovery:'

export function browserAuthPath() {
  return location.pathname.replace(/[^/]+$/, '') || '/'
}

/**
 * Where sign-in continues: the preview entry route returns to itself with its query, so a visitor
 * bounced from a preview reaches it; every other entry goes to the WebUI root.
 */
export function signedInDestination() {
  return location.pathname.endsWith('/preview-enter') ? location.pathname + location.search : './'
}

export function writeBrowserAuthCookie(token: string) {
  document.cookie = `${cookieName}=${encodeURIComponent(token)}; path=${browserAuthPath()}; max-age=31536000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`
}

/** Removes this deployment's sign-in from the browser: the cookie at the same path and the stored copy. */
export function clearBrowserAuth() {
  document.cookie = `${cookieName}=; path=${browserAuthPath()}; max-age=0; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`
  try { localStorage.removeItem(cookieName) } catch { /* Storage is optional. */ }
}

export function existingBrowserAuthToken(): string | null {
  try {
    const entry = document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith(`${cookieName}=`))
    return entry ? decodeURIComponent(entry.slice(cookieName.length + 1)) || null : null
  } catch { return null }
}

// A sign-in link opened by a signed-in browser has nothing left to do: its token is dropped from the
// address and the current history entry, and the app routes it like the root address. Listening
// before the app does also covers a link opened in the tab already showing the WebUI.
export function discardSignInLinks() {
  const discard = () => {
    if (location.hash.startsWith('#token=')) history.replaceState(history.state, '', location.pathname + location.search)
  }
  discard()
  window.addEventListener('hashchange', discard)
}

// Only migrate the credential already sent successfully as a cookie, never a stale
// localStorage token. HttpOnly cookies remain owned by their original writer.
export function renewAuthenticatedBrowserCookie() {
  const token = existingBrowserAuthToken()
  try { if (token) writeBrowserAuthCookie(token) } catch { /* Cookie policy must not break authenticated app boot. */ }
  try { sessionStorage.removeItem(recoveryKey + browserAuthPath()) } catch { /* Storage is optional. */ }
}

// Set while this page signs itself out: it then leaves on its own, after letting go of its drafts.
let signingOut = false
export const setSigningOut = (value: boolean) => { signingOut = value }

// A WebSocket close has no HTTP status. A service 401 can also refer to an
// explicit credential. Confirm the page's own cookie before leaving the app.
export function watchBrowserLogin(api: string) {
  const original = window.fetch
  const prefix = new URL(api + '/', location.origin).href
  let active = true
  let checking: Promise<void> | undefined
  const check = () => {
    checking ??= original.call(window, prefix + 'auth/session', { cache: 'no-store' }).then(response => {
      if (active && !signingOut && response.status === 401) {
        active = false
        clearBrowserAuth()
        location.replace('login.html#expired')
      }
    }).catch(() => { /* Keep the reconnect loop during outages. */ }).finally(() => { checking = undefined })
  }
  window.fetch = async (...args) => {
    const response = await original.apply(window, args)
    if (active && response.status === 401 && response.url.startsWith(prefix)) check()
    return response
  }
  return { check, stop: () => { active = false; window.fetch = original } }
}

// Old Strict cookies can omit credentials on a cold external PWA navigation.
// A same-origin check confirms the existing cookie before migrating and re-entering.
// Explicit login pages and token links remain manual; failures never erase credentials.
export async function recoverBrowserCookie(signal: AbortSignal, canNavigate: () => boolean) {
  if (location.pathname.endsWith('/login.html') || location.hash.startsWith('#token=') || !existingBrowserAuthToken()) return
  const key = recoveryKey + browserAuthPath()
  try {
    if (sessionStorage.getItem(key)) return
  } catch { return } // Without a redirect guard, leave the manual form available.
  try {
    const response = await fetch('./api/auth/session', { credentials: 'same-origin', cache: 'no-store', signal })
    if (!response.ok) return
    const payload = await response.json()
    if (payload?.role !== 'admin' && payload?.role !== 'webui' && payload?.role !== 'guest' && payload?.role !== 'member') return
    if (signal.aborted || !canNavigate()) return
    renewAuthenticatedBrowserCookie()
    sessionStorage.setItem(key, '1')
    location.replace(signedInDestination())
  } catch { /* Offline/expired cookies leave the ordinary sign-in form usable. */ }
}
