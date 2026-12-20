import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { accountLoginId } from '../accountLogin'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n/core'
import FormDialog from './FormDialog'
import Select from './Select'
import { SessionScopes, type ScopeNames } from './MemberScopes'

type Identity = { provider: string; value: string }
type Account = { id: string; displayName?: string | null; avatarUrl?: string | null; identities?: Identity[] | null }
export type SharingAgent = { id: string; displayName?: string; inheritable: boolean; unrestrictedMasterExec: boolean; unrestrictedSessionAccess: boolean }
type Access = { role: 'admin' | 'member' | 'guest'; sessions: string[]; agents: string[]; chatAgents: string[]; personalAssistant: boolean; personalAgent?: string; provisionError?: string }
export type Member = Access & { account: Account; addedAt: string }
export type Invite = Access & Identity & { id: string; expiresAt: string }
export type Members = { members: Member[]; invites: Invite[]; availableAgents: SharingAgent[]; personalAssistantTemplate?: string }
export type SharedSession = { id: string; displayName?: string | null; agent?: string; aliases?: string[] }
export type Notice = { kind: 'removed' | 'cancelled' | 'sent' | 'updated'; name: string }

export const memberName = (account: Account) => account.displayName || account.identities?.[0]?.value || account.id
export const identityText = (identity: Identity) => `${identity.provider === 'github' ? 'GitHub' : 'Google'} · ${identity.value}`

const errors: Record<string, PlainMessageKey> = {
  already_invited: 'members.error.alreadyInvited',
  already_member: 'members.error.alreadyMember',
  last_member: 'members.error.lastAdmin',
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

export function SharingWarning({ agents }: { agents: SharingAgent[] }) {
  const { t } = useI18n()
  const names = (rows: SharingAgent[]) => rows.map(agent => agent.displayName || agent.id).join(', ')
  const master = names(agents.filter(agent => agent.unrestrictedMasterExec))
  const conversations = names(agents.filter(agent => !agent.unrestrictedMasterExec && agent.unrestrictedSessionAccess))
  if (!master && !conversations) return null
  return <div data-sharing-warning className="space-y-1 rounded-fw-md bg-fw-warning-surface px-3 py-2 text-fw-small text-fw-warning">
    {master && <p>{t('members.masterWarning', { name: master })}</p>}
    {conversations && <p>{t('members.conversationsWarning', { name: conversations })}</p>}
  </div>
}

type Props = {
  data?: Members
  member?: Member
  names?: ScopeNames
  session?: SharedSession
  onClose: () => void
  onSaved: (notice: Notice) => void
  onMissing?: () => void
}

/** Management edits the whole grant. Sharing from Chat fixes the role and Session. */
export default function MemberAccessDialog({ member, names, session, data, onClose, onSaved, onMissing }: Props) {
  const { t } = useI18n()
  const [role, setRole] = useState<Access['role']>(member?.role ?? 'guest')
  const [sessions, setSessions] = useState(member?.sessions ?? (session ? [session.id] : []))
  const [agents, setAgents] = useState<string[]>(() => member?.personalAgent && !member.agents.includes(member.personalAgent)
    ? [member.personalAgent, ...member.agents] : member?.agents ?? [])
  const [assistant, setAssistant] = useState(member?.role === 'member' ? member.personalAssistant : !!data?.personalAssistantTemplate)
  const [provider, setProvider] = useState('github')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<PlainMessageKey | null>(null)
  const [loaded, setLoaded] = useState<Members>()
  const directory = data ?? loaded
  const members = directory?.members
  const available = directory?.availableAgents ?? []
  const [recipient, setRecipient] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!session) return
    const controller = new AbortController()
    setError(null)
    void membersRequest('', { signal: controller.signal }).then((data: Members) => {
      if (!controller.signal.aborted) setLoaded(data)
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
    const access = { role, sessions: role === 'admin' ? [] : sessions, ...(role === 'member' ? { agents, personalAssistant: assistant } : {}) }
    try {
      await membersRequest(target ? `/${encodeURIComponent(target.account.id)}` : '/invites', {
        method: target ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(!target ? { ...access, provider, value: handle } : session ? { addSession: session.id } : access),
      })
      if (target && target.account.id === accountLoginId()) {
        location.reload()
        return
      }
      onSaved(target ? { kind: 'updated', name: memberName(target.account) } : { kind: 'sent', name: identityText({ provider, value: handle.toLowerCase() }) })
    } catch (failure) {
      setError(failure instanceof MembersError && failure.code === 'invalid_invite' ? invalid : errorKey(failure))
      if (failure instanceof MembersError && failure.status === 404) onMissing?.()
    } finally { setBusy(false) }
  }
  const unchanged = member && role === member.role && (role === 'admin' || sessions.join('\n') === member.sessions.join('\n') &&
    (role !== 'member' || assistant === member.personalAssistant && agents.join('\n') === member.agents.join('\n')))
  const shared = available.filter(agent => role !== 'admin' && (
    role === 'member' && (agents.includes(agent.id) || assistant && !member?.personalAgent && directory?.personalAssistantTemplate === agent.id)
    || session?.agent === agent.id || sessions.some(id => id === `${agent.id}/*` || (names?.sessions.get(id)?.agent ?? (id.includes('/') ? id.split('/')[0] : 'main')) === agent.id)))
  const loading = session && !members
  return <FormDialog data-member-dialog={session ? 'share' : member ? 'edit' : 'invite'}
    title={t(session ? 'members.share.title' : member ? 'members.edit.title' : 'members.invite.title')}
    description={session ? <span className="break-all">{session.displayName || session.id}</span> : member ? memberName(member.account) : undefined}
    submitLabel={t(member ? 'common.save' : target ? 'members.share.submit' : 'members.invite.submit')}
    canSubmit={!loading && !unchanged && (!!target || !!value.trim()) && (role !== 'guest' || sessions.length > 0)}
    busy={busy} error={error && t(error)} onClose={onClose} onSubmit={() => void save()}>
    {loading ? error ? <button type="button" className="fw-button" onClick={() => setRetry(value => value + 1)}>{t('common.retry')}</button>
      : <p role="status">{t('members.loading')}</p> : <>
      {session && <div>
        <label htmlFor="member-recipient" className={labelClass}>{t('members.share.recipient')}</label>
        <Select searchable id="member-recipient" className={inputClass} value={recipient} disabled={busy}
          onChange={id => { setRecipient(id); setError(null) }}
          options={[{ value: '', label: t('members.share.new') }, ...(members ?? []).map(row => {
            const already = row.role === 'admin' || row.agents?.includes(session.agent || '') || row.sessions.some(id => id === session.id || session.aliases?.includes(id) || id === `${session.agent}/*`)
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
          options={[{ value: 'guest', label: t('members.guest') }, { value: 'member', label: t('members.member') }, { value: 'admin', label: t('members.admin') }]} />
        {role === 'admin' && <p className={helpClass}>{t('members.adminHint')}</p>}
      </div>}
      {role === 'member' && <div>
        <label className={labelClass} htmlFor="member-work">{t('members.work')}</label>
        <p className={helpClass}>{t('members.workHint')}</p>
        {agents.length > 0 && <ul className="my-2 flex flex-wrap gap-1.5">{agents.map(id => {
          const name = names?.agents.get(id) || id
          return <li key={id} className="flex min-w-0 items-center gap-1 rounded-fw-md bg-fw-neutral-surface pl-2 text-fw-control"><span className="truncate">{name}</span>
            {member?.personalAgent === id ? <span className="px-2 py-1 text-fw-small text-fw-text-muted">{t('members.personalAssistant')}</span>
              : <button type="button" className="fw-button fw-button-ghost fw-button-icon fw-button-compact" aria-label={t('members.removeScope', { name })} disabled={busy} onClick={() => setAgents(agents.filter(agent => agent !== id))}><X size={15} /></button>}</li>
        })}</ul>}
        <Select id="member-work" className={inputClass} value="" searchable placeholder={t('members.addAgent')} disabled={busy}
          options={available.filter(agent => !agents.includes(agent.id)).map(agent => ({ value: agent.id, label: agent.displayName || agent.id, keywords: agent.id }))}
          onChange={id => setAgents([...agents, id])} />
        {!member?.personalAgent && (directory?.personalAssistantTemplate || assistant) && <label className="mt-3 flex items-center gap-2 text-fw-control">
          <input type="checkbox" data-create-assistant checked={assistant} disabled={busy} onChange={event => setAssistant(event.target.checked)} />{t('members.createAssistant')}
        </label>}
      </div>}
      {names && role !== 'admin' && <SessionScopes optional={role === 'member'} names={names} sessions={sessions} change={next => { setSessions(next); setError(null) }} busy={busy} />}
      <SharingWarning agents={shared} />
      {session && <p className={helpClass}>{t('members.share.hint')}</p>}
    </>}
  </FormDialog>
}
