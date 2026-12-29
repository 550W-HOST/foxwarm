import { currentLocale, LOCALE_STORAGE_KEY } from './i18n/locale'
import { capturePushArrival, keepPushForSignIn } from './pushArrival'
import { loginText, type LoginKey } from './loginText'
import { recoverBrowserCookie, signedInDestination, writeBrowserAuthCookie } from './browserAuth'
import { initializeThemeRuntime } from './theme/runtime'
import { takeOffBrandTheme, wearBrandTheme } from './theme/brand'
import { fetchSignInMethods, isCloudSpace, rememberCloudSpace } from './cloudSpace'

// A hosted space's sign-in wears the Cloud's brand theme like the account pages and leaves out
// self-hosted guidance; other installations keep the browser's theme. A grant comes only from the
// account origin. The remembered answer lets a later visit look right from its first paint.
// A server redirect to sign-in keeps the fragment. This ticket belongs to the login that ended.
if (location.hash.startsWith('#connection=') || location.hash.startsWith('#github-connection=')) {
  try { history.replaceState(null, '', location.pathname + location.search) } catch { /* History may be restricted in an embed. */ }
}
capturePushArrival()
keepPushForSignIn()
const arrivingGrant = location.hash.startsWith('#grant=')
if (arrivingGrant) rememberCloudSpace(true)
let cloud = arrivingGrant || isCloudSpace()
function applyTheme() {
  try {
    if (cloud) wearBrandTheme()
    else {
      takeOffBrandTheme()
      initializeThemeRuntime()
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--foxwarm-color-canvas').trim())
    }
  } catch { /* Keep sign-in available with the standalone palette if theme enhancement fails. */ }
}
applyTheme()

/** Hosted account sign-in, published by the tenant when accounts are enabled. */
type Methods = { accountsUrl: string; tenant: string; providers: Array<'github' | 'google'> }
const PROVIDERS = ['github', 'google'] as const

/**
 * How this server signs in: hosted tenants answer, with account sign-in when they offer it.
 * Undefined when there is no answer (network failure, timeout, server error, cut-off body).
 */
async function loadMethods(signal: AbortSignal): Promise<{ hosted: boolean; accounts: Methods | null } | undefined> {
  const value = await fetchSignInMethods('./api/auth/methods', signal)
  if (value === undefined) return undefined
  const hosted = value?.hosted === true
  let url: URL | null = null
  try { url = typeof value?.accountsUrl === 'string' ? new URL(value.accountsUrl) : null } catch { /* Not a usable account origin. */ }
  const listed = value?.providers
  const providers = Array.isArray(listed) ? PROVIDERS.filter(name => listed.includes(name)) : []
  // File mode answers without methods and keeps token sign-in only.
  if (!url || !/^https?:$/.test(url.protocol) || typeof value?.tenant !== 'string' || !value.tenant || !providers.length) return { hosted, accounts: null }
  return { hosted, accounts: { accountsUrl: url.origin, tenant: value.tenant, providers } }
}

/** The account origin's sign-in for this tenant and host; it returns here with a single-use grant. */
function providerLink(methods: Methods, provider: string) {
  const link = new URL('/signin', methods.accountsUrl)
  link.searchParams.set('provider', provider)
  link.searchParams.set('tenant', methods.tenant)
  link.searchParams.set('host', location.host)
  const destination = signedInDestination()
  if (destination !== './') link.searchParams.set('return', destination)
  return link.href
}

/** A returned path is used only as a path on this origin. */
const sameOriginPath = (value: unknown) =>
  typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : null

function mountLogin() {
  const form = document.getElementById('loginForm') as HTMLFormElement
  const input = document.getElementById('token') as HTMLInputElement
  const reveal = document.getElementById('reveal') as HTMLButtonElement
  const submit = document.getElementById('submit') as HTMLButtonElement
  const label = document.getElementById('submitLabel')!
  const error = document.getElementById('error')!
  const copy = document.getElementById('copyToken') as HTMLButtonElement
  let copyKey: LoginKey = 'login.copyToken'
  let submitKey: LoginKey = 'login.signIn'
  let errorKey: LoginKey | null = null
  const providers = document.getElementById('providers')!
  const showToken = document.getElementById('showToken') as HTMLButtonElement
  const grantStatus = document.getElementById('grantStatus')!
  const grantError = document.getElementById('grantError')!
  let methods: Methods | null = null
  let grantPending = false
  let grantErrorKey: LoginKey | null = null
  let tokenOpen = location.hash.startsWith('#token=')
  // The one-time access token on screen: nothing else may lead away before it is saved.
  let savingToken = false
  const layout = () => {
    const accounts = !!methods
    document.body.dataset.methods = accounts ? 'accounts' : 'token'
    grantStatus.hidden = !grantPending
    providers.hidden = !accounts || grantPending || savingToken
    form.hidden = grantPending || savingToken || (accounts && !tokenOpen)
    showToken.hidden = !accounts || tokenOpen || savingToken
    showToken.setAttribute('aria-expanded', String(!form.hidden))
    for (const provider of PROVIDERS) {
      const link = document.getElementById(provider === 'github' ? 'providerGithub' : 'providerGoogle') as HTMLAnchorElement
      link.hidden = !methods?.providers.includes(provider)
      if (methods && !link.hidden) link.href = providerLink(methods, provider)
    }
  }
  const render = () => {
    document.documentElement.lang = currentLocale()
    document.title = loginText('login.title')
    document.getElementById('login-title')!.textContent = loginText(cloud ? 'login.signInSpace' : 'login.signIn')
    for (const field of document.querySelectorAll('label[for="token"], label[for="issuedToken"]')) field.textContent = loginText('login.accessToken')
    input.placeholder = loginText('login.pasteToken')
    reveal.title = loginText(input.type === 'password' ? 'login.showToken' : 'login.hideToken')
    reveal.setAttribute('aria-label', reveal.title)
    const hint = document.getElementById('tokenHint')!
    // The installer's link and `foxwarmctl link` exist only on a self-hosted computer.
    hint.hidden = cloud
    if (cloud) hint.replaceChildren()
    else {
      const [before, after] = loginText('login.hint').split('{command}')
      const command = document.createElement('code')
      command.textContent = 'foxwarmctl link'
      hint.replaceChildren(before, command, after)
    }
    document.getElementById('saveTitle')!.textContent = loginText('login.saveTitle')
    document.getElementById('saveHint')!.textContent = loginText('login.saveHint')
    document.getElementById('continue')!.textContent = loginText('login.continue')
    copy.textContent = loginText(copyKey)
    label.textContent = loginText(submitKey)
    error.textContent = errorKey ? loginText(errorKey) : ''
    document.getElementById('providerGithubLabel')!.textContent = loginText('login.continueGithub')
    document.getElementById('providerGoogleLabel')!.textContent = loginText('login.continueGoogle')
    showToken.textContent = loginText('login.useToken')
    document.getElementById('grantStatusText')!.textContent = loginText('login.signingIn')
    grantError.textContent = grantErrorKey ? loginText(grantErrorKey) : ''
  }
  render()
  window.addEventListener('storage', event => { if (!event.key || event.key === LOCALE_STORAGE_KEY) render() })
  window.addEventListener('languagechange', render)
  let pending = false
  let request: AbortController | null = null
  const recovery = new AbortController()
  let edited = false
  const recoveryTimeout = window.setTimeout(() => recovery.abort(), 5000)
  void recoverBrowserCookie(recovery.signal, () => !pending && !edited).finally(() => window.clearTimeout(recoveryTimeout))

  const clearError = () => {
    errorKey = null
    error.textContent = ''
    input.removeAttribute('aria-invalid')
  }
  const fail = (message: LoginKey, invalid = false) => {
    document.body.dataset.state = 'idle'
    errorKey = message
    error.textContent = loginText(message)
    if (invalid) { input.setAttribute('aria-invalid', 'true'); input.focus({ preventScroll: true }) }
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) error.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180 })
  }
  input.addEventListener('input', () => { edited = true; recovery.abort(); clearError() })
  showToken.addEventListener('click', () => {
    tokenOpen = true
    layout()
    input.focus({ preventScroll: true })
  })

  // Provider buttons replace the token form as the primary action when the tenant publishes them.
  // The panel stays transparent for this short check so the layout doesn't jump.
  const hasGrant = arrivingGrant
  const expired = location.hash === '#expired'
  if (!hasGrant) document.body.dataset.methods = 'pending'
  const methodsRequest = new AbortController()
  const methodsTimeout = window.setTimeout(() => methodsRequest.abort(), 3000)
  const methodsReady = loadMethods(methodsRequest.signal).then(result => {
    window.clearTimeout(methodsTimeout)
    methods = result?.accounts ?? null
    if (expired && !edited) {
      if (methods) grantErrorKey = 'login.expired'
      else errorKey = 'login.expired'
    }
    // An answer settles whether this is a hosted space; without one the remembered look stays.
    if (result && result.hosted !== cloud) {
      cloud = result.hosted
      applyTheme()
    }
    render()
    // Something already typed into the token form keeps it open.
    if (methods && (edited || input.value)) tokenOpen = true
    layout()
  })

  // An account sign-in returns with a single-use grant, exchanged for this browser's own login.
  const redeemGrant = async (grant: string) => {
    grantPending = true
    layout()
    const controller = new AbortController()
    request = controller
    let timedOut = false
    const timeout = window.setTimeout(() => { timedOut = true; controller.abort() }, 15000)
    let failure: LoginKey | null = null
    try {
      const response = await fetch('./api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant }), signal: controller.signal,
      })
      const result = await response.json().catch(() => ({}))
      if (response.status === 401) failure = 'login.grantExpired'
      else if (!response.ok || typeof result?.loginToken !== 'string' || !result.loginToken) failure = 'login.signInFailed'
      else {
        writeBrowserAuthCookie(result.loginToken)
        try { localStorage.setItem('foxwarm_token', result.loginToken) } catch { /* The authenticated cookie remains usable without browser storage. */ }
        location.replace(sameOriginPath(result.return) ?? signedInDestination())
        return
      }
    } catch {
      if (controller.signal.aborted && !timedOut) return // The page is being left.
      failure = timedOut ? 'login.timedOut' : 'login.connectFailed'
    } finally {
      window.clearTimeout(timeout)
      if (request === controller) request = null
    }
    await methodsReady
    grantPending = false
    layout()
    const key = failure ?? 'login.signInFailed'
    if (methods) {
      grantErrorKey = key
      grantError.textContent = loginText(key)
    } else fail(key)
  }
  reveal.addEventListener('click', () => {
    const visible = input.type === 'password'
    input.type = visible ? 'text' : 'password'
    reveal.setAttribute('aria-pressed', String(visible))
    render()
  })
  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (pending) return
    const token = input.value.trim()
    if (!token) { fail('login.enterToken', true); return }
    recovery.abort()
    pending = true
    clearError()
    input.readOnly = true
    reveal.disabled = true
    submit.disabled = true
    form.setAttribute('aria-busy', 'true')
    submitKey = 'login.signingIn'
    label.textContent = loginText(submitKey)
    document.body.dataset.state = 'pending'
    const controller = new AbortController()
    request = controller
    let timedOut = false
    let succeeded = false
    const timeout = window.setTimeout(() => { timedOut = true; controller.abort() }, 15000)
    try {
      const response = await fetch('./api/auth', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }), signal: controller.signal,
      })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) {
        if (result?.code === 'setup_used' || result?.code === 'setup_expired') {
          fail(result.code === 'setup_used'
            ? 'login.setupUsed'
            : 'login.setupExpired', true)
          return
        }
        fail(response.status === 401 || response.status === 403 ? 'login.invalidToken' : 'login.signInFailed', response.status === 401 || response.status === 403)
        return
      }
      const issued = typeof result?.instanceToken === 'string' ? result.instanceToken : null
      const credential = issued ?? token
      writeBrowserAuthCookie(credential)
      try { localStorage.setItem('foxwarm_token', credential) } catch { /* The authenticated cookie remains usable without browser storage. */ }
      input.value = ''
      succeeded = true
      document.body.dataset.state = issued ? 'save-token' : 'success'
      submitKey = 'login.signedIn'
      label.textContent = loginText(submitKey)
      if (issued) {
        savingToken = true
        layout()
        document.getElementById('login-title')!.hidden = true
        document.getElementById('saveToken')!.hidden = false
        const field = document.getElementById('issuedToken') as HTMLInputElement
        field.value = issued
        document.getElementById('saveTitle')!.focus()
        copy.onclick = async () => {
          field.select()
          try { await navigator.clipboard.writeText(field.value) }
          catch { if (!document.execCommand('copy')) return }
          copyKey = 'login.copied'
          copy.textContent = loginText(copyKey)
        }
        document.getElementById('continue')!.onclick = () => location.replace(signedInDestination())
        return
      }
      window.setTimeout(() => location.replace(signedInDestination()), matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 180)
    } catch {
      if (timedOut) fail('login.timedOut')
      else if (!controller.signal.aborted) fail('login.connectFailed')
    } finally {
      window.clearTimeout(timeout)
      if (request === controller) request = null
      if (!succeeded) {
        document.body.dataset.state = 'idle'
        pending = false
        input.readOnly = false
        reveal.disabled = false
        submit.disabled = false
        form.removeAttribute('aria-busy')
        submitKey = 'login.signIn'
        label.textContent = loginText(submitKey)
      }
    }
  })
  window.addEventListener('pagehide', () => { recovery.abort(); request?.abort() })

  if (hasGrant) {
    const grant = location.hash.slice(7)
    try { history.replaceState(null, '', location.pathname + location.search) } catch { /* History may be restricted in an embed. */ }
    void redeemGrant(grant)
  } else if (location.hash.startsWith('#token=')) {
    // Consume legacy sign-in links without retaining their credential in history.
    const encoded = location.hash.slice(7)
    try { history.replaceState(null, '', location.pathname + location.search) } catch { /* History may be restricted in an embed. */ }
    try {
      const token = decodeURIComponent(encoded)
      if (token) {
        input.value = token
        if (typeof form.requestSubmit === 'function') form.requestSubmit()
        else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      }
    } catch { fail('login.invalidLink') }
  } else if (matchMedia('(pointer: fine) and (min-width: 701px)').matches) {
    input.focus({ preventScroll: true })
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountLogin, { once: true })
else mountLogin()
