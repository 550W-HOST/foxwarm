import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { API_BASE_PATH } from '../config'
import { t } from '../i18n'
import { useI18n } from '../i18n/react'
import { useConfirm } from './ConfirmDialog'
import MultiSelect from './MultiSelect'
import SectionHeading from './SectionHeading'
import { StatusBadge } from './StatusBadge'
import { SYSTEM_INSPECTOR_HEADING_CLASS } from './SystemShared'

type PendingPairing = { id: string; device: string; code: string; rotate?: string }
type PairedEditor = { id: string; device: string; agents: string[]; modelSelection: boolean; usage: boolean; grantId: string }
type EditorsResponse = { agents: string[]; pending: PendingPairing[]; editors: PairedEditor[] }
type Approval = { agents: string[]; modelSelection: boolean; usage: boolean }
type Notice =
  | { kind: 'approved'; device: string }
  | { kind: 'rotated'; identity: string }
  | { kind: 'rejected'; device: string }
  | { kind: 'revoked'; identity: string }

const EDITORS_PATH = `${API_BASE_PATH}/acp/editors`
const alertClass = 'flex flex-wrap items-center gap-3 rounded-fw-md border border-fw-danger-border bg-fw-danger-surface px-3 py-2 text-fw-control text-fw-danger'

async function editorsRequest<T = unknown>(body?: object): Promise<T> {
  const response = await fetch(EDITORS_PATH, body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  if (body === undefined && response.status === 404) return null as T
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const message = payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
      ? (payload as { error: string }).error : ''
    throw new Error(message || t('editorPairing.actionFailed', { status: response.status }))
  }
  return payload as T
}

function PendingPairingCard({ request, agents, names, busy, onApprove, onReject }: {
  request: PendingPairing
  agents: readonly string[]
  names: ReadonlyMap<string, string>
  /** The action in progress anywhere in the panel, or null. */
  busy: string | null
  onApprove: (approval: Approval) => void
  onReject: () => void
}) {
  const { t } = useI18n()
  const id = useId()
  const [selected, setSelected] = useState<string[]>([])
  const [modelSelection, setModelSelection] = useState(false)
  const [usage, setUsage] = useState(false)
  const rotate = !!request.rotate
  const disabled = busy !== null
  const approving = busy === `approve:${request.id}`
  const rejecting = busy === `reject:${request.id}`
  const name = (agent: string) => names.get(agent) ?? agent
  const options = agents.map(agent => ({ value: agent, label: name(agent), detail: name(agent) === agent ? undefined : agent, keywords: agent }))
  const agentsHelpId = `${id}-agents-help`

  return <li data-acp-pending-request={request.id} data-acp-pending-rotate={request.rotate || undefined}
    className="rounded-fw-md border border-fw-border bg-fw-surface p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1 basis-60 space-y-2">
        <StatusBadge tone={rotate ? 'muted' : 'accent'}>{rotate ? t('editorPairing.pending.rotate') : t('editorPairing.pending.new')}</StatusBadge>
        <div className="space-y-1 text-fw-control">
          <p className="break-words">
            <span className="mr-2 text-fw-small text-fw-text-muted">{t('editorPairing.device')}</span>
            <span data-acp-pending-device={request.id} className="font-medium text-fw-text-strong">{request.device}</span>
          </p>
          {rotate ? <p className="break-words">
            <span className="mr-2 text-fw-small text-fw-text-muted">{t('editorPairing.identity')}</span>
            <span data-acp-pending-identity={request.id} className="break-all font-mono text-fw-text">{request.rotate}</span>
          </p> : null}
        </div>
      </div>
      <div className="max-w-full shrink-0 rounded-fw-md border border-fw-border bg-fw-surface-sunken px-4 py-2 text-center">
        <div className="text-fw-caption font-medium text-fw-text-muted">{t('editorPairing.code')}</div>
        <div data-acp-pending-code={request.id} className="mt-0.5 break-all font-mono text-fw-title font-semibold tabular-nums tracking-wider text-fw-text-strong">{request.code}</div>
      </div>
    </div>
    {rotate ? <div className="mt-3 space-y-3">
      <p data-acp-pending-rotate-note={request.id} className="text-fw-small text-fw-text-muted">{t('editorPairing.rotate.note')}</p>
      <ApprovalActions requestId={request.id} approveDisabled={false} approving={approving} rejecting={rejecting} disabled={disabled}
        onApprove={() => onApprove({ agents: [], modelSelection: false, usage: false })} onReject={onReject} />
    </div> : <>
      <div className="mt-3 space-y-3">
        <div>
          <label htmlFor={`${id}-agents`} className="block text-fw-control font-medium text-fw-text-strong">{t('editorPairing.agents')}</label>
          <MultiSelect id={`${id}-agents`} data-acp-pending-agents={request.id} className="mt-1.5" aria-label={t('editorPairing.agents')} aria-describedby={agentsHelpId}
            placeholder={t('editorPairing.agentsPlaceholder')} value={selected} onChange={setSelected} disabled={disabled}
            options={options} chipLabel={agent => ({ label: name(agent), detail: name(agent) === agent ? undefined : agent })} />
          <p id={agentsHelpId} className="mt-1 text-fw-small text-fw-text-muted">{t('editorPairing.agentsHelp')}</p>
        </div>
        <div className="space-y-1">
          <label className="flex items-start gap-2 rounded-fw-sm py-0.5 text-fw-control text-fw-text-strong">
            <input type="checkbox" data-acp-pending-model-selection={request.id} className="mt-1 h-4 w-4 shrink-0 accent-fw-accent" checked={modelSelection} disabled={disabled} onChange={event => setModelSelection(event.target.checked)} />
            <span className="min-w-0">
              <span className="block font-medium">{t('editorPairing.modelSelection')}</span>
              <span className="block text-fw-small text-fw-text-muted">{t('editorPairing.modelSelectionHelp')}</span>
            </span>
          </label>
          <label className="flex items-start gap-2 rounded-fw-sm py-0.5 text-fw-control text-fw-text-strong">
            <input type="checkbox" data-acp-pending-usage={request.id} className="mt-1 h-4 w-4 shrink-0 accent-fw-accent" checked={usage} disabled={disabled} onChange={event => setUsage(event.target.checked)} />
            <span className="min-w-0">
              <span className="block font-medium">{t('editorPairing.usage')}</span>
              <span className="block text-fw-small text-fw-text-muted">{t('editorPairing.usageHelp')}</span>
            </span>
          </label>
        </div>
        <div data-acp-pending-disclosure={request.id} className="space-y-1 rounded-fw-md border border-fw-border bg-fw-surface-sunken px-3 py-2 text-fw-small text-fw-text-muted">
          <p>{t('editorPairing.disclosure.agents')}</p>
        </div>
      </div>
      <ApprovalActions requestId={request.id} approveDisabled={!selected.length} approving={approving} rejecting={rejecting} disabled={disabled}
        approveDescription={!selected.length ? agentsHelpId : undefined}
        onApprove={() => onApprove({ agents: selected, modelSelection, usage })} onReject={onReject} />
    </>}
  </li>
}

function ApprovalActions({ requestId, approveDisabled, approving, rejecting, disabled, approveDescription, onApprove, onReject }: {
  requestId: string
  approveDisabled: boolean
  approving: boolean
  rejecting: boolean
  disabled: boolean
  approveDescription?: string
  onApprove: () => void
  onReject: () => void
}) {
  const { t } = useI18n()
  return <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
    <button type="button" data-acp-pending-reject={requestId} disabled={disabled} onClick={onReject} className="fw-button fw-button-compact">
      {rejecting ? t('editorPairing.rejecting') : t('editorPairing.reject')}
    </button>
    <button type="button" data-acp-pending-approve={requestId} disabled={disabled || approveDisabled} aria-describedby={approveDescription} onClick={onApprove} className="fw-button fw-button-primary fw-button-compact">
      {approving ? t('editorPairing.approving') : t('editorPairing.approve')}
    </button>
  </div>
}

// Follow the visible Nodes directory's refresh cycle even when there are no rows to show.
export default function AcpEditorsPanel({ agentNames, directory }: {
  agentNames: ReadonlyMap<string, string>
  directory: readonly unknown[]
}) {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const [data, setData] = useState<EditorsResponse | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const latestRead = useRef(0)
  const unavailable = useRef(false)

  const load = useCallback(async () => {
    const read = ++latestRead.current
    setRefreshing(true)
    try {
      const payload = await editorsRequest<EditorsResponse | null>()
      if (read !== latestRead.current) return
      unavailable.current = payload === null
      setData(payload)
      setLoadFailed(false)
    } catch {
      if (read === latestRead.current) setLoadFailed(true)
    } finally {
      if (read === latestRead.current) setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    if (!unavailable.current && !document.hidden) void load()
  }, [load, directory])

  const failureMessage = (failure: unknown) => failure instanceof TypeError
    ? t('common.unreachable')
    : failure instanceof Error && failure.message ? failure.message : t('common.unknownError')

  const decide = async (action: 'approve' | 'reject', request: PendingPairing, approval?: Approval) => {
    setBusy(`${action}:${request.id}`)
    setActionError(null)
    setNotice(null)
    try {
      const body = action === 'reject'
        ? { action, id: request.id }
        : request.rotate
          ? { action, id: request.id }
          : { action, id: request.id, agents: approval?.agents ?? [], modelSelection: approval?.modelSelection ?? false, usage: approval?.usage ?? false }
      await editorsRequest(body)
      setNotice(action === 'reject'
        ? { kind: 'rejected', device: request.device }
        : request.rotate
          ? { kind: 'rotated', identity: request.rotate }
          : { kind: 'approved', device: request.device })
      await load()
    } catch (failure) {
      setActionError(failureMessage(failure))
      await load()
    } finally { setBusy(null) }
  }

  const revoke = (editor: PairedEditor) => {
    setActionError(null)
    setNotice(null)
    void confirm({
      title: t('editorPairing.revokeTitle'),
      confirmLabel: t('editorPairing.revokeConfirm'),
      body: <>
        <p className="break-words font-medium text-fw-text-strong">{editor.device}</p>
        <p className="mt-0.5 break-all font-mono text-fw-small text-fw-text-muted">{editor.id}</p>
        <p className="mt-1 text-fw-text-muted">{t('editorPairing.revokeBody')}</p>
      </>,
      onConfirm: async () => {
        setBusy(`revoke:${editor.id}`)
        try {
          await editorsRequest({ action: 'revoke', id: editor.id, grantId: editor.grantId })
          setNotice({ kind: 'revoked', identity: editor.id })
          await load()
        } finally { setBusy(null) }
      },
    })
  }

  const noticeText = (value: Notice): string => {
    switch (value.kind) {
      case 'approved': return t('editorPairing.notice.approved', { device: value.device })
      case 'rotated': return t('editorPairing.notice.rotated', { identity: value.identity })
      case 'rejected': return t('editorPairing.notice.rejected', { device: value.device })
      case 'revoked': return t('editorPairing.notice.revoked', { identity: value.identity })
    }
    return ''
  }

  const agentName = (agent: string) => agentNames.get(agent) ?? agent
  const pending = data?.pending ?? []
  const editors = data?.editors ?? []
  const agents = data?.agents ?? []

  if (loadFailed) return <p role="alert" data-acp-editors-load-failed className="mt-2 flex items-center gap-2 text-fw-control text-fw-danger">
    {t('editorPairing.loadFailed')}
    <button type="button" data-acp-editors-retry disabled={refreshing} onClick={() => void load()} className="fw-button fw-button-compact">{t('common.retry')}</button>
  </p>
  if (!pending.length && !editors.length) return actionError ? <p role="alert" className={alertClass}>{actionError}</p> : null
  return <section className="mt-6 space-y-4 pb-2" data-acp-editors>
    {dialog}
    <SectionHeading
      title={t('editorPairing.title')}
      description={t('editorPairing.description')}
      action={<button type="button" data-acp-editors-refresh disabled={refreshing} aria-label={t('management.refresh')} title={t('management.refresh')}
        onClick={() => { setActionError(null); void load() }} className="fw-button fw-button-compact fw-button-icon">
        <RefreshCw aria-hidden="true" className={`h-4 w-4 ${refreshing ? 'animate-spin motion-reduce:animate-none' : ''}`} />
      </button>}
    />
    {notice && <p role="status" data-acp-editors-notice className="text-fw-control text-fw-success">{noticeText(notice)}</p>}
    {actionError && <p role="alert" data-acp-editors-action-error className={alertClass}>{actionError}</p>}
    {data && pending.length > 0 && <section className="space-y-2" data-acp-pending-section>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('editorPairing.pending.title')}</h3>
        <StatusBadge tone="warning" data-acp-pending-count>{pending.length}</StatusBadge>
      </div>
      <p className="text-fw-small text-fw-text-muted">{t('editorPairing.pending.help')}</p>
      <ul className="space-y-3" aria-label={t('editorPairing.pending.title')}>
        {pending.map(request => <PendingPairingCard key={request.id} request={request} agents={agents} names={agentNames} busy={busy}
          onApprove={approval => void decide('approve', request, approval)} onReject={() => void decide('reject', request)} />)}
      </ul>
    </section>}
    {data && editors.length > 0 && <section className="space-y-2" data-acp-editors-section>
      <h3 className={SYSTEM_INSPECTOR_HEADING_CLASS}>{t('editorPairing.editors.title')}</h3>
      <ul className="space-y-2" aria-label={t('editorPairing.editors.title')}>
        {editors.map(editor => <li key={editor.grantId} data-acp-editor={editor.id} data-acp-editor-grant={editor.grantId}
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-fw-md border border-fw-border bg-fw-surface px-4 py-3">
          <div className="min-w-0 flex-1 basis-60 space-y-0.5">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span data-acp-editor-device={editor.id} className="break-words text-fw-ui font-medium text-fw-text-strong">{editor.device}</span>
              <span className="text-fw-small text-fw-text-muted">{t('editorPairing.identity')}</span>
              <span data-acp-editor-identity={editor.id} className="break-all font-mono text-fw-small text-fw-text">{editor.id}</span>
            </div>
            <p data-acp-editor-agents={editor.id} className="break-words text-fw-control text-fw-text">
              {t('editorPairing.editors.agentList', { agents: editor.agents.map(agentName).join(t('editorPairing.listSeparator')) })}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {editor.modelSelection && <span data-acp-editor-model-selection={editor.id} className="rounded-fw-tag bg-fw-surface-sunken px-2 py-0.5 text-fw-caption text-fw-text">{t('editorPairing.modelSelection')}</span>}
            {editor.usage && <span data-acp-editor-usage={editor.id} className="rounded-fw-tag bg-fw-surface-sunken px-2 py-0.5 text-fw-caption text-fw-text">{t('editorPairing.usage')}</span>}
            {!editor.modelSelection && !editor.usage && <span data-acp-editor-no-permissions={editor.id} className="text-fw-small text-fw-text-muted">{t('editorPairing.editors.noPermissions')}</span>}
            <button type="button" data-acp-editor-revoke={editor.id} disabled={!!busy} onClick={() => revoke(editor)} className="fw-button fw-button-danger fw-button-compact">
              {t('editorPairing.revoke')}
            </button>
          </div>
        </li>)}
      </ul>
    </section>}
  </section>
}
