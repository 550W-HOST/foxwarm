import { useId, useState } from 'react'
import { ConfirmDialog } from './ConfirmDialog'
import { useI18n } from '../i18n/react'

export type TaskCloseAction = 'complete' | 'cancel'

/** Confirms completing or cancelling a Task, with an optional result or reason. */
export default function TaskCloseDialog({ action, title, hasOwner, onSubmit, onClose }: {
  action: TaskCloseAction
  title: string
  hasOwner: boolean
  /** Saves; a rejection stays in the dialog as its error. */
  onSubmit: (text: string) => Promise<void>
  onClose: () => void
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const fieldId = useId()
  const complete = action === 'complete'
  return <ConfirmDialog
    title={t(complete ? 'tasks.complete.title' : 'tasks.cancel.title')}
    tone={complete ? 'default' : 'danger'}
    confirmLabel={t(complete ? 'tasks.complete.confirm' : 'tasks.cancel.confirm')}
    // "Cancel" beside "Cancel task" would be ambiguous.
    cancelLabel={complete ? undefined : t('tasks.cancel.keep')}
    onConfirm={() => onSubmit(text.trim())}
    onClose={onClose}
    body={<div data-task-close={action} className="space-y-3">
      <p className="font-medium text-fw-text-strong">{title}</p>
      {!complete && hasOwner && <p>{t('tasks.cancel.owner')}</p>}
      <div>
        <label htmlFor={fieldId} className="mb-1 block text-fw-control font-medium">{t(complete ? 'tasks.complete.result' : 'tasks.cancel.reason')}</label>
        <textarea id={fieldId} data-autofocus value={text} onChange={event => setText(event.target.value)} rows={3} maxLength={complete ? 20000 : 1000} className="fw-field py-1.5" style={{ height: 'auto' }} />
      </div>
    </div>}
  />
}
