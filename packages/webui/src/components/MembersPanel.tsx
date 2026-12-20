import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { MoreHorizontal, Pencil, UserMinus, UserPlus, Users } from 'lucide-react'
import { useI18n } from '../i18n/react'
import { formatDateTime } from '../i18n/format'
import type { PlainMessageKey } from '../i18n/core'
import { accountLoginId } from '../accountLogin'
import { clearBrowserAuth } from '../browserAuth'
import { ManagementSectionActions } from '../management/sectionActions'
import { useConfirm } from './ConfirmDialog'
import ContextMenu from './ContextMenu'
import Select from './Select'
import EmptyState from './EmptyState'
import { AccessSummary, useScopeNames } from './MemberScopes'
import MemberAccessDialog, { errorKey, identityText, memberName, MembersError, membersRequest, type Invite, type Member, type Members, type Notice } from './MemberAccessDialog'

const DATE = { dateStyle: 'medium' } as const
const listClass = 'overflow-hidden rounded-fw-md border border-fw-border bg-fw-surface'
const rowClass = 'flex items-center gap-3 border-t border-fw-border px-3 py-2 first:border-t-0'
const alertClass = 'mb-3 rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-control text-fw-danger'

function Avatar({ account }: { account: Member['account'] }) {
  const [failed, setFailed] = useState(false)
  if (account.avatarUrl?.startsWith('https://') && !failed) return <img src={account.avatarUrl} alt="" width={32} height={32} referrerPolicy="no-referrer" onError={() => setFailed(true)} className="h-8 w-8 shrink-0 rounded-full bg-fw-neutral-surface object-cover" />
  return <span aria-hidden="true" className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-fw-neutral-surface text-fw-control font-medium text-fw-text uppercase">{memberName(account).slice(0, 1)}</span>
}

export default function MembersPanel({ refreshRequest = 0, headerActions }: { refreshRequest?: number; headerActions?: ReactNode }) {
  const { t } = useI18n()
  const [data, setData] = useState<Members | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<PlainMessageKey | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [editing, setEditing] = useState<Member | 'invite' | null>(null)
  const [menu, setMenu] = useState<{ member: Member; trigger: HTMLButtonElement } | null>(null)
  const names = useScopeNames(data)
  const self = accountLoginId()
  const { confirm, dialog } = useConfirm()

  // A refresh answered after a mutation must not restore the previous list.
  const latestRead = useRef(0)
  const load = useCallback(async () => {
    const read = ++latestRead.current
    setLoading(true)
    try {
      const payload = await membersRequest()
      if (read !== latestRead.current) return
      setData(payload)
      setLoadFailed(false)
    } catch {
      if (read === latestRead.current) setLoadFailed(true)
    } finally {
      if (read === latestRead.current) setLoading(false)
    }
  }, [])
  useEffect(() => { void load() }, [load, refreshRequest])

  const saved = (done: Notice) => {
    setEditing(null)
    setError(null)
    setNotice(done)
    void load()
  }
  const remove = async (item: Member | Invite) => {
    const member = 'account' in item
    const name = member ? memberName(item.account) : identityText(item)
    const yourself = member && item.account.id === self
    const agreed = await confirm(!member
      ? { title: t('members.invites.cancelConfirm', { name }), confirmLabel: t('members.invites.cancelInvitation'), cancelLabel: t('members.invites.keep') }
      : yourself ? { title: t('members.removeSelfTitle'), body: t('members.removeSelfConfirm'), confirmLabel: t('members.remove') }
        : { title: t('members.removeTitle'), body: <><p className="font-medium text-fw-text-strong">{name}</p><p className="mt-1 text-fw-text-muted">{t('members.removeConfirm')}</p></>, confirmLabel: t('members.remove') })
    if (!agreed) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await membersRequest(member ? `/${encodeURIComponent(item.account.id)}` : `/invites/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
      if (yourself) {
        clearBrowserAuth()
        location.replace('login.html')
        return
      }
      saved({ kind: member ? 'removed' : 'cancelled', name })
    } catch (failure) {
      setError(errorKey(failure))
      if (failure instanceof MembersError && failure.status === 404) void load()
    } finally { setBusy(false) }
  }

  const configure = async (path: string, template?: string) => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await membersRequest(path, template === undefined ? { method: 'POST' } : {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ template: template || null }),
      })
      await load()
    } catch (failure) { setError(errorKey(failure)) } finally { setBusy(false) }
  }
  const invite = <button type="button" className="fw-button fw-button-primary fw-button-compact" data-invite-member disabled={!data || busy} onClick={() => setEditing('invite')}><UserPlus size={16} />{t('members.invite.title')}</button>
  return <div className="flex flex-col gap-6" data-setup-members>
    <ManagementSectionActions>{headerActions}{invite}</ManagementSectionActions>
    {dialog}
    {editing && <MemberAccessDialog data={data!} names={names} member={editing === 'invite' ? undefined : editing} onClose={() => setEditing(null)} onSaved={saved} onMissing={load} />}
    <ContextMenu open={!!menu} entries={menu ? [
      { key: 'edit', label: t('members.edit'), icon: <Pencil size={16} />, onSelect: () => setEditing(menu.member) },
      { key: 'remove', label: t('members.removeAction'), icon: <UserMinus size={16} />, danger: true, onSelect: () => void remove(menu.member) },
    ] : []} anchor={menu?.trigger} preferredPlacement="bottom-end" onClose={() => { menu?.trigger.focus(); setMenu(null) }} />
    <section>
      {error && <p role="alert" className={alertClass}>{t(error)}</p>}
      {notice && <p role="status" className="mb-3 text-fw-control text-fw-success">{notice.kind === 'removed' ? t('members.removed', { name: notice.name }) : notice.kind === 'sent' ? t('members.invite.sent', { name: notice.name }) : notice.kind === 'updated' ? t('members.updated', { name: notice.name }) : t('members.invites.cancelled')}</p>}
      {!data && loading && <p role="status" className="text-fw-control text-fw-text-muted">{t('members.loading')}</p>}
      {!loading && loadFailed && <div role="alert" data-members-load-failed className={`${alertClass} flex flex-wrap items-center gap-3`}>
        <span>{t('members.loadFailed')}</span>
        <button type="button" className="underline" onClick={() => void load()}>{t('members.retry')}</button>
      </div>}
      {data && (data.members.length ? <ul className={listClass} aria-label={t('members.title')}>
        {data.members.map(member => {
          const name = memberName(member.account)
          const identity = member.account.identities?.[0]
          const actions = t('members.actions', { name })
          return <li key={member.account.id} className={`${rowClass} ${menu?.member === member ? 'bg-fw-hover' : ''}`} data-member={member.account.id}>
            <Avatar account={member.account} />
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1">
              <div className="min-w-0 flex-1 basis-60">
                <div className="flex items-center gap-2">
                  <span className="truncate text-fw-control font-medium text-fw-text-strong" title={name}>{name}</span>
                  {member.account.id === self && <span data-member-you className="rounded-fw-tag bg-fw-accent-surface px-2 py-0.5 text-fw-caption text-fw-accent">{t('members.you')}</span>}
                </div>
                <p className="break-words text-fw-small text-fw-text-muted [overflow-wrap:anywhere]">
                  {[identity && (identity.value === name ? identity.provider === 'github' ? 'GitHub' : 'Google' : identityText(identity)), t('members.added', { time: formatDateTime(new Date(member.addedAt), DATE) })].filter(Boolean).join(' · ')}
                </p>
              </div>
              <AccessSummary names={names} item={member} />
              {member.provisionError && <p className="basis-full break-words text-fw-small text-fw-danger">{t('members.assistantFailure', { reason: member.provisionError === 'invalid_template' ? t('members.invalidTemplate') : member.provisionError })} <button type="button" disabled={busy} className="underline" onClick={() => void configure(`/${encodeURIComponent(member.account.id)}/assistant`)}>{t('common.retry')}</button></p>}
            </div>
            <button type="button" className="fw-button fw-button-ghost fw-button-icon fw-button-compact" disabled={busy} aria-label={actions} title={actions} aria-expanded={menu?.member === member}
              onClick={event => setMenu({ member, trigger: event.currentTarget })}><MoreHorizontal size={16} /></button>
          </li>
        })}
      </ul> : <EmptyState icon={<Users />} title={t('members.empty')} description={t('members.emptyHint')} action={invite} />)}
    </section>
    {data?.availableAgents && <section className="flex flex-wrap items-center gap-3 border-t border-fw-border pt-4">
      <div className="min-w-0 flex-1 basis-64">
        <label htmlFor="member-template" className="text-fw-control font-semibold text-fw-text-strong">{t('members.template')}</label>
        <p className="mt-1 text-fw-small text-fw-text-muted">{t('members.templateHint')}</p>
      </div>
      <Select id="member-template" searchable disabled={busy} value={data.personalAssistantTemplate || ''} className="h-fw-control w-full max-w-64 rounded-fw-control border border-fw-border-strong bg-fw-surface px-3 text-fw-control"
        options={[{ value: '', label: t('members.noTemplate') }, ...data.availableAgents.filter(agent => agent.inheritable).map(agent => ({ value: agent.id, label: agent.displayName || agent.id, keywords: agent.id }))]}
        onChange={template => void configure('/template', template)} />
    </section>}
    {data && data.invites.length > 0 && <section>
      <h2 className="mb-2 text-fw-ui font-semibold text-fw-text-strong">{t('members.invites.title')}</h2>
      <ul className={listClass} aria-label={t('members.invites.title')}>
        {data.invites.map(item => {
          const name = identityText(item)
          return <li key={item.id} className={rowClass} data-invite={item.id}>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1">
              <div className="min-w-0 flex-1 basis-60">
                <div className="break-all text-fw-control font-medium text-fw-text-strong">{name}</div>
                <p className="text-fw-small text-fw-text-muted">{t('members.invites.expires', { time: formatDateTime(new Date(item.expiresAt), DATE) })}</p>
              </div>
              <AccessSummary names={names} item={item} />
            </div>
            <button type="button" className="fw-button fw-button-compact" disabled={busy} aria-label={t('members.invites.cancelLabel', { name })} onClick={() => void remove(item)}>{t('members.invites.cancel')}</button>
          </li>
        })}
      </ul>
    </section>}
  </div>
}
