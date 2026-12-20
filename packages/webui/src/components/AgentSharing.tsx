import { useEffect, useState } from 'react'
import { Share2 } from 'lucide-react'
import { useAccountSpace } from '../cloudSpace'
import { API_BASE_PATH } from '../config'
import { useI18n } from '../i18n/react'
import type { PlainMessageKey } from '../i18n/core'
import MemberAccessDialog, { SharingWarning, errorKey, memberName, membersRequest, type Member, type Members, type SharingAgent } from './MemberAccessDialog'
import { useScopeNames } from './MemberScopes'
import FormDialog from './FormDialog'
import Select from './Select'

type FileAccess = { agent: SharingAgent; identities: { id: string; work: boolean }[] }

export default function AgentSharing({ id }: { id: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" data-agent-share className="fw-button fw-button-compact" onClick={() => setOpen(true)}><Share2 size={14} />{t('members.share.submit')}</button>
    {open && <SharingDialog id={id} close={() => setOpen(false)} />}
  </>
}

function SharingDialog({ id, close }: { id: string; close: () => void }) {
  const { t } = useI18n()
  const accounts = useAccountSpace()
  const [data, setData] = useState<Members | null>(null)
  const [file, setFile] = useState<FileAccess>()
  const [edit, setEdit] = useState<Member>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<PlainMessageKey>()
  const [refresh, setRefresh] = useState(0)
  const names = useScopeNames(data)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const load = async () => {
      if (accounts) {
        const members = await membersRequest('', { signal })
        if (!signal.aborted) setData(members)
      } else {
        const response = await fetch(`${API_BASE_PATH}/agents/${encodeURIComponent(id)}/sharing`, { signal })
        if (!response.ok) throw new Error()
        const result = await response.json()
        if (!signal.aborted) setFile(result)
      }
    }
    void load().catch(() => { if (!signal.aborted) setError('members.loadFailed') })
    return () => controller.abort()
  }, [id, accounts, refresh])
  const grant = async (accountId: string, add: boolean) => {
    setError(undefined)
    setBusy(true)
    try {
      await membersRequest(`/${encodeURIComponent(accountId)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(add ? { addAgent: id } : { removeAgent: id }) })
      setData(await membersRequest())
    } catch (failure) { setError(errorKey(failure)) } finally { setBusy(false) }
  }
  const agent = accounts ? data?.availableAgents.find(agent => agent.id === id) : file?.agent
  const members = data?.members.filter(row => row.role !== 'admin') ?? []
  const work = members.filter(row => row.agents.includes(id))
  const chat = members.filter(row => !row.agents.includes(id) && row.chatAgents.includes(id))
  if (edit && data) return <MemberAccessDialog member={edit} data={data} names={names} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); setRefresh(value => value + 1) }} />
  return <FormDialog title={t('members.shareAgent', { name: agent?.displayName || id })} data-agent-sharing={id} busy={busy}
    onClose={close} onSubmit={close} submitLabel={t('common.close')} error={error && t(error)} hideCancel>
    {agent && <SharingWarning agents={[agent]} />}
    {!agent && !error && <p role="status">{t('common.loading')}</p>}
    {agent && <>
      {accounts ? <div>
        <label className="block text-fw-control font-medium" htmlFor="agent-recipient">{t('members.work')}</label>
        <p className="my-1 text-fw-small text-fw-text-muted">{t('members.workHint')}</p>
        <Select id="agent-recipient" className="h-fw-control w-full rounded-fw-control border border-fw-border-strong bg-fw-surface px-3 text-fw-control" searchable value="" disabled={busy} placeholder={t('members.addPerson')}
          options={members.filter(row => !row.agents.includes(id)).map(row => ({ value: row.account.id, label: memberName(row.account), detail: row.account.identities?.[0]?.value }))}
          onChange={account => void grant(account, true)} />
        {work.length > 0 && <ul data-work-access className="divide-y divide-fw-border text-fw-control">
          {work.map(row => <li className="flex items-center gap-2 py-2" key={row.account.id}>
            <span className="min-w-0 flex-1 truncate font-medium">{memberName(row.account)}</span>
            {row.personalAgent === id ? <span className="text-fw-small text-fw-text-muted">{t('members.personalAssistant')}</span>
              : <button type="button" className="fw-button fw-button-compact fw-button-ghost" disabled={busy} onClick={() => void grant(row.account.id, false)}>{t('members.removeWork')}</button>}
          </li>)}
        </ul>}
        {chat.length > 0 && <section data-chat-access className="border-t border-fw-border pt-3 text-fw-control">
          <h3 className="font-medium">{t('members.chatOnly')}</h3>
          <ul className="divide-y divide-fw-border">
            {chat.map(row => <li className="flex items-center gap-2 py-2" key={row.account.id}>
              <span className="min-w-0 flex-1 truncate">{memberName(row.account)}</span>
              <button type="button" className="fw-button fw-button-compact" disabled={busy} onClick={() => setEdit(row)}>{t('members.edit.title')}</button>
            </li>)}
          </ul>
        </section>}
      </div> : <>
        <p className="text-fw-control">{t('members.fileHint')}</p>
        {[true, false].map(isWork => {
          const identities = file?.identities.filter(row => row.work === isWork)
          return identities?.length ? <section key={String(isWork)} className="text-fw-control">
            <h3 className="font-medium">{t(isWork ? 'members.work' : 'members.chatOnly')}</h3>
            <ul>{identities.map(row => <li className="truncate py-1" key={row.id}>{row.id}</li>)}</ul>
          </section> : null
        })}
      </>}
      <p className="text-fw-small text-fw-text-muted">{t('members.adminAccess')}</p>
    </>}
  </FormDialog>
}
