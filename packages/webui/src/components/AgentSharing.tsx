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
  const rows = members.filter(row => row.agents.includes(id) || row.chatAgents.includes(id))
  if (edit && data) return <MemberAccessDialog member={edit} data={data} names={names} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); setRefresh(value => value + 1) }} />
  return <FormDialog title={t('members.shareAgent', { name: agent?.displayName || id })} data-agent-sharing={id} busy={busy}
    onClose={close} onSubmit={close} submitLabel={t('common.close')} error={error && t(error)} hideCancel>
    {agent?.unrestrictedMasterExec && <SharingWarning name={agent.displayName || id} />}
    {!agent && !error && <p role="status">{t('common.loading')}</p>}
    {agent && <>
      {accounts ? <div>
        <label className="block text-fw-control font-medium" htmlFor="agent-recipient">{t('members.work')}</label>
        <p className="my-1 text-fw-small text-fw-text-muted">{t('members.workHint')}</p>
        <Select id="agent-recipient" className="h-fw-control w-full rounded-fw-control border border-fw-border-strong bg-fw-surface px-3 text-fw-control" searchable value="" disabled={busy} placeholder={t('members.addPerson')}
          options={members.filter(row => !row.agents.includes(id)).map(row => ({ value: row.account.id, label: memberName(row.account), detail: row.account.identities?.[0]?.value }))}
          onChange={account => void grant(account, true)} />
      </div> : <p className="text-fw-control">{t('members.fileHint')}</p>}
      <ul className="divide-y divide-fw-border text-fw-control">
        {rows.map(row => {
          const work = row.agents.includes(id)
          return <li className="flex items-center gap-2 py-2" key={row.account.id}>
            <div className="min-w-0 flex-1"><div className="truncate font-medium">{memberName(row.account)}</div><div className="text-fw-small text-fw-text-muted">{t(work ? 'members.work' : 'members.chatOnly')}</div></div>
            {work && <button type="button" className="fw-button fw-button-compact fw-button-ghost" disabled={busy} onClick={() => void grant(row.account.id, false)}>{t('members.removeWork')}</button>}
            <button type="button" className="fw-button fw-button-compact" disabled={busy} onClick={() => setEdit(row)}>{t('members.edit')}</button>
          </li>
        })}
        {file?.identities.map(row => <li key={row.id} className="flex justify-between gap-2 py-2"><span className="truncate font-medium">{row.id}</span><span className="text-fw-text-muted">{t(row.work ? 'members.work' : 'members.chatOnly')}</span></li>)}
      </ul>
      <p className="text-fw-small text-fw-text-muted">{t('members.adminAccess')}</p>
    </>}
  </FormDialog>
}
