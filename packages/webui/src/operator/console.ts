// Operator console: the static page served at the operator origin. The build bundles this file
// with its catalogs into operator/console.js (build/operatorConsole.ts); there is no React here.
import { text, formatDateTime, formatUsd, consoleLocale, consolePreference, setConsolePreference, refreshConsoleLocale, LOCALE_STORAGE_KEY, type PlainKey } from './text'
import { copyTextToClipboard } from '../clipboard'
import { parseLocalePreference } from '../i18n/locale'

type Amount = number | string
type Platform = { budgetUsd: Amount; spentUsd: Amount; periodStart: string; periodEnd: string } | null
type Tenant = {
  slug: string
  state: string
  profile?: string
  primaryHostname?: string
  customDomains?: Array<{ hostname: string; status: string }>
  limits?: Record<string, Amount>
  journal?: { enabled?: boolean; retentionDays?: number | null }
  platform?: Platform
}
type Sample = {
  slug: string
  tenantId: number
  epoch: Amount
  owner?: string | null
  requestedAction?: 'move' | 'release' | null
  drainingSince?: string | null
  hot?: number | null
  busy?: number | null
  providerProblems?: Record<string, string> | null
}
type Replica = { id: string; role: string; version: string; draining: boolean; heartbeatAt: string; heldGrants: number }
type Quotas = Record<QuotaKey, Amount>
type QuotaKey = 'nodes' | 'execs' | 'lifecycleActionsPerHour' | 'ports'
type Applicant = { id: string; displayName?: string | null; identities?: Array<{ provider: string; value: string }> | null }
type Application = {
  id: string
  account: Applicant | null
  slug: string
  note?: string
  state: 'pending' | 'approved' | 'rejected'
  createdAt: string
  decidedAt?: string | null
  tenantId?: number | null
}
type Defaults = { tenantUrl?: string; limits?: Record<string, Amount>; grants?: Record<string, Partial<Quotas>>; defaultWeeklyBudgetUsd?: Amount | null }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const input = (id: string) => $<HTMLInputElement>(id)
const SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
const DECIMAL = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/
const COUNT = /^(0|[1-9][0-9]*)$/
const BUDGET = 'platformWeeklyUsd'

// Each limit's caption, and an optional hint under the field.
const limits: Array<[string, PlainKey, PlainKey?]> = [
  ['busyTurns', 'operator.limit.busyTurns'],
  ['requestsPerSecond', 'operator.limit.requestsPerSecond'],
  ['uploadBytes', 'operator.limit.uploadBytes'],
  ['requestBurst', 'operator.limit.requestBurst'],
  ['hotOwnerBytes', 'operator.limit.hotOwnerBytes'],
  ['toolScriptRuns', 'operator.limit.toolScriptRuns'],
  ['webSockets', 'operator.limit.webSockets'],
  ['dbStatements', 'operator.limit.dbStatements'],
  ['blobBytes', 'operator.limit.blobBytes'],
  ['agentStoreBytes', 'operator.limit.agentStoreBytes'],
  ['agentStoreFiles', 'operator.limit.agentStoreFiles'],
  ['agentFileBytes', 'operator.limit.agentFileBytes'],
  ['agentImportBytes', 'operator.limit.agentImportBytes', 'operator.limit.agentImportBytesHint'],
  ['residentNodes', 'operator.limit.residentNodes'],
  ['nodeExecs', 'operator.limit.nodeExecs'],
  ['mcpServers', 'operator.limit.mcpServers'],
  ['channels', 'operator.limit.channels'],
  ['accessIdentities', 'operator.limit.accessIdentities'],
  ['webhooks', 'operator.limit.webhooks'],
]
const quotaFields: Array<[QuotaKey, PlainKey]> = [
  ['nodes', 'operator.grants.nodes'],
  ['execs', 'operator.grants.execs'],
  ['lifecycleActionsPerHour', 'operator.grants.lifecycle'],
  ['ports', 'operator.grants.ports'],
]
const providerReasons: Record<string, PlainKey> = {
  'tenancy-mismatch': 'operator.provider.tenancyMismatch',
  'describe-failed': 'operator.provider.describeFailed',
  'parent-not-granted': 'operator.provider.parentNotGranted',
}
const applicationStates: Record<string, PlainKey> = {
  pending: 'operator.applications.pending',
  approved: 'operator.applications.approved',
  rejected: 'operator.applications.rejected',
}
const providerNames: Record<string, string> = { github: 'GitHub', google: 'Google' }
const tenantStates: Record<string, PlainKey> = {
  active: 'operator.state.active',
  suspended: 'operator.state.suspended',
  deleting: 'operator.state.deleting',
  importing: 'operator.state.importing',
}

// Elements whose whole text comes from one message.
const staticText: Array<[string, PlainKey]> = [
  ['wordmark', 'operator.wordmark'],
  ['languageAuto', 'language.followBrowser'],
  ['signout', 'operator.signOut'],
  ['signinEyebrow', 'operator.signin.eyebrow'],
  ['signinTitle', 'operator.signin.title'],
  ['tokenLabel', 'operator.signin.token'],
  ['signinSubmit', 'operator.signin.submit'],
  ['overviewEyebrow', 'operator.overview.eyebrow'],
  ['overviewTitle', 'operator.overview.title'],
  ['newTenant', 'operator.create.open'],
  ['refresh', 'operator.refresh'],
  ['showTenants', 'operator.tenants'],
  ['showReplicas', 'operator.replicas'],
  ['showApplications', 'operator.applications'],
  ['colApplicant', 'operator.applications.account'],
  ['colRequested', 'operator.applications.slug'],
  ['colNote', 'operator.applications.note'],
  ['colSubmitted', 'operator.applications.submitted'],
  ['colApplicationState', 'operator.applications.state'],
  ['colDecision', 'operator.applications.decision'],
  ['colTenant', 'operator.tenants.tenant'],
  ['colState', 'operator.tenants.state'],
  ['colOwner', 'operator.tenants.owner'],
  ['colHot', 'operator.tenants.hot'],
  ['colBusy', 'operator.tenants.busy'],
  ['colSpend', 'operator.tenants.spend'],
  ['colReplica', 'operator.replicas.replica'],
  ['colRole', 'operator.replicas.role'],
  ['colVersion', 'operator.replicas.version'],
  ['colDraining', 'operator.replicas.draining'],
  ['colHeartbeat', 'operator.replicas.heartbeat'],
  ['colLeases', 'operator.replicas.leases'],
  ['colAction', 'operator.replicas.action'],
  ['detailEyebrow', 'operator.detail.eyebrow'],
  ['domainsHeading', 'operator.detail.domains'],
  ['platformHeading', 'operator.platform.title'],
  ['budgetLabel', 'operator.platform.budget'],
  ['budgetHint', 'operator.platform.budgetHint'],
  ['limitsHeading', 'operator.limits.title'],
  ['limitsHint', 'operator.limits.hint'],
  ['moreLimitsSummary', 'operator.limits.more'],
  ['journalHeading', 'operator.journal.title'],
  ['recordingLabel', 'operator.journal.recording'],
  ['recordingDefault', 'operator.journal.deploymentDefault'],
  ['recordingOn', 'operator.journal.on'],
  ['recordingOff', 'operator.journal.off'],
  ['retentionLabel', 'operator.journal.retention'],
  ['retentionDefault', 'operator.journal.deploymentDefault'],
  ['retentionDays', 'operator.journal.keepDays'],
  ['retentionUnlimited', 'operator.journal.keepForever'],
  ['daysText', 'operator.journal.days'],
  ['save', 'operator.settings.save'],
  ['grantsHeading', 'operator.grants.title'],
  ['grantsHint', 'operator.grants.hint'],
  ['addGrantSummary', 'operator.grants.add'],
  ['grantProviderLabel', 'operator.grants.provider'],
  ['grantAdd', 'operator.grants.addSubmit'],
  ['placementHeading', 'operator.placement.title'],
  ['moveTenant', 'operator.placement.move'],
  ['releaseTenant', 'operator.placement.release'],
  ['accessHeading', 'operator.access.title'],
  ['accessHint', 'operator.access.hint'],
  ['rotate', 'operator.access.rotate'],
  ['deleteHeading', 'operator.delete.title'],
  ['delete', 'operator.delete.open'],
  ['createTitle', 'operator.create.title'],
  ['slugLabel', 'operator.create.slug'],
  ['slugHint', 'operator.create.slugHint'],
  ['slugAddressLabel', 'operator.create.address'],
  ['createSubmit', 'operator.create.submit'],
  ['createCancel', 'operator.cancel'],
  ['issuedUrlLabel', 'operator.token.url'],
  ['issuedTokenLabel', 'operator.token.setupToken'],
  ['tokenNote', 'operator.token.note'],
  ['tokenDone', 'operator.token.done'],
  ['deleteConfirmLabel', 'operator.delete.typeSlug'],
  ['deleteSubmit', 'operator.delete.submit'],
  ['deleteCancel', 'operator.cancel'],
]

class ConsoleError extends Error {
  constructor(
    readonly render: () => string,
    readonly status?: number,
  ) {
    super(render())
  }
}
const fail = (render: () => string): never => {
  throw new ConsoleError(render)
}

let bearer = '',
  session = new AbortController(),
  tenants: Tenant[] = [],
  replicas: Replica[] = [],
  // Null when the operator has no application review (an older operator or accounts disabled).
  applications: Application[] | null = null,
  selected: Tenant | null = null,
  pending = false,
  defaults: Defaults | null | undefined,
  placementBySlug = new Map<string, Sample>(),
  grants: { slug: string; values: Record<string, Quotas> } | null = null,
  grantRequest = 0,
  noticeText: (() => string) | null = null,
  issued: { title: () => string } | null = null

const limitInputs = new Map<string, HTMLInputElement>()
const limitLabels: Array<[HTMLElement, PlainKey]> = []
for (const [index, [key, name, hint]] of limits.entries()) {
  const label = document.createElement('label'),
    caption = document.createElement('span'),
    field = document.createElement('input')
  label.append(caption, field)
  field.inputMode = 'numeric'
  field.pattern = '[0-9]+'
  field.dataset.limit = key
  if (hint) {
    const note = document.createElement('span')
    note.className = 'muted'
    note.id = `limitHint-${key}`
    field.setAttribute('aria-describedby', note.id)
    label.append(note)
    limitLabels.push([note, hint])
  }
  limitInputs.set(key, field)
  limitLabels.push([caption, name])
  $(index < 3 ? 'limits' : 'moreLimits').append(label)
}
const quotaInputs = (container: HTMLElement, values?: Partial<Quotas>) => {
  const fields = new Map<QuotaKey, HTMLInputElement>()
  container.replaceChildren()
  for (const [key, name] of quotaFields) {
    const label = document.createElement('label'),
      caption = document.createElement('span'),
      field = document.createElement('input')
    caption.textContent = text(name)
    field.inputMode = 'numeric'
    field.pattern = '[0-9]*'
    field.dataset.quota = key
    field.value = values?.[key] === undefined ? '' : String(values[key])
    label.append(caption, field)
    container.append(label)
    fields.set(key, field)
  }
  return fields
}
let addGrantInputs = quotaInputs($('grantQuotas'))

function notice(message: string | (() => string) | null) {
  noticeText = typeof message === 'string' ? () => message : message
  $('notice').textContent = noticeText?.() ?? ''
}

function renderStatic() {
  document.title = text('operator.title')
  for (const [id, key] of staticText) $(id).textContent = text(key)
  for (const [caption, key] of limitLabels) caption.textContent = text(key)
  for (const field of limitInputs.values()) field.placeholder = text('operator.limits.default')
  $('language').setAttribute('aria-label', text('language.title'))
  $('overviewNav').setAttribute('aria-label', text('operator.overview.title'))
  addGrantInputs.forEach((field, key) => {
    field.previousElementSibling!.textContent = text(quotaFields.find(([name]) => name === key)![1])
    field.placeholder = text('operator.grants.default')
  })
  $<HTMLSelectElement>('language').value = consolePreference()
}

function render() {
  renderStatic()
  if (noticeText) $('notice').textContent = noticeText()
  if (bearer) renderLists()
  if (selected) showTenant(selected, false)
  renderDialogs()
}

function signOut() {
  session.abort()
  session = new AbortController()
  bearer = ''
  selected = null
  tenants = []
  replicas = []
  applications = null
  grants = null
  defaults = undefined
  $('tenantRows').replaceChildren()
  $('replicaRows').replaceChildren()
  $('applicationRows').replaceChildren()
  $('showApplications').hidden = true
  $('grants').replaceChildren()
  $<HTMLFormElement>('settings').reset()
  input('token').value = ''
  $('name').textContent = ''
  $('identity').textContent = ''
  $('domains').replaceChildren()
  $('providerStatus').textContent = ''
  $('leaseStatus').textContent = ''
  $('platformUsage').textContent = ''
  placementBySlug.clear()
  for (const id of ['createDialog', 'tokenDialog', 'deleteDialog']) $<HTMLDialogElement>(id).close()
  clearIssued()
  $('detail').hidden = $('workspace').hidden = $('signout').hidden = true
  $('signin').hidden = false
  input('token').focus()
  notice(null)
}

async function api<T = any>(path: string, method = 'GET', body?: string): Promise<T> {
  // Same-origin credentials let an SSO gateway in front of the operator see its own
  // session cookie. The operator authenticates only the bearer and sets no cookies.
  const response = await fetch(`./operator/v1/${path}`, {
    method,
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: session.signal,
    headers: { Authorization: `Bearer ${bearer}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body,
  })
  const raw = await response.text()
  if (!response.ok) {
    if (response.status === 401) signOut()
    let error: string | undefined
    try {
      error = JSON.parse(raw).error
    } catch {
      /* A proxy may return plain text. */
    }
    const status = response.status
    // Error text from the operator is shown as received.
    throw new ConsoleError(error ? () => error! : () => text('operator.error.request', { status }), status)
  }
  // Show exact stored integers and decimals when the browser exposes their original JSON tokens.
  return JSON.parse(raw, (_key, value, context?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source ? context.source : value,
  )
}

function cell(row: HTMLTableRowElement, value: unknown) {
  const td = row.insertCell()
  if (value instanceof Node) td.append(value)
  else td.textContent = value == null ? '—' : String(value)
  return td
}

const stateText = (state: string) => (tenantStates[state] ? text(tenantStates[state]) : state)
const amount = (value: Amount) => Number(value)
/** The URL a slug gets from the deployment template, when the operator publishes it. */
function tenantUrl(slug: string): string | null {
  if (!defaults?.tenantUrl || !SLUG.test(slug)) return null
  try {
    return new URL(defaults.tenantUrl.split('{slug}').join(slug)).href
  } catch {
    return null
  }
}

function spendText(platform: Platform | undefined) {
  if (!platform) return null
  return text('operator.tenants.spendValue', { spent: formatUsd(amount(platform.spentUsd)), budget: formatUsd(amount(platform.budgetUsd)) })
}

function updateRetention() {
  const days = $<HTMLSelectElement>('retentionMode').value === 'days'
  $('daysLabel').hidden = !days
  input('retention').disabled = !days
  input('retention').required = days
}
$('retentionMode').onchange = updateRetention

function showTenant(tenant: Tenant | null | undefined, fill = true) {
  selected = tenant ?? null
  $('detail').hidden = !tenant || $('tenants').hidden
  if (!tenant) return
  $('name').textContent = tenant.slug
  $('identity').textContent = [tenant.primaryHostname, tenant.profile, stateText(tenant.state)].filter(Boolean).join(' · ')
  const domains = tenant.customDomains ?? []
  $('domainsSection').hidden = !domains.length
  $('domains').replaceChildren(
    ...domains.map(({ hostname, status }) => {
      const item = document.createElement('li')
      item.textContent = `${hostname} · ${text(status === 'pending' ? 'operator.domain.pending' : 'operator.domain.active')}`
      return item
    }),
  )
  const sample = placementBySlug.get(tenant.slug)
  const active = tenant.state === 'active'
  $('placementActions').hidden = !active
  const pendingAction =
    sample?.requestedAction === 'move'
      ? text('operator.placement.moveRequested')
      : sample?.requestedAction === 'release'
        ? text('operator.placement.releaseRequested')
        : ''
  const owner = sample?.owner ? text('operator.placement.owner', { owner: sample.owner }) : text('operator.placement.noOwner')
  $('leaseStatus').textContent = [owner, pendingAction, sample?.drainingSince && sample.owner ? text('operator.placement.draining') : '']
    .filter(Boolean)
    .join('\n')
  const epoch = sample?.epoch
  const exactEpoch = Number.isSafeInteger(epoch) || (typeof epoch === 'string' && /^[1-9][0-9]*$/.test(epoch))
  const canRequest = active && !!sample?.owner && sample.tenantId > 0 && exactEpoch && !sample.requestedAction && !sample.drainingSince
  input('moveTenant').disabled = input('releaseTenant').disabled = !canRequest
  const problems = sample?.providerProblems
  const status = $('providerStatus')
  status.replaceChildren()
  if (problems == null) status.textContent = text('operator.provider.noReport')
  else if (!Object.keys(problems).length) status.textContent = text('operator.provider.healthy')
  else {
    const list = document.createElement('ul')
    for (const [id, code] of Object.entries(problems)) {
      const item = document.createElement('li')
      item.textContent = `${id}: ${providerReasons[code] ? text(providerReasons[code]) : code}`
      list.append(item)
    }
    status.append(text('operator.provider.issues'), list)
  }

  const platform = tenant.platform
  $('platformFields').hidden = !platform
  if (platform) {
    const budget = amount(platform.budgetUsd)
    $('platformUsage').textContent =
      budget === 0
        ? text('operator.platform.off')
        : text('operator.platform.usage', {
            spent: formatUsd(amount(platform.spentUsd)),
            budget: formatUsd(budget),
            time: formatDateTime(platform.periodEnd, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
          })
  }
  const fallback = defaults?.limits?.[BUDGET] ?? defaults?.defaultWeeklyBudgetUsd
  input('budget').placeholder =
    fallback == null ? text('operator.limits.default') : text('operator.platform.defaultBudget', { amount: formatUsd(amount(fallback)) })

  const action = $('stateAction')
  action.hidden = !['active', 'suspended'].includes(tenant.state)
  action.textContent = text(tenant.state === 'active' ? 'operator.state.suspend' : 'operator.state.resume')
  const deleting = tenant.state === 'deleting'
  $<HTMLFieldSetElement>('fields').disabled = input('save').disabled = deleting
  $('grantsSection').hidden = deleting
  input('rotate').disabled = !active
  // The operator deletes only suspended tenants; an active one must be suspended first.
  input('delete').disabled = tenant.state !== 'suspended'
  $('deleteHint').textContent = text(active ? 'operator.delete.suspendFirst' : 'operator.delete.hint')
  renderGrants(false)
  if (!fill) return
  for (const [key, field] of limitInputs) field.value = String(tenant.limits?.[key] ?? '')
  input('budget').value = String(tenant.limits?.[BUDGET] ?? '')
  $<HTMLSelectElement>('recording').value = String(tenant.journal?.enabled ?? '')
  input('retention').value = String(tenant.journal?.retentionDays ?? '')
  $<HTMLSelectElement>('retentionMode').value =
    tenant.journal?.retentionDays === null ? 'unlimited' : tenant.journal?.retentionDays !== undefined ? 'days' : 'default'
  updateRetention()
}

function selectTenant(tenant: Tenant) {
  if (pending) return
  if (selected?.slug !== tenant.slug) grants = null
  showTenant(tenant)
  void loadGrants(tenant.slug)
  $('detail').scrollIntoView({ block: 'nearest' })
}

function renderLists() {
  $('tenantRows').replaceChildren()
  $('replicaRows').replaceChildren()
  // Without platform models no tenant has a platform projection, and the column stays hidden.
  const spend = tenants.some((tenant) => tenant.platform)
  $('colSpend').hidden = !spend
  for (const tenant of tenants) {
    const row = $<HTMLTableSectionElement>('tenantRows').insertRow(),
      button = document.createElement('button'),
      sample = placementBySlug.get(tenant.slug)
    button.textContent = tenant.slug
    button.onclick = () => selectTenant(tenant)
    for (const value of [button, stateText(tenant.state), sample?.owner, sample?.hot, sample?.busy]) cell(row, value)
    cell(row, spendText(tenant.platform)).hidden = !spend
  }
  for (const replica of replicas) {
    const row = $<HTMLTableSectionElement>('replicaRows').insertRow()
    const drain = document.createElement('button')
    drain.textContent = text('operator.replicas.drain')
    drain.disabled = replica.draining
    drain.onclick = () =>
      perform(async () => {
        if (!confirm(text('operator.replicas.drainConfirm', { replica: replica.id }))) return
        await api('replicas/drain', 'POST', JSON.stringify({ boot: replica.id }))
        await refresh()
        notice(() => text('operator.replicas.drainRequested'))
      })
    for (const value of [
      replica.id,
      replica.role,
      replica.version,
      text(replica.draining ? 'operator.yes' : 'operator.no'),
      formatDateTime(replica.heartbeatAt, { dateStyle: 'short', timeStyle: 'medium' }),
      replica.heldGrants,
      drain,
    ])
      cell(row, value)
  }
  renderApplications()
  for (const [tbody, empty, columns] of [
    ['tenantRows', text('operator.tenants.none'), spend ? 6 : 5],
    ['replicaRows', text('operator.replicas.none'), 7],
    ['applicationRows', text('operator.applications.none'), 6],
  ] as const)
    if (!$<HTMLTableSectionElement>(tbody).rows.length) {
      const td = $<HTMLTableSectionElement>(tbody).insertRow().insertCell()
      td.colSpan = columns
      td.textContent = empty
    }
}

const applicantName = (account: Applicant | null) => account?.displayName || account?.identities?.[0]?.value || account?.id || '—'
const applicantIdentity = (account: Applicant | null) =>
  (account?.identities ?? []).map(({ provider, value }) => `${providerNames[provider] ?? provider} · ${value}`).join(', ')

/** Applications for a space, pending first (the API's order), with their decisions. */
function renderApplications() {
  const body = $<HTMLTableSectionElement>('applicationRows')
  body.replaceChildren()
  $('showApplications').hidden = applications === null
  for (const application of applications ?? []) {
    const row = body.insertRow(),
      account = document.createElement('div'),
      name = document.createElement('strong'),
      identity = document.createElement('span')
    row.dataset.application = application.id
    account.className = 'account'
    name.textContent = applicantName(application.account)
    identity.textContent = applicantIdentity(application.account)
    account.append(name, identity)
    cell(row, account)
    const address = tenantUrl(application.slug)
    cell(row, address ? new URL(address).host : application.slug)
    cell(row, application.note || null)
    cell(row, formatDateTime(application.createdAt))
    const state = applicationStates[application.state] ? text(applicationStates[application.state]) : application.state
    cell(row, state)
    // A decided row shows when, in the submitted column's format; a pending one the actions.
    if (application.state !== 'pending') {
      cell(row, application.decidedAt ? formatDateTime(application.decidedAt) : null)
      continue
    }
    const buttons = document.createElement('div'),
      approve = document.createElement('button'),
      reject = document.createElement('button')
    buttons.className = 'row-buttons'
    approve.className = 'primary'
    approve.textContent = text('operator.applications.approve')
    approve.setAttribute('aria-label', text('operator.applications.approveLabel', { slug: application.slug }))
    reject.textContent = text('operator.applications.reject')
    reject.setAttribute('aria-label', text('operator.applications.rejectLabel', { slug: application.slug }))
    approve.onclick = () => decide(application, true)
    reject.onclick = () => decide(application, false)
    buttons.append(approve, reject)
    cell(row, buttons)
  }
}

function decide(application: Application, approve: boolean) {
  perform(async () => {
    const slug = application.slug,
      account = applicantName(application.account)
    if (!confirm(text(approve ? 'operator.applications.approveConfirm' : 'operator.applications.rejectConfirm', { slug, account }))) return
    try {
      await api(`applications/${encodeURIComponent(application.id)}/${approve ? 'approve' : 'reject'}`, 'POST')
    } catch (error) {
      // A refusal (decided elsewhere, name taken meanwhile) shows the list as it is now, then the error.
      if (error instanceof ConsoleError && error.status !== 401) await refresh().catch(() => {})
      throw error
    }
    await refresh()
    notice(() => text(approve ? 'operator.applications.approvedNotice' : 'operator.applications.rejectedNotice', { slug }))
  })
}

async function refresh() {
  const [list, placement] = await Promise.all([api<Tenant[]>('tenants'), api<{ tenants: Sample[]; replicas: Replica[] }>('placement')])
  // An operator without application review (404) leaves the view out.
  applications = await api<Application[]>('applications').catch((error) => {
    if (error instanceof ConsoleError && error.status === 404) return null
    throw error
  })
  // Deployment configuration changes only with a restart, so it is read once per sign-in. An
  // operator without this route leaves the address preview out; creation returns the address.
  if (defaults === undefined)
    defaults = await api<Defaults>('defaults').catch((error) => {
      if (error instanceof ConsoleError && error.status === 404) return null
      // Another refusal leaves it unread until the next refresh; only the sign-in check is fatal.
      if (error instanceof ConsoleError && error.status !== 401) return undefined
      throw error
    })
  tenants = list
  replicas = placement.replicas
  placementBySlug = new Map(placement.tenants.map((sample) => [sample.slug, sample]))
  renderLists()
  const current = tenants.find((tenant) => tenant.slug === selected?.slug)
  if (!current) grants = null
  showTenant(current)
  if (current) void loadGrants(current.slug)
}

async function perform(action: () => Promise<void>) {
  if (pending) return
  pending = true
  notice(null)
  const signal = session.signal
  try {
    await action()
  } catch (error) {
    if (!signal.aborted || (error as Error).name !== 'AbortError')
      notice(error instanceof ConsoleError ? error.render : (error as Error).message)
  } finally {
    pending = false
  }
}

// Provider grants ------------------------------------------------------------------------------

async function loadGrants(slug: string) {
  const request = ++grantRequest
  try {
    const values = await api<Record<string, Quotas>>(`tenants/${encodeURIComponent(slug)}/provider-grants`)
    if (request !== grantRequest || selected?.slug !== slug) return
    grants = { slug, values }
    renderGrants(true)
  } catch (error) {
    if (request !== grantRequest || (error as Error).name === 'AbortError') return
    notice(error instanceof ConsoleError ? error.render : (error as Error).message)
  }
}

function quotaBody(fields: Map<QuotaKey, HTMLInputElement>) {
  const values: string[] = []
  for (const [key, field] of fields) {
    const value = field.value.trim()
    if (!value) continue // The server applies the default for an omitted quota.
    if (!COUNT.test(value)) fail(() => text('operator.error.quota'))
    values.push(`${JSON.stringify(key)}:${value}`)
  }
  return `{${values.join(',')}}`
}

/** Rebuilds the grant rows. Without `reset`, values being edited survive (a language switch). */
function renderGrants(reset: boolean) {
  const container = $('grants')
  const drafts = new Map<string, Partial<Quotas>>()
  if (!reset)
    for (const row of container.querySelectorAll<HTMLElement>('[data-provider]'))
      drafts.set(row.dataset.provider!, Object.fromEntries([...row.querySelectorAll<HTMLInputElement>('input')].map((field) => [field.dataset.quota, field.value])))
  container.replaceChildren()
  if (!grants || grants.slug !== selected?.slug) return
  const slug = grants.slug
  const entries = Object.entries(grants.values)
  if (!entries.length) {
    const empty = document.createElement('p')
    empty.className = 'muted'
    empty.textContent = text('operator.grants.none')
    container.append(empty)
  }
  for (const [provider, quotas] of entries) {
    const row = document.createElement('form'),
      name = document.createElement('strong'),
      fields = document.createElement('div'),
      buttons = document.createElement('div'),
      save = document.createElement('button'),
      remove = document.createElement('button')
    row.className = 'grant'
    row.dataset.provider = provider
    name.textContent = provider
    fields.className = 'quotas'
    buttons.className = 'row-buttons'
    const inputs = quotaInputs(fields, drafts.get(provider) ?? quotas)
    save.textContent = text('operator.grants.save')
    remove.type = 'button'
    remove.textContent = text('operator.grants.remove')
    remove.setAttribute('aria-label', text('operator.grants.removeLabel', { provider }))
    save.setAttribute('aria-label', text('operator.grants.saveLabel', { provider }))
    buttons.append(save, remove)
    row.append(name, fields, buttons)
    container.append(row)
    row.onsubmit = (event) => {
      event.preventDefault()
      perform(async () => {
        const body = quotaBody(inputs)
        const result = await api<{ changed: boolean }>(`tenants/${encodeURIComponent(slug)}/provider-grants?providerId=${encodeURIComponent(provider)}`, 'PUT', body)
        await loadGrants(slug)
        notice(() => text(result.changed ? 'operator.grants.saved' : 'operator.settings.unchanged'))
      })
    }
    remove.onclick = () =>
      perform(async () => {
        if (!confirm(text('operator.grants.removeConfirm', { provider, slug }))) return
        await api(`tenants/${encodeURIComponent(slug)}/provider-grants?providerId=${encodeURIComponent(provider)}`, 'DELETE')
        await loadGrants(slug)
        notice(() => text('operator.grants.removed'))
      })
  }
}

input('grantProvider').oninput = () => {
  // A Provider with tenant defaults starts from those quotas.
  const preset = defaults?.grants?.[input('grantProvider').value.trim()]
  for (const [key, field] of addGrantInputs) field.value = preset?.[key] === undefined ? '' : String(preset[key])
}
$('grantForm').onsubmit = (event) => {
  event.preventDefault()
  perform(async () => {
    const tenant = selected!,
      provider = input('grantProvider').value.trim()
    if (!provider) return
    const body = quotaBody(addGrantInputs)
    await api(`tenants/${encodeURIComponent(tenant.slug)}/provider-grants?providerId=${encodeURIComponent(provider)}`, 'PUT', body)
    input('grantProvider').value = ''
    addGrantInputs = quotaInputs($('grantQuotas'))
    renderStatic()
    $<HTMLDetailsElement>('addGrant').open = false
    await loadGrants(tenant.slug)
    notice(() => text('operator.grants.saved'))
  })
}

// Settings ---------------------------------------------------------------------------------------

$('settings').onsubmit = (event) => {
  event.preventDefault()
  perform(async () => {
    const tenant = selected!,
      changed: string[] = [],
      values: string[] = []
    // Keep number literals as strings until writing the request so file-size limits are not rounded.
    let limitChanged = false
    for (const [key, field] of limitInputs) {
      const value = field.value.trim(),
        stored = tenant.limits?.[key]
      if (value !== String(stored ?? '')) limitChanged = true
      if (value) {
        if (!/^[1-9][0-9]*$/.test(value)) fail(() => text('operator.error.limits'))
        values.push(`${JSON.stringify(key)}:${value}`)
      }
    }
    const budget = input('budget').value.trim()
    if (budget !== String(tenant.limits?.[BUDGET] ?? '')) limitChanged = true
    if (budget) {
      if (!DECIMAL.test(budget)) fail(() => text('operator.error.budget'))
      values.push(`${JSON.stringify(BUDGET)}:${budget}`)
    }
    if (limitChanged) {
      const stored = Object.entries(tenant.limits ?? {})
      if (stored.some(([key, value]) => (key === BUDGET ? false : !limitInputs.has(key) || (typeof value === 'number' && !Number.isSafeInteger(value)))))
        fail(() => text('operator.error.unknownLimits'))
      changed.push(`"limits":{${values.join(',')}}`)
    }
    const journal: Record<string, unknown> = { ...(tenant.journal ?? {}) }
    const recording = $<HTMLSelectElement>('recording').value,
      retention = input('retention').value.trim(),
      mode = $<HTMLSelectElement>('retentionMode').value
    if (recording) journal.enabled = recording === 'true'
    else delete journal.enabled
    if (mode === 'unlimited') journal.retentionDays = null
    else if (mode === 'days') journal.retentionDays = Number(retention)
    else delete journal.retentionDays
    if (JSON.stringify(journal) !== JSON.stringify(tenant.journal ?? {})) changed.push(`"journal":${JSON.stringify(journal)}`)
    if (!changed.length) {
      notice(() => text('operator.settings.unchanged'))
      return
    }
    await api(`tenants/${encodeURIComponent(tenant.slug)}`, 'PATCH', `{${changed.join(',')}}`)
    await refresh()
    notice(() => text('operator.settings.saved'))
  })
}

// New tenant, setup tokens and deletion ---------------------------------------------------------

function renderDialogs() {
  const slug = input('slug').value.trim()
  const url = tenantUrl(slug)
  $('slugAddress').hidden = !url
  $('slugAddressValue').textContent = url ?? ''
  input('createSubmit').disabled = !SLUG.test(slug)
  const fallback = defaults?.limits?.[BUDGET] ?? defaults?.defaultWeeklyBudgetUsd
  const providers = Object.keys(defaults?.grants ?? {})
  $('createDefaults').textContent = [
    fallback == null ? '' : text('operator.create.budget', { amount: formatUsd(amount(fallback)) }),
    providers.length ? text('operator.create.grants', { providers: providers.join(', ') }) : '',
  ]
    .filter(Boolean)
    // Chinese sentences end with a full-width stop and need no separating space.
    .join(consoleLocale() === 'en' ? ' ' : '')
  if (issued) $('tokenTitle').textContent = issued.title()
  for (const id of ['copyUrl', 'copyToken']) $(id).textContent = text($(id).dataset.copied ? 'operator.token.copied' : 'operator.token.copy')
  $('copyUrl').setAttribute('aria-label', text('operator.token.copyUrl'))
  $('copyToken').setAttribute('aria-label', text('operator.token.copyToken'))
  const target = $('deleteDialog').dataset.slug ?? ''
  $('deleteTitle').textContent = text('operator.delete.dialogTitle', { slug: target })
  $('deleteWarning').textContent = text('operator.delete.warning')
  input('deleteConfirm').placeholder = target
  input('deleteSubmit').disabled = input('deleteConfirm').value !== target || !target
}

function clearIssued() {
  issued = null
  input('issuedUrl').value = input('issuedToken').value = ''
}

function showIssued(title: () => string, url: string, token: string) {
  issued = { title }
  input('issuedUrl').value = url
  input('issuedToken').value = token
  for (const id of ['copyUrl', 'copyToken']) delete $(id).dataset.copied
  renderDialogs()
  $<HTMLDialogElement>('tokenDialog').showModal()
  input('issuedToken').select()
}

for (const [button, source] of [
  ['copyUrl', 'issuedUrl'],
  ['copyToken', 'issuedToken'],
] as const)
  $(button).onclick = async () => {
    const field = input(source)
    try {
      await copyTextToClipboard(field.value)
    } catch {
      // Selected, for copying by hand.
      field.select()
      return
    }
    $(button).dataset.copied = 'true'
    renderDialogs()
  }
$('tokenDone').onclick = () => {
  $<HTMLDialogElement>('tokenDialog').close()
  clearIssued()
}
$('tokenDialog').addEventListener('close', clearIssued)

$('newTenant').onclick = () => {
  input('slug').value = ''
  renderDialogs()
  $<HTMLDialogElement>('createDialog').showModal()
  input('slug').focus()
}
input('slug').oninput = renderDialogs
$('createCancel').onclick = () => $<HTMLDialogElement>('createDialog').close()
$('createForm').onsubmit = (event) => {
  event.preventDefault()
  perform(async () => {
    const slug = input('slug').value.trim()
    if (!SLUG.test(slug)) return
    const created = await api<{ slug: string; primaryHostname?: string; url?: string; setupToken: string }>('tenants', 'POST', JSON.stringify({ slug }))
    $<HTMLDialogElement>('createDialog').close()
    const url = created.url ?? (created.primaryHostname ? `https://${created.primaryHostname}/` : tenantUrl(slug) ?? '')
    // Show the token before anything else can fail: it is returned only once.
    showIssued(() => text('operator.token.createdTitle', { slug }), url, created.setupToken)
    selected = { slug, state: 'active' }
    await refresh()
  })
}

$('rotate').onclick = () =>
  perform(async () => {
    const tenant = selected!
    if (!confirm(text('operator.access.confirm', { slug: tenant.slug }))) return
    const rotated = await api<{ setupToken: string }>(`tenants/${encodeURIComponent(tenant.slug)}/rotate`, 'POST')
    const url = tenantUrl(tenant.slug) ?? (tenant.primaryHostname ? `https://${tenant.primaryHostname}/` : '')
    showIssued(() => text('operator.token.rotatedTitle', { slug: tenant.slug }), url, rotated.setupToken)
  })

$('delete').onclick = () => {
  $('deleteDialog').dataset.slug = selected!.slug
  input('deleteConfirm').value = ''
  renderDialogs()
  $<HTMLDialogElement>('deleteDialog').showModal()
  input('deleteConfirm').focus()
}
input('deleteConfirm').oninput = renderDialogs
$('deleteCancel').onclick = () => $<HTMLDialogElement>('deleteDialog').close()
$('deleteForm').onsubmit = (event) => {
  event.preventDefault()
  const slug = $('deleteDialog').dataset.slug
  if (!slug || input('deleteConfirm').value !== slug) return
  perform(async () => {
    await api(`tenants/${encodeURIComponent(slug)}`, 'DELETE')
    $<HTMLDialogElement>('deleteDialog').close()
    await refresh()
    notice(() => text('operator.delete.started', { slug }))
  })
}

// Sign-in, navigation, lifecycle and placement ---------------------------------------------------

$('access').onsubmit = (event) => {
  event.preventDefault()
  perform(async () => {
    bearer = input('token').value.trim()
    input('token').value = ''
    await refresh()
    $('signin').hidden = true
    $('workspace').hidden = $('signout').hidden = false
  })
}
$('signout').onclick = signOut
$('refresh').onclick = () => perform(refresh)
const views = ['Tenants', 'Replicas', 'Applications']
for (const id of views)
  $('show' + id).onclick = () => {
    for (const view of views) {
      $(view.toLowerCase()).hidden = view !== id
      $('show' + view).setAttribute('aria-pressed', String(view === id))
    }
    $('detail').hidden = id !== 'Tenants' || !selected
  }
$('stateAction').onclick = () =>
  perform(async () => {
    const tenant = selected!,
      suspend = tenant.state === 'active'
    if (suspend && !confirm(text('operator.state.suspendConfirm', { slug: tenant.slug }))) return
    await api(`tenants/${encodeURIComponent(tenant.slug)}/${suspend ? 'suspend' : 'resume'}`, 'POST')
    await refresh()
    notice(() => text(suspend ? 'operator.notice.suspended' : 'operator.notice.resumed'))
  })
for (const [button, action] of [
  ['moveTenant', 'move'],
  ['releaseTenant', 'release'],
] as const) {
  $(button).onclick = () =>
    perform(async () => {
      const tenant = selected!,
        sample = placementBySlug.get(tenant.slug)!
      const question =
        action === 'move'
          ? text('operator.placement.moveConfirm', { slug: tenant.slug })
          : text('operator.placement.releaseConfirm', { slug: tenant.slug, owner: sample.owner ?? '' })
      if (!confirm(question)) return
      // The parsed epoch may exceed a JavaScript safe integer. Its checked decimal
      // spelling is used as a JSON number so the API compares the exact shown grant.
      const body = `{"tenantId":${sample.tenantId},"owner":${JSON.stringify(sample.owner)},"epoch":${sample.epoch}}`
      await api(`tenants/${encodeURIComponent(tenant.slug)}/${action}`, 'POST', body)
      await refresh()
      notice(() => text(action === 'move' ? 'operator.placement.moveSent' : 'operator.placement.releaseSent'))
    })
}

// Language: the browser-local choice, then the browser language, then English.
$<HTMLSelectElement>('language').onchange = () => {
  setConsolePreference(parseLocalePreference($<HTMLSelectElement>('language').value))
  render()
}
window.addEventListener('storage', (event) => {
  if (event.key !== null && event.key !== LOCALE_STORAGE_KEY) return
  refreshConsoleLocale(true)
  render()
})
window.addEventListener('languagechange', () => {
  if (consolePreference() !== 'auto') return
  refreshConsoleLocale()
  render()
})
refreshConsoleLocale()
render()
