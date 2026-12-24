import { useState } from 'react'
import { Archive } from 'lucide-react'
import { isMember } from '../memberAccess'
import { unarchiveSession } from '../sessionArchive'
import { useI18n } from '../i18n/react'

/** Above an archived Session's conversation: says so and takes it out of the archive. */
export default function ArchivedSessionBar({ sessionId }: { sessionId: string }) {
  const { t } = useI18n()
  const [state, setState] = useState<'idle' | 'saving' | 'done'>('idle')
  const [error, setError] = useState('')
  if (state === 'done') return null
  const unarchive = async () => {
    setState('saving'); setError('')
    try { await unarchiveSession(sessionId); setState('done') }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setState('idle') }
  }
  return <div data-chat-archived className="flex min-h-11 items-center gap-2 border-b border-fw-border bg-fw-surface-sunken px-4 py-1 text-fw-control text-fw-text-muted">
    <Archive aria-hidden="true" className="h-4 w-4 shrink-0" />
    <span className="min-w-0 flex-1">{error ? <span role="alert" className="text-fw-danger">{error}</span> : t('chat.archived')}</span>
    {!isMember() && <button type="button" data-chat-unarchive disabled={state === 'saving'} onClick={() => void unarchive()} className="fw-button fw-button-compact min-h-11 shrink-0 md:min-h-0">{t('sessionList.menu.unarchive')}</button>}
  </div>
}
