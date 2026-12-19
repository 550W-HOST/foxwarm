import { useCallback, useEffect, useRef, useState } from 'react'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import { useConfirm } from './ConfirmDialog'
import { formatDateTime } from '../i18n/format'
import type { PlainMessageKey } from '../i18n/core'
import { accountLoginId } from '../accountLogin'
import { clearBrowserAuth } from '../browserAuth'
import Select from './Select'

type Identity = { provider: string; value: string }
type Account = { id: string; displayName?: string | null; avatarUrl?: string | null; identities?: Identity[] | null }
type Member = { account: Account; role: string; addedAt: string; addedBy: string | null }
type Invite = { id: string; provider: string; value: string; role: string; createdAt: string; expiresAt: string; createdBy: string | null }
type Payload = { members: Member[]; invites: Invite[] }
type Provider = 'github' | 'google'
/** A success line, translated when shown so it follows a language switch. */
type Notice = { kind: 'removed' | 'cancelled' | 'sent'; name: string }

const PROVIDER_NAMES: Record<string, string> = { github: 'GitHub', google: 'Google' }
const DATE = { dateStyle: 'medium' } as const
// The backend's error codes, as product copy.
const ERRORS: Record<string, PlainMessageKey> = {
  already_invited: 'members.error.alreadyInvited',
  last_member: 'members.error.lastMember',
  member_not_found: 'members.error.memberGone',
  invite_not_found: 'members.error.inviteGone',
  rate_limited: 'members.error.rateLimited',
  not_a_member: 'members.error.notMember',
}

// Control styles follow the other Setup panels.
const inputClass = 'w-full rounded-lg border border-fw-border-strong bg-fw-surface px-3 py-2 text-sm text-fw-text-strong outline-none focus:border-fw-accent-border focus:ring-2 focus:ring-fw-focus-ring/20 disabled:opacity-70'
const labelClass = 'block text-sm font-medium text-fw-text-strong'
const headingClass = 'text-fw-ui font-semibold text-fw-text-strong'
const listClass = 'mt-4 overflow-hidden rounded-lg border border-fw-border bg-fw-surface'
const rowClass = 'flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-fw-border px-4 py-3 first:border-t-0'
const buttonBase = 'inline-flex shrink-0 items-center justify-center rounded-lg text-sm font-medium disabled:cursor-not-allowed'
const dangerButtonClass = `${buttonBase} border border-fw-border px-3 py-1.5 text-fw-text hover:border-fw-danger-border hover:bg-fw-danger-surface hover:text-fw-danger disabled:opacity-50`
const primaryButtonClass = `${buttonBase} bg-fw-accent px-4 py-2 text-fw-accent-text hover:bg-fw-accent disabled:opacity-60`
const alertClass = 'mt-4 rounded-lg border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-sm text-fw-danger'

class MembersError extends Error {
  constructor(readonly code: string | undefined, readonly status: number) { super(code ?? String(status)) }
}

async function request(path = '', init?: RequestInit) {
  const response = await fetch(`${API_BASE_PATH}/setup/members${path}`, { cache: 'no-store', ...init })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new MembersError(typeof body?.code === 'string' ? body.code : undefined, response.status)
  return body
}

const identityOf = (account: Account) => account.identities?.[0]
const memberName = (account: Account) => account.displayName || identityOf(account)?.value || account.id
const identityText = (identity?: Identity | { provider: string; value: string }) =>
  identity ? `${PROVIDER_NAMES[identity.provider] ?? identity.provider} · ${identity.value}` : ''

function Avatar({ account }: { account: Account }) {
  const [failed, setFailed] = useState(false)
  const src = account.avatarUrl && /^https:\/\//.test(account.avatarUrl) && !failed ? account.avatarUrl : null
  if (src) return <img src={src} alt="" width={32} height={32} referrerPolicy="no-referrer" onError={() => setFailed(true)} className="h-8 w-8 shrink-0 rounded-full bg-fw-neutral-surface object-cover" />
  return <span aria-hidden="true" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-fw-neutral-surface text-sm font-medium text-fw-text uppercase">{memberName(account).slice(0, 1)}</span>
}

/** Management › Members: who can manage this space, pending invitations, and inviting or removing people. */
export default function MembersPanel({ refreshRequest = 0 }: { refreshRequest?: number }) {
  const { t } = useI18n()
  const [data, setData] = useState<Payload | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<PlainMessageKey | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [provider, setProvider] = useState<Provider>('github')
  const [value, setValue] = useState('')
  const [inviteError, setInviteError] = useState<PlainMessageKey | null>(null)
  const self = accountLoginId()

  // Only the latest read is applied: a slower earlier one (Setup Refresh, then a change) can't
  // bring back a list the change already replaced.
  const latestRead = useRef(0)
  const load = useCallback(async () => {
    const read = ++latestRead.current
    setLoading(true)
    try {
      const payload = await request()
      if (read !== latestRead.current) return
      setData({ members: Array.isArray(payload?.members) ? payload.members : [], invites: Array.isArray(payload?.invites) ? payload.invites : [] })
      setLoadFailed(false)
    } catch {
      if (read === latestRead.current) setLoadFailed(true)
    } finally {
      if (read === latestRead.current) setLoading(false)
    }
  }, [])
  useEffect(() => { void load() }, [load, refreshRequest])

  const errorKey = (failure: unknown, fallback: PlainMessageKey = 'members.error.failed') =>
    failure instanceof MembersError && failure.code && ERRORS[failure.code] ? ERRORS[failure.code] : fallback

  const change = async (action: () => Promise<void>, done: Notice) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await action()
      setNotice(done)
      await load()
    } catch (failure) {
      setError(errorKey(failure))
      // A member or invitation that's already gone: show the current list.
      if (failure instanceof MembersError && failure.status === 404) await load()
    } finally {
      setBusy(false)
    }
  }

  const { confirm, dialog } = useConfirm()
  const remove = async (member: Member) => {
    const name = memberName(member.account)
    const yourself = member.account.id === self
    if (!await confirm(yourself
      ? { title: t('members.removeSelfTitle'), body: t('members.removeSelfConfirm'), confirmLabel: t('members.remove') }
      : { title: t('members.removeTitle'), body: <><p className="font-medium text-fw-text-strong">{name}</p><p className="mt-1 text-fw-text-muted">{t('members.removeConfirm')}</p></>, confirmLabel: t('members.remove') })) return
    void change(async () => {
      await request(`/${encodeURIComponent(member.account.id)}`, { method: 'DELETE' })
      if (yourself) {
        // This browser's login went with the membership.
        clearBrowserAuth()
        location.replace('login.html')
      }
    }, { kind: 'removed', name })
  }

  const cancel = async (invite: Invite) => {
    const name = identityText(invite)
    if (!await confirm({ title: t('members.invites.cancelConfirm', { name }), confirmLabel: t('members.invites.cancelInvitation'), cancelLabel: t('members.invites.keep') })) return
    void change(() => request(`/invites/${encodeURIComponent(invite.id)}`, { method: 'DELETE' }), { kind: 'cancelled', name })
  }

  const invalidKey: PlainMessageKey = provider === 'github' ? 'members.error.invalidGithub' : 'members.error.invalidGoogle'
  const invite = async () => {
    const handle = value.trim()
    if (!handle || (provider === 'github' ? handle.startsWith('@') : !handle.includes('@'))) {
      setInviteError(invalidKey)
      return
    }
    setBusy(true)
    setInviteError(null)
    setError(null)
    setNotice(null)
    try {
      await request('/invites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, value: handle }) })
      setValue('')
      setNotice({ kind: 'sent', name: identityText({ provider, value: handle.toLowerCase() }) })
      await load()
    } catch (failure) {
      setInviteError(failure instanceof MembersError && failure.code === 'invalid_invite' ? invalidKey : errorKey(failure))
    } finally {
      setBusy(false)
    }
  }

  const fieldLabel = t(provider === 'github' ? 'members.invite.github' : 'members.invite.google')

  return <div className="flex flex-col gap-6" data-setup-members>
    {dialog}
    <section>
      <p className="text-sm text-fw-text">{t('members.subtitle')}</p>
      {error && <p role="alert" className={alertClass}>{t(error)}</p>}
      {notice && <p role="status" className="mt-4 text-sm text-fw-success">{notice.kind === 'removed' ? t('members.removed', { name: notice.name }) : notice.kind === 'sent' ? t('members.invite.sent', { name: notice.name }) : t('members.invites.cancelled')}</p>}
      {!data && loading && <p role="status" className="mt-4 text-sm text-fw-text-muted">{t('members.loading')}</p>}
      {!loading && loadFailed && <div role="alert" data-members-load-failed className={`${alertClass} flex flex-wrap items-center gap-3`}>
        <span>{t('members.loadFailed')}</span>
        <button type="button" className="underline" onClick={() => void load()}>{t('members.retry')}</button>
      </div>}
      {data && <ul className={listClass} aria-label={t('members.title')}>
        {data.members.map(member => {
          const name = memberName(member.account)
          const identity = identityOf(member.account)
          return <li key={member.account.id} className={rowClass} data-member={member.account.id}>
            <Avatar account={member.account} />
            <div className="min-w-0 flex-1 basis-48">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-medium text-fw-text-strong">{name}</span>
                {member.account.id === self && <span data-member-you className="rounded-full bg-fw-accent-surface px-2 py-0.5 text-xs text-fw-accent">{t('members.you')}</span>}
              </div>
              <p className="mt-0.5 break-all text-xs text-fw-text-muted">
                {[member.account.displayName && identity ? identityText(identity) : identity ? PROVIDER_NAMES[identity.provider] ?? identity.provider : '',
                  t('members.added', { time: formatDateTime(new Date(member.addedAt), DATE) })].filter(Boolean).join(' · ')}
              </p>
            </div>
            <button type="button" className={dangerButtonClass} disabled={busy} aria-label={t('members.removeLabel', { name })} onClick={() => remove(member)}>{t('members.remove')}</button>
          </li>
        })}
      </ul>}
    </section>

    {data && data.invites.length > 0 && <section className="border-t border-fw-border pt-5 dark:border-fw-border-muted">
      <h2 className={headingClass}>{t('members.invites.title')}</h2>
      <ul className={listClass} aria-label={t('members.invites.title')}>
        {data.invites.map(item => {
          const name = identityText(item)
          return <li key={item.id} className={rowClass} data-invite={item.id}>
            <div className="min-w-0 flex-1 basis-48">
              <div className="break-all text-sm font-medium text-fw-text-strong">{name}</div>
              <p className="mt-0.5 text-xs text-fw-text-muted">{t('members.invites.expires', { time: formatDateTime(new Date(item.expiresAt), DATE) })}</p>
            </div>
            <button type="button" className={dangerButtonClass} disabled={busy} aria-label={t('members.invites.cancelLabel', { name })} onClick={() => cancel(item)}>{t('members.invites.cancel')}</button>
          </li>
        })}
      </ul>
    </section>}

    {data && <section className="border-t border-fw-border pt-5 dark:border-fw-border-muted">
      <h2 className={headingClass}>{t('members.invite.title')}</h2>
      <form className="mt-4" aria-label={t('members.invite.title')} noValidate onSubmit={event => { event.preventDefault(); void invite() }}>
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-40 shrink-0">
            <label className={labelClass} htmlFor="setup-member-provider">{t('members.invite.provider')}</label>
            <Select id="setup-member-provider" className={`${inputClass} mt-1`} value={provider} disabled={busy}
              onChange={value => { setProvider(value as Provider); setInviteError(null) }}
              options={[{ value: 'github', label: 'GitHub' }, { value: 'google', label: 'Google' }]} />
          </div>
          <div className="min-w-48 flex-1">
            <label className={labelClass} htmlFor="setup-member-value">{fieldLabel}</label>
            <input id="setup-member-value" className={`${inputClass} mt-1`} value={value} disabled={busy} autoComplete="off" spellCheck={false} autoCapitalize="none"
              type={provider === 'google' ? 'email' : 'text'}
              aria-invalid={inviteError ? true : undefined} aria-describedby="setup-member-hint"
              onChange={event => { setValue(event.target.value); setInviteError(null) }} />
          </div>
          <button type="submit" className={primaryButtonClass} disabled={busy || !value.trim()}>{busy ? t('members.invite.submitting') : t('members.invite.submit')}</button>
        </div>
        {inviteError && <p role="alert" className="mt-2 text-sm text-fw-danger">{t(inviteError)}</p>}
        <p id="setup-member-hint" className="mt-2 text-xs text-fw-text-muted">{t('members.invite.hint')}</p>
      </form>
    </section>}
  </div>
}
