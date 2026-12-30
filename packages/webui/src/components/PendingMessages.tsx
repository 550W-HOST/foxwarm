import { useEffect, useRef, useState } from 'react'
import { BellOff, ChevronDown, ChevronUp, Copy, Ellipsis, Hourglass, Pencil, Trash2 } from 'lucide-react'
import { isKnownCommand } from '../commandIngress'
import { composerDraftPreview, serializeComposerDraft, type ComposerAttachmentSegment } from '../composerDraft'
import { formatCount, formatDateTime } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { sendFailureText } from '../sendFailure'
import { canEditPending, needsCheck, type PendingSend } from '../pendingSends'
import type { pendingQueue } from '../pendingQueue'
import { BEFORE_UPDATE_RELOAD } from '../updateReload'
import { copyTextToClipboard } from './chatShared'
import ComposerAttachmentGrid from './ComposerAttachmentGrid'
import { ConfirmDialog } from './ConfirmDialog'
import ContextMenu, { type ContextMenuEntry } from './ContextMenu'
import InlineComposerEditor, { type InlineComposerEditorHandle } from './InlineComposerEditor'

type Queue = ReturnType<typeof pendingQueue>
type View = ReturnType<Queue['snapshot']>
const preview = (row: PendingSend) => composerDraftPreview(row.draft)
const action = 'fw-button fw-button-compact fw-button-ghost shrink-0 [@media(pointer:coarse)]:min-h-11'

/** Shares the composer editor and its attachment controls, with a private set of Files and undo history. */
function EditMessage({ row, queue, close }: { row: PendingSend; queue: Queue; close: () => void }) {
  const { t } = useI18n()
  const editor = useRef<InlineComposerEditorHandle>(null)
  const [draft, setDraft] = useState(row.draft)
  const [files] = useState(() => new Map(queue.attachments(row).map(({ ref, file }) => [ref, file])))
  const next = useRef(Math.max(0, ...row.draft.segments.map(s => s.type === 'attachment' ? Number(s.ref.slice('attachment'.length)) : 0)))
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  const [version, setVersion] = useState(0)
  const segments = draft.segments.filter((s): s is ComposerAttachmentSegment => s.type === 'attachment')
  useEffect(() => {
    editor.current?.focus()
    const prevent = (event: Event) => event.preventDefault()
    window.addEventListener(BEFORE_UPDATE_RELOAD, prevent)
    return () => window.removeEventListener(BEFORE_UPDATE_RELOAD, prevent)
  }, [])
  const save = async () => {
    const draft = editor.current!.flushForSubmit()
    const text = serializeComposerDraft(draft).trim()
    if (!text || isKnownCommand(text)) { setFailure(t('composer.pending.ordinary')); return }
    const attachments = draft.segments.flatMap(segment => {
      if (segment.type !== 'attachment') return []
      const file = files.get(segment.ref)
      return file ? [{ ref: segment.ref, file }] : []
    })
    setSaving(true)
    if (await queue.change(row, { draft, files: attachments })) close()
    else { setSaving(false); setFailure(t('composer.pending.changed')) }
  }
  return <div data-pending-edit className="p-2">
    <div className="text-fw-control font-semibold text-fw-text-strong">{t('composer.pending.editTitle')}</div>
    <div className="my-2 max-h-[32dvh] overflow-y-auto rounded-fw-control border border-fw-border bg-fw-surface-sunken">
      <ComposerAttachmentGrid key={version} attachments={segments} resolveFile={ref => files.get(ref)} disabled={saving}
        onOpen={ref => editor.current?.openAttachment(ref)} onRemove={ref => editor.current?.removeAttachment(ref)} />
      <InlineComposerEditor ref={editor} draftId={row.id} sessionId={queue.sessionId} disabled={saving} value={draft} placeholder=""
        onChange={setDraft} onBlur={() => {}} onCommandKeyDown={() => false}
        resolveAttachmentFile={ref => files.get(ref)}
        onReattachFile={(ref, file) => { files.set(ref, file); setVersion(value => value + 1) }}
        onAttachFiles={incoming => incoming.map(file => {
          const ref = `attachment${++next.current}`
          files.set(ref, file)
          return { type: 'attachment', ref, name: file.name, size: file.size, mimeType: file.type }
        })} />
    </div>
    {failure && <p role="alert" className="text-fw-small text-fw-danger">{failure}</p>}
    <div className="flex justify-end gap-2">
      <button type="button" className="fw-button fw-button-secondary [@media(pointer:coarse)]:min-h-11" disabled={saving} onClick={close}>{t('common.cancel')}</button>
      <button type="button" className="fw-button fw-button-primary [@media(pointer:coarse)]:min-h-11" disabled={saving} onClick={save}>{t('common.save')}</button>
    </div>
  </div>
}

export default function PendingMessages({ queue, view, hasMessage }: { queue: Queue; view: View; hasMessage: (id: string) => boolean }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [menu, setMenu] = useState<{ anchor: HTMLElement; row: PendingSend }>()
  const [editing, edit] = useState<PendingSend>()
  const [deleting, remove] = useState<PendingSend>()
  const [feedback, setFeedback] = useState('')
  const { offline, checking } = view
  const posting = view.rows[0]?.state === 'posting' ? view.rows[0].clientMessageId : undefined
  const [slow, setSlow] = useState<string>()
  useEffect(() => {
    if (!posting) return
    const timer = window.setTimeout(() => setSlow(posting), 800)
    return () => window.clearTimeout(timer)
  }, [posting])
  useEffect(() => {
    const row = editing ?? deleting
    if (!row) return
    queue.pause(row)
    return () => queue.pause()
  }, [queue, editing, deleting])
  const rows = view.rows.filter(row => !queue.sendingHere(row) || checking || (posting && slow === posting && !hasMessage(posting)))
  const head = rows[0]
  const failure = head?.failure
  const many = rows.length > 1
  if (view.denied) return <p role="alert" className="mb-2 text-fw-control text-fw-warning">{t('composer.pending.denied')}</p>
  if (!head && !editing) return null
  const status = (row: PendingSend) => {
    if (row.state === 'expired') return t('composer.pending.expired')
    if (row === head && checking) return t('composer.pending.checking')
    if (row.state === 'posting') return t('composer.pending.sending')
    if (needsCheck(row)) return t(offline ? 'composer.pending.checkOnline' : 'composer.pending.unknown')
    if (queue.missing(row)) return t('composer.pending.missing')
    if (row.state === 'failed') return t('composer.pending.failed')
    return t('composer.pending.queued')
  }
  const retry = head && head === view.rows[0] && !checking && !offline && !queue.sendingHere(head) && head.state !== 'expired' && (needsCheck(head) || !queue.missing(head))
    ? <button type="button" className={`${action} text-fw-accent`} onClick={() => queue.retry()} data-pending-retry>
      {t(needsCheck(head) ? 'composer.pending.check' : many ? 'composer.pending.resume' : head.attempt ? 'composer.pending.retry' : 'composer.pending.send')}
    </button> : null
  const entries: ContextMenuEntry[] = []
  if (menu) {
    const { row } = menu
    if (canEditPending(row)) entries.push({ key: 'edit', label: t('composer.pending.edit'), icon: <Pencil size={16} />, onSelect: () => edit(row) })
    entries.push({ key: 'copy', label: t('common.copy'), icon: <Copy size={16} />, onSelect: async () => {
      try { await copyTextToClipboard(preview(row)); setFeedback(t('common.copied')) }
      catch { setFeedback(t('timeline.copyRejected')) }
      window.setTimeout(() => setFeedback(''), 2000)
    } })
    if (!needsCheck(row)) entries.push({ key: 'delete', label: t('composer.pending.delete'), icon: <Trash2 size={16} />, danger: true,
      onSelect: () => remove(row) })
  }
  return <section data-pending-messages className="mb-2 rounded-fw-md border border-fw-border bg-fw-surface px-2 text-fw-control text-fw-text">
    {(failure?.kind === 'rejected' || failure?.kind === 'upload') && <div role="alert" className="break-words p-2 text-fw-small text-fw-warning">
      {failure.kind === 'upload' ? t('composer.pending.upload', { name: failure.fileName }) : failure.notify ? sendFailureText(failure, true) : t('composer.pending.rejected', { status: failure.status })}
      {failure.detail && <details className="text-fw-text-muted"><summary className="w-fit cursor-pointer">{t('timeline.notice.details')}</summary>
        <div className="max-h-[20dvh] overflow-auto whitespace-pre-wrap">{failure.detail}</div></details>}
    </div>}
    {feedback && <p role="status" className="pt-1 text-fw-small text-fw-text-muted">{feedback}</p>}
    {editing ? <EditMessage row={editing} queue={queue} close={() => edit(undefined)} /> : <>
      {many && <div className="flex items-center gap-2">
        <button type="button" data-pending-toggle aria-expanded={expanded} className={`${action} min-w-0 flex-1 justify-start`} onClick={() => setExpanded(!expanded)}>
          {expanded ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
          <span className="font-medium">{t('composer.pending.count', { count: formatCount(rows.length) })}</span>
          {!expanded && <span className="truncate text-fw-text-muted">{status(head)}</span>}
        </button>{retry}
      </div>}
      {(!many || expanded) && <div className="max-h-[25dvh] divide-y divide-fw-border overflow-y-auto overscroll-contain">
        {rows.map(row => {
          const mirrored = needsCheck(row) && row.clientMessageId && hasMessage(row.clientMessageId)
          const text = mirrored ? '' : preview(row)
          const expiration = queue.expiresAt(row)
          return <div key={row.id} data-pending-row={row.state} className="flex min-h-10 items-center gap-2 pl-1">
            <div className="min-w-0 flex-1">
              <div className="truncate" title={text}>{text}</div>
              {expiration - Date.now() < 86400000 && <div className="text-fw-small text-fw-warning">{t('composer.pending.until', { date: formatDateTime(expiration, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) })}</div>}
            </div>
            {row.delivery !== 'now' && <span role="img" className="shrink-0 text-fw-text-muted" aria-label={t(row.delivery === 'no-wake' ? 'composer.delivery.noWake' : 'composer.delivery.whenIdle')} data-tooltip>
              {row.delivery === 'no-wake' ? <BellOff size={15} /> : <Hourglass size={15} />}
            </span>}
            <span role="status" className={`shrink-0 text-fw-small ${row.state === 'failed' || queue.missing(row) ? 'text-fw-warning' : 'text-fw-text-muted'}`}>{status(row)}</span>
            {!many && retry}
            <button type="button" aria-label={t('composer.pending.options')} data-tooltip data-pending-menu aria-haspopup="menu" aria-expanded={menu?.row.id === row.id}
              className={`${action} fw-button-icon [@media(pointer:coarse)]:min-w-11`} onClick={event => setMenu({ row, anchor: event.currentTarget })}><Ellipsis size={16} /></button>
          </div>
        })}
      </div>}
    </>}
    <ContextMenu open={!!menu} anchor={menu?.anchor ?? null} preferredPlacement="bottom-end" entries={entries} onClose={() => setMenu(undefined)} />
    {deleting && <ConfirmDialog title={t('composer.pending.deleteTitle')} body={<p className="line-clamp-3 break-words">{preview(deleting)}</p>}
      confirmLabel={t('common.delete')} onClose={() => remove(undefined)} onConfirm={async () => {
        if (!await queue.change(deleting, null)) throw new Error(t('composer.pending.changed'))
      }} />}
  </section>
}
