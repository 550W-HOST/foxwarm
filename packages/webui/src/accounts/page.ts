// The Foxwarm Cloud account pages: the static page served at the account origin's root. The build
// bundles this file with its catalogs into accounts/accounts.js (build/accountPages.ts); there is
// no React here, and the document carries no deployment data: everything comes from /api/me.
import en from '../i18n/en/accounts'
import zh from '../i18n/zh-CN/accounts'
import languageEn from '../i18n/en/language'
import languageZh from '../i18n/zh-CN/language'
import { standaloneText, LOCALE_STORAGE_KEY } from '../i18n/standalone'
import { parseLocalePreference } from '../i18n/locale'
import { wearBrandTheme } from '../theme/brand'
import type { MessageArgs } from '../i18n/types'

const english = { ...en, ...languageEn }
type Key = keyof typeof english
type PlainKey = { [K in Key]: MessageArgs<(typeof english)[K]> extends [] ? K : never }[Key]
const page = standaloneText(english, { 'zh-CN': { ...zh, ...languageZh } })
const text = page.text

type Identity = { provider: string; value: string; emailVerified?: boolean }
type Account = { id: string; displayName?: string | null; avatarUrl?: string | null; identities?: Identity[] | null }
type Space = { slug: string; state: string; role?: string; url: string }
type Application = { id: string; slug: string; note?: string; state: 'pending' | 'approved' | 'rejected'; createdAt: string; decidedAt?: string | null }
type Me = { account: Account; spaces: Space[]; application: Application | null; tenantUrl?: string }
type View = 'loading' | 'failed' | 'signedOut' | 'spaces' | 'pending' | 'apply'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const slugInput = $<HTMLInputElement>('slug')
const noteInput = $<HTMLTextAreaElement>('note')
const SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
const PROVIDER_NAMES: Record<string, string> = { github: 'GitHub', google: 'Google' }
const STATES: Record<string, PlainKey> = { suspended: 'accounts.state.suspended', deleting: 'accounts.state.deleting' }
const APPLY_ERRORS: Record<string, PlainKey> = {
  invalid_slug: 'accounts.error.invalidSlug',
  reserved_slug: 'accounts.error.reservedSlug',
  slug_taken: 'accounts.error.slugTaken',
  invalid_note: 'accounts.error.invalidNote',
  rate_limited: 'accounts.error.rateLimited',
}

const staticText: Array<[string, PlainKey]> = [
  ['languageAuto', 'language.followBrowser'],
  ['loadingText', 'accounts.loading'],
  ['providerGithubLabel', 'accounts.continueGithub'],
  ['providerGoogleLabel', 'accounts.continueGoogle'],
  ['eyebrowName', 'accounts.title'],
  ['eyebrowBeta', 'accounts.beta'],
  ['exampleWeb', 'accounts.landing.web'],
  ['exampleReceipt', 'accounts.landing.receipt'],
  ['exampleAway', 'accounts.landing.away'],
  ['termsTitle', 'accounts.terms.title'],
  ['termsApply', 'accounts.terms.apply'],
  ['termsReview', 'accounts.terms.review'],
  ['termsAllowance', 'accounts.terms.allowance'],
  ['signinNeed', 'accounts.signIn.existing'],
  ['signinWhy', 'accounts.signIn.why'],
  ['helpLink', 'accounts.links.help'],
  ['selfHostLink', 'accounts.links.selfHost'],
  ['signout', 'accounts.signOut'],
  ['pendingAddressLabel', 'accounts.pending.address'],
  ['pendingNoteLabel', 'accounts.pending.note'],
  ['pendingTimeLabel', 'accounts.pending.submitted'],
  ['slugLabel', 'accounts.apply.name'],
  ['noteLabel', 'accounts.apply.note'],
  ['retry', 'accounts.retry'],
]

let view: View = 'loading'
let me: Me | null = null
let applying = false
let applyError: PlainKey | null = null
let pageError: PlainKey | null = null
// Why the visitor was sent here: the space they tried to enter isn't theirs, or a service connection
// stopped on this origin (signed out here, another account, an expired step).
let entryError = new URLSearchParams(location.search).get('error')

/** The address a name gets from the deployment's tenant URL template. */
function spaceUrl(slug: string): string | null {
  if (!me?.tenantUrl || !SLUG.test(slug)) return null
  try {
    return new URL(me.tenantUrl.split('{slug}').join(slug)).href.replace(/\/$/, '')
  } catch {
    return null
  }
}
const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** A message whose `{url}` placeholder becomes emphasized text, built without HTML parsing. */
function withUrl(message: string, url: string) {
  const [before, after = ''] = message.split('{url}')
  const strong = document.createElement('strong')
  strong.textContent = url
  return [before, strong, after]
}

function renderAccount() {
  const account = me?.account
  $('account').hidden = !account
  if (!account) return
  const identity = account.identities?.[0]
  const handle = identity ? `${PROVIDER_NAMES[identity.provider] ?? identity.provider} · ${identity.value}` : ''
  $('accountName').textContent = account.displayName || identity?.value || ''
  $('accountHandle').textContent = account.displayName && identity ? handle : identity ? PROVIDER_NAMES[identity.provider] ?? identity.provider : ''
  const avatar = $<HTMLImageElement>('avatar')
  const src = account.avatarUrl && /^https:\/\//.test(account.avatarUrl) ? account.avatarUrl : ''
  avatar.hidden = !src
  if (src && avatar.getAttribute('src') !== src) avatar.src = src
  $('account').setAttribute('aria-label', text('accounts.account'))
}

function renderSpaces() {
  const list = $('spaces')
  list.replaceChildren()
  for (const space of me?.spaces ?? []) {
    const item = document.createElement('li'),
      link = document.createElement('a'),
      label = document.createElement('span'),
      name = document.createElement('span'),
      host = document.createElement('span'),
      open = document.createElement('span')
    link.className = 'accounts-space'
    link.href = `/api/spaces/${encodeURIComponent(space.slug)}/enter`
    link.setAttribute('aria-label', text('accounts.spaces.openLabel', { name: space.slug }))
    label.className = 'accounts-space-text'
    name.className = 'accounts-space-name'
    name.textContent = space.slug
    host.className = 'accounts-space-host'
    host.textContent = hostOf(space.url)
    label.append(name, host)
    link.append(label)
    if (STATES[space.state]) {
      const badge = document.createElement('span')
      badge.className = 'accounts-badge'
      badge.textContent = text(STATES[space.state])
      link.append(badge)
    }
    open.className = 'accounts-open'
    open.textContent = text('accounts.spaces.open')
    open.insertAdjacentHTML(
      'beforeend',
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12h15m-6-6 6 6-6 6"/></svg>',
    )
    link.append(open)
    item.append(link)
    list.append(item)
  }
}

function renderPending(application: Application | null | undefined, heading: boolean) {
  const card = $('pending')
  card.hidden = !application
  if (!application) return
  $('pendingHeading').hidden = !heading
  $('pendingHeading').textContent = text('accounts.pending.heading')
  if (heading) card.setAttribute('aria-labelledby', 'pendingHeading')
  else card.setAttribute('aria-labelledby', 'title')
  $('pendingAddress').textContent = spaceUrl(application.slug) ?? application.slug
  $('pendingNote').textContent = application.note ?? ''
  $('pendingNote').hidden = $('pendingNoteLabel').hidden = !application.note
  $('pendingTime').textContent = page.formatDateTime(application.createdAt)
}

function renderApplyForm() {
  const slug = slugInput.value.trim()
  const url = spaceUrl(slug)
  $('slugAddress').replaceChildren(...(url ? withUrl(text('accounts.apply.address', { url: '{url}' }), url) : [text('accounts.apply.nameHint')]))
  $('applyLabel').textContent = text(applying ? 'accounts.apply.submitting' : 'accounts.apply.submit')
  $('applyError').textContent = applyError ? text(applyError) : ''
  if (applyError && applyError in invalidName) slugInput.setAttribute('aria-invalid', 'true')
  else slugInput.removeAttribute('aria-invalid')
}
// Errors that concern the name rather than the note or the service.
const invalidName: Partial<Record<PlainKey, true>> = {
  'accounts.error.invalidSlug': true,
  'accounts.error.reservedSlug': true,
  'accounts.error.slugTaken': true,
}

function render() {
  document.title = text('accounts.title')
  for (const [id, key] of staticText) $(id).textContent = text(key)
  $('language').setAttribute('aria-label', text('language.title'))
  $<HTMLSelectElement>('language').value = page.preference()
  document.body.dataset.view = view
  const panel = document.querySelector('.login-panel')!
  if (view === 'loading') panel.setAttribute('aria-busy', 'true')
  else panel.removeAttribute('aria-busy')
  $('loading').hidden = view !== 'loading'
  $('retry').hidden = view !== 'failed'
  // Signed out, the page explains the product before asking for an account.
  for (const id of ['eyebrow', 'intro', 'signin', 'links']) $(id).hidden = view !== 'signedOut'
  const site = page.locale() === 'zh-CN' ? 'https://foxwarm.net/zh/' : 'https://foxwarm.net/'
  $<HTMLAnchorElement>('helpLink').href = `${site}docs/cloud/`
  $<HTMLAnchorElement>('selfHostLink').href = site
  $('spaces').hidden = view !== 'spaces'
  $('apply').hidden = view !== 'apply'
  renderAccount()
  if (!me || view === 'signedOut' || view === 'failed' || view === 'loading') $('account').hidden = true

  const titles: Record<View, PlainKey | null> = {
    loading: null,
    failed: 'accounts.title',
    signedOut: 'accounts.landing.title',
    spaces: 'accounts.spaces.title',
    pending: 'accounts.pending.title',
    apply: 'accounts.apply.title',
  }
  const leads: Partial<Record<View, PlainKey>> = {
    signedOut: 'accounts.landing.lead',
    pending: 'accounts.pending.lead',
    apply: 'accounts.apply.lead',
  }
  const title = titles[view]
  $('title').textContent = title ? text(title) : ''
  $('lead').textContent = leads[view] ? text(leads[view]!) : ''

  // Notices stack: a page error, the not-a-member hint and a rejected application can all apply.
  const rejected = view === 'apply' && me?.application?.state === 'rejected' ? me.application : null
  const lines: Array<Array<string | Node>> = []
  if (pageError) lines.push([text(pageError)])
  if (entryError === 'not_a_member' && view !== 'loading') lines.push([text('accounts.notMember')])
  if (entryError === 'github_connection_signin_required' && view === 'signedOut') lines.push([text('accounts.githubConnectionSignIn')])
  if (entryError === 'connection_signin_required' && view === 'signedOut') lines.push([text('accounts.connectionSignIn')])
  if (entryError === 'connection_failed' && view !== 'loading') lines.push([text('accounts.connectionFailed')])
  if (rejected) lines.push(withUrl(text('accounts.rejected', { url: '{url}' }), spaceUrl(rejected.slug) ?? rejected.slug))
  $('notice').replaceChildren(...lines.map((parts) => {
    const line = document.createElement('span')
    line.className = 'accounts-notice-line'
    line.append(...parts)
    return line
  }))

  renderSpaces()
  const application = me?.application?.state === 'pending' ? me.application : null
  renderPending(view === 'pending' || view === 'spaces' ? application : null, view === 'spaces')
  renderApplyForm()
}

function show(next: View) {
  view = next
  render()
}

async function load() {
  pageError = null
  show('loading')
  try {
    const response = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' })
    if (response.status === 401) {
      me = null
      show('signedOut')
      return
    }
    if (!response.ok) throw new Error(String(response.status))
    me = (await response.json()) as Me
    me.spaces = Array.isArray(me.spaces) ? me.spaces : []
    const application = me.application
    if (me.spaces.length) show('spaces')
    else if (application?.state === 'pending') show('pending')
    else {
      // A rejected application starts the form from the name that was asked for.
      if (application?.state === 'rejected' && !slugInput.value) slugInput.value = application.slug
      show('apply')
    }
  } catch {
    me = null
    pageError = 'accounts.loadFailed'
    show('failed')
  }
}

function forgetError() {
  if (!entryError) return
  entryError = null
  try {
    history.replaceState(null, '', '/')
  } catch {
    /* History may be restricted. */
  }
}

$('signout').onclick = async () => {
  const button = $<HTMLButtonElement>('signout')
  if (applying) return
  button.disabled = true
  // An application can't start while signing out, nor its answer redraw the account afterwards.
  $<HTMLButtonElement>('applySubmit').disabled = true
  try {
    const response = await fetch('/api/signout', { method: 'POST', credentials: 'same-origin', cache: 'no-store' })
    if (!response.ok) throw new Error(String(response.status))
    forgetError()
    me = null
    slugInput.value = noteInput.value = ''
    applyError = null
    show('signedOut')
  } catch {
    pageError = 'accounts.error.signOutFailed'
    render()
    pageError = null
  } finally {
    button.disabled = false
    $<HTMLButtonElement>('applySubmit').disabled = false
  }
}

$('retry').onclick = () => void load()

slugInput.oninput = () => {
  if (applyError && applyError in invalidName) applyError = null
  renderApplyForm()
}
noteInput.oninput = () => {
  if (applyError === 'accounts.error.invalidNote') applyError = null
  renderApplyForm()
}

$('apply').onsubmit = async (event) => {
  event.preventDefault()
  if (applying || $<HTMLButtonElement>('signout').disabled) return
  const slug = slugInput.value.trim().toLowerCase()
  slugInput.value = slug
  if (!SLUG.test(slug)) {
    applyError = 'accounts.error.invalidSlug'
    renderApplyForm()
    slugInput.focus()
    return
  }
  applying = true
  applyError = null
  document.body.dataset.state = 'pending'
  // Sign-out waits for the application and the reread that follows it.
  $<HTMLButtonElement>('applySubmit').disabled = $<HTMLButtonElement>('signout').disabled = true
  slugInput.readOnly = noteInput.readOnly = true
  renderApplyForm()
  try {
    const note = noteInput.value.trim()
    const response = await fetch('/api/applications', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(note ? { slug, note } : { slug }),
    })
    const result = await response.json().catch(() => ({}))
    if (response.ok || result?.code === 'application_pending' || response.status === 401) {
      // Submitted, already pending elsewhere, or signed out meanwhile: show the current state.
      forgetError()
      noteInput.value = ''
      await load()
      return
    }
    applyError = APPLY_ERRORS[result?.code] ?? 'accounts.error.submitFailed'
  } catch {
    applyError = 'accounts.error.connectFailed'
  } finally {
    applying = false
    delete document.body.dataset.state
    $<HTMLButtonElement>('applySubmit').disabled = $<HTMLButtonElement>('signout').disabled = false
    slugInput.readOnly = noteInput.readOnly = false
    renderApplyForm()
  }
  if (applyError && applyError in invalidName) slugInput.focus()
}

// Language: the browser-local choice, then the browser language, then English.
$<HTMLSelectElement>('language').onchange = () => {
  page.setPreference(parseLocalePreference($<HTMLSelectElement>('language').value))
  render()
}
window.addEventListener('storage', (event) => {
  if (event.key !== null && event.key !== LOCALE_STORAGE_KEY) return
  page.refresh(true)
  render()
})
window.addEventListener('languagechange', () => {
  if (page.preference() !== 'auto') return
  page.refresh()
  render()
})

// The fox draws itself in with the same timing as the sign-in page; delays are set from script
// because the page's policy allows no inline styles.
for (const path of document.querySelectorAll<SVGElement>('[data-fox-delay]')) path.style.setProperty('--fw-fox-delay', `${path.dataset.foxDelay}ms`)
// The Cloud's front door always wears the Foxwarm brand theme, light or dark with the system.
wearBrandTheme()
page.refresh()
render()
void load()
