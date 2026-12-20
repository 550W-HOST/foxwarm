import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { accountLoginId } from '../accountLogin'
import { clearBrowserAuth } from '../browserAuth'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n/core'
import FormDialog from './FormDialog'
import Select, { type SelectOption } from './Select'
import SessionSelector from './SessionSelector'

type Identity = { provider: string; value: string }
type Account = { id: string; displayName?: string | null; avatarUrl?: string | null; identities?: Identity[] | null }
type Access = { role: 'admin' | 'guest'; sessions: string[] }
export type Member = Access & { account: Account; addedAt: string }
export type Invite = Access & Identity & { id: string; expiresAt: string }
export type Members = { members: Member[]; invites: Invite[] }
export type SharedSession = { id: string; displayName?: string | null; agent?: string; aliases?: string[] }
export type Notice = { kind: 'removed' | 'cancelled' | 'sent' | 'updated'; name: string }

export const memberName = (account: Account) => account.displayName || account.identities?.[0]?.value || account.id
export const identityText = (identity: Identity) => `${identity.provider === 'github' ? 'GitHub' : 'Google'} · ${identity.value}`

const errors: Record<string, PlainMessageKey> = {
  already_invited: 'members.error.alreadyInvited',
  last_admin: 'members.error.lastAdmin',
  invalid_scope: 'members.error.invalidScope',
  member_not_found: 'members.error.memberGone',
  invite_not_found: 'members.error.inviteGone',
  rate_limited: 'members.error.rateLimited',
  not_a_member: 'members.error.notMember',
}

export class MembersError extends Error {
  constructor(readonly code: string | undefined, readonly status: number) { super(code ?? String(status)) }
}

export const errorKey = (failure: unknown): PlainMessageKey =>
  failure instanceof MembersError && failure.code && errors[failure.code] ? errors[failure.code] : 'members.error.failed'

export async function membersRequest(path = '', init?: RequestInit) {
  const response = await fetch(`${API_BASE_PATH}/setup/members${path}`, { cache: 'no-store', ...init })
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new MembersError(typeof body?.code === 'string' ? body.code : undefined, response.status)
  return body
}

const inputClass = 'mt-1 h-fw-control w-full rounded-fw-control border border-fw-border-strong bg-fw-surface px-3 text-fw-control text-fw-text-strong focus:border-fw-accent-border disabled:opacity-60'
const labelClass = 'block text-fw-control font-medium text-fw-text-strong'
const helpClass = 'mt-1 text-fw-small text-fw-text-muted'

/** Exact Sessions use the bounded catalog search. Agent-wide chat grants include future Sessions. */
function SessionScopes({ sessions, change, busy }: { sessions: string[]; change: (next: string[]) => void; busy: boolean }) {
  const { t } = useI18n()
  const [all, setAll] = useState(false)
  const [agents, setAgents] = useState<SelectOption[]>()
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!all || agents) return
    const controller = new AbortController()
    setFailed(false)
    void fetch(`${API_BASE_PATH}/agents`, { signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error()
      const { agents } = await response.json()
      setAgents(agents.map(({ id, displayName }: { id: string; displayName?: string }) => ({ value: `${id}/*`, label: displayName || id, detail: id })))
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [all, agents, retry])
  const add = (id: string | null) => { if (id && !sessions.includes(id)) change([...sessions, id]) }
  return <div data-member-scopes>
    <label className={labelClass} htmlFor="member-scope-kind">{t('members.scope')}</label>
    {sessions.length > 0 && <ul className="my-2 max-h-40 overflow-y-auto rounded-fw-md border border-fw-border">
      {sessions.map(id => {
        const label = id.endsWith('/*') ? t('members.allInAgent', { agent: id.slice(0, -2) }) : id
        const remove = t('members.removeScope', { name: label })
        return <li key={id} className="flex items-center gap-2 border-t border-fw-border px-2 py-1 text-fw-control first:border-t-0">
          <span title={label} className="min-w-0 flex-1 truncate">{label}</span>
          <button type="button" aria-label={remove} title={remove} disabled={busy} className="fw-button fw-button-ghost fw-button-icon fw-button-compact" onClick={() => change(sessions.filter(item => item !== id))}><X size={15} /></button>
        </li>
      })}
    </ul>}
    <Select id="member-scope-kind" className={inputClass} value={all ? 'agent' : 'session'} disabled={busy} onChange={value => setAll(value === 'agent')}
      options={[{ value: 'session', label: t('members.pickSession') }, { value: 'agent', label: t('members.pickAgent') }]} />
    <div className="mt-2">
      {!all ? <SessionSelector key={sessions.length} value={null} onChange={add} disabled={busy} />
        : failed ? <p role="alert" className="text-fw-control text-fw-danger">{t('members.agentsFailed')} <button type="button" className="underline" onClick={() => setRetry(value => value + 1)}>{t('common.retry')}</button></p>
        : <Select id="member-scope-agent" className={inputClass} aria-label={t('members.chooseAgent')} searchable value="" disabled={busy || !agents} onChange={add}
          options={[{ value: '', label: agents ? t('members.chooseAgent') : t('common.loading'), disabled: true }, ...(agents || []).filter(option => !sessions.includes(option.value))]} />}
    </div>
    <p className={helpClass}>{t(all ? 'members.agentHint' : 'members.guestHint')}</p>
  </div>
}

type Props = {
  member?: Member
  session?: SharedSession
  onClose: () => void
  onSaved: (notice: Notice) => void
  onMissing?: () => void
}

/** Management edits the whole grant. Sharing from Chat fixes the role and Session. */
export default function MemberAccessDialog({ member, session, onClose, onSaved, onMissing }: Props) {
  const { t } = useI18n()
  const [role, setRole] = useState<Access['role']>(member?.role ?? 'guest')
  const [sessions, setSessions] = useState(member?.sessions ?? (session ? [session.id] : []))
  const [provider, setProvider] = useState('github')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<PlainMessageKey | null>(null)
  const [members, setMembers] = useState<Member[]>()
  const [recipient, setRecipient] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!session) return
    const controller = new AbortController()
    setError(null)
    void membersRequest('', { signal: controller.signal }).then((data: Members) => {
      if (!controller.signal.aborted) setMembers(data.members)
    }).catch(() => { if (!controller.signal.aborted) setError('members.loadFailed') })
    return () => controller.abort()
  }, [session?.id, retry])
  const target = member ?? members?.find(row => row.account.id === recipient)
  const invalid = provider === 'github' ? 'members.error.invalidGithub' : 'members.error.invalidGoogle'
  const save = async () => {
    const handle = value.trim()
    if (!target && (!handle || (provider === 'github' ? handle.startsWith('@') : !handle.includes('@')))) {
      setError(invalid)
      return
    }
    setBusy(true)
    setError(null)
    const access = { role, sessions: role === 'admin' ? [] : sessions }
    try {
      await membersRequest(target ? `/${encodeURIComponent(target.account.id)}` : '/invites', {
        method: target ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(!target ? { ...access, provider, value: handle } : session ? { addSession: session.id } : access),
      })
      if (target && target.account.id === accountLoginId()) {
        clearBrowserAuth()
        location.replace('login.html')
        return
      }
      onSaved(target ? { kind: 'updated', name: memberName(target.account) } : { kind: 'sent', name: identityText({ provider, value: handle.toLowerCase() }) })
    } catch (failure) {
      setError(failure instanceof MembersError && failure.code === 'invalid_invite' ? invalid : errorKey(failure))
      if (failure instanceof MembersError && failure.status === 404) onMissing?.()
    } finally { setBusy(false) }
  }
  const unchanged = member && role === member.role && (role === 'admin' || sessions.join('\n') === member.sessions.join('\n'))
  const loading = session && !members
  return <FormDialog data-member-dialog={session ? 'share' : member ? 'edit' : 'invite'}
    title={t(session ? 'members.share.title' : member ? 'members.edit.title' : 'members.invite.title')}
    description={session ? <span className="break-all">{session.displayName || session.id}</span> : member ? memberName(member.account) : undefined}
    submitLabel={t(member ? 'common.save' : target ? 'members.share.submit' : 'members.invite.submit')}
    canSubmit={!loading && !unchanged && (!!target || !!value.trim()) && (role === 'admin' || sessions.length > 0)}
    busy={busy} error={error && t(error)} onClose={onClose} onSubmit={() => void save()}>
    {loading ? error ? <button type="button" className="fw-button" onClick={() => setRetry(value => value + 1)}>{t('common.retry')}</button>
      : <p role="status">{t('members.loading')}</p> : <>
      {session && <div>
        <label htmlFor="member-recipient" className={labelClass}>{t('members.share.recipient')}</label>
        <Select searchable id="member-recipient" className={inputClass} value={recipient} disabled={busy}
          onChange={id => { setRecipient(id); setError(null) }}
          options={[{ value: '', label: t('members.share.new') }, ...(members ?? []).map(row => {
            const already = row.role === 'admin' || row.sessions.some(id => id === session.id || session.aliases?.includes(id) || id === `${session.agent}/*`)
            return { value: row.account.id, label: memberName(row.account), detail: row.account.identities?.[0]?.value, disabled: already, tag: already ? t('members.share.hasAccess') : undefined }
          })]} />
      </div>}
      {!target && <div>
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-32 flex-1">
            <label className={labelClass} htmlFor="setup-member-provider">{t('members.invite.provider')}</label>
            <Select id="setup-member-provider" className={inputClass} value={provider} disabled={busy}
              onChange={value => { setProvider(value); setError(null) }}
              options={[{ value: 'github', label: 'GitHub' }, { value: 'google', label: 'Google' }]} />
          </div>
          <div className="min-w-44 grow basis-52">
            <label className={labelClass} htmlFor="setup-member-value">{t(provider === 'github' ? 'members.invite.github' : 'members.invite.google')}</label>
            <input id="setup-member-value" data-autofocus={!session || undefined} className={inputClass} value={value} disabled={busy} autoComplete="off" spellCheck={false} autoCapitalize="none"
              aria-invalid={error === invalid || undefined} onChange={event => { setValue(event.target.value); setError(null) }} />
          </div>
        </div>
        <p className={helpClass}>{t('members.invite.hint')}</p>
      </div>}
      {!session && <div>
        <label htmlFor="member-role" className={labelClass}>{t('members.role')}</label>
        <Select id="member-role" className={inputClass} value={role} disabled={busy} onChange={value => { setRole(value as Access['role']); setError(null) }}
          options={[{ value: 'guest', label: t('members.guest') }, { value: 'admin', label: t('members.admin') }]} />
        {role === 'admin' && <p className={helpClass}>{t('members.adminHint')}</p>}
      </div>}
      {!session && role === 'guest' && <SessionScopes sessions={sessions} change={next => { setSessions(next); setError(null) }} busy={busy} />}
      {session && <p className={helpClass}>{t('members.share.hint')}</p>}
      {target && <p className={helpClass}>{t(target.account.id === accountLoginId() ? 'members.edit.self' : 'members.edit.hint')}</p>}
    </>}
  </FormDialog>
}
