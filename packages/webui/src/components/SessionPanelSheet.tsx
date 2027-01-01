import { ArrowLeft, ExternalLink, X } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { API_BASE_PATH } from '../config'
import { formatAge } from '../i18n/format'
import { useI18n } from '../i18n/react'
import { useMenuDismissal } from './menuPositioning'
import BottomSheet from './BottomSheet'
import { TaskStatusBadge } from './StatusBadge'

interface PanelTaskDetails {
  task: { id: string; title: string; status: string; description?: string | null; result?: string | null; reason?: string | null; ownerSessionId?: string | null; updatedAt: number }
  notes: { text: string; createdAt: number }[]
}

/** A Task read in the panel; changing it is the Tasks page's. */
export function PanelTaskDetails({ taskId, ownerName, onOpenSession, onOpenPage }: {
  taskId: string
  ownerName: (sessionId: string) => string
  onOpenSession: (sessionId: string) => void
  onOpenPage?: () => void
}) {
  const { t } = useI18n()
  const [details, setDetails] = useState<PanelTaskDetails | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setDetails(null)
    setFailed(false)
    void fetch(`${API_BASE_PATH}/tasks/${encodeURIComponent(taskId)}`, { signal: controller.signal })
      .then(async response => { if (!response.ok) throw new Error('Task unavailable'); setDetails(await response.json() as PanelTaskDetails) })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [taskId])
  if (failed) return <p role="alert" className="px-5 py-4 text-fw-ui text-fw-danger">{t('sessionPanel.unavailable')}</p>
  if (!details) return <p role="status" className="px-5 py-4 text-fw-ui text-fw-text-muted">{t('common.loading')}</p>
  const { task, notes } = details
  const field = (label: string, value: ReactNode) => <div><dt className="mb-0.5 text-fw-small text-fw-text-muted">{label}</dt><dd className="m-0 whitespace-pre-wrap break-words text-fw-ui text-fw-text [overflow-wrap:anywhere]">{value}</dd></div>
  return <div data-session-panel-task-details={task.id} className="space-y-4 px-5 pb-5 pt-3">
    <div>
      <TaskStatusBadge status={task.status as never} />
      <h3 className="mt-1.5 break-words text-fw-title font-semibold text-fw-text-strong">{task.title}</h3>
    </div>
    <dl className="space-y-3">
      {task.result && field(t('tasks.field.result'), task.result)}
      {task.description && field(t('tasks.field.description'), task.description)}
      {field(t('tasks.field.owner'), task.ownerSessionId
        ? <button type="button" onClick={() => onOpenSession(task.ownerSessionId!)} className="min-h-11 text-left font-medium text-fw-accent">{ownerName(task.ownerSessionId)}</button>
        : t('tasks.unassigned'))}
      {notes.length > 0 && <div><dt className="mb-1 text-fw-small text-fw-text-muted">{t('tasks.notes.title')}</dt>
        {notes.map((note, index) => <dd key={index} className="m-0 mb-2 whitespace-pre-wrap break-words text-fw-ui text-fw-text [overflow-wrap:anywhere]">{note.text}<span className="block text-fw-small text-fw-text-muted">{formatAge(note.createdAt, Date.now())}</span></dd>)}</div>}
    </dl>
    {onOpenPage && <button type="button" onClick={onOpenPage} className="fw-button min-h-11 w-full justify-center"><ExternalLink size={16} aria-hidden="true" />{t('sessionPanel.task.openPage')}</button>}
  </div>
}

/** The phone's Session panel: a sheet over the conversation, whose heading leads back out of a Task. */
export default function SessionPanelSheet({ title, label, inside, still, onClose, children }: {
  title: string
  label: string
  /** A Task is shown in it: its heading goes back to the lists. */
  inside: boolean
  /** It was already open below what has just closed. */
  still: boolean
  onClose: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const panelRef = useRef<HTMLDivElement>(null), backdropRef = useRef<HTMLDivElement>(null)
  useMenuDismissal({ open: true, menuRef: panelRef, insideRefs: [backdropRef], onDismiss: onClose, resize: false })
  return <BottomSheet panelRef={panelRef} backdropRef={backdropRef} focusPanel onClose={onClose} aria-label={label} data-session-panel-sheet=""
    className={`foxwarm-session-panel-sheet ${still ? '!animate-none' : ''}`}
    heading={<div className="flex h-12 shrink-0 items-center gap-1 border-b border-fw-border pl-2 pr-1">
      {inside ? <button type="button" data-session-panel-back onClick={onClose} aria-label={t('sessionPanel.backToPanel')} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-fw-text-strong"><ArrowLeft size={20} /></button> : <span className="w-3 shrink-0" />}
      <h2 className="min-w-0 flex-1 truncate text-fw-ui font-semibold text-fw-text-strong">{title}</h2>
      {!inside && <button type="button" data-session-panel-close onClick={onClose} aria-label={t('common.close')} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-fw-text-muted"><X size={20} /></button>}
    </div>}>{children}</BottomSheet>
}
