// Unsent comments on documents, shown in the composer of the Session they go to.
import { useEffect, useRef, useState } from 'react'
import { MessageSquareText, X } from 'lucide-react'
import { removeNotes, type DocNote } from '../docNotes'
import { useI18n } from '../i18n/react'
import { ConfirmDialog } from './ConfirmDialog'
import { NoteList } from './DocNotes'

export default function ComposerNotes({ session, notes }: { session: string; notes: readonly DocNote[] }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [clearing, setClearing] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => { setOpen(false) }, [session])
  useEffect(() => {
    if (!open) return
    const press = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', press, true)
    return () => document.removeEventListener('pointerdown', press, true)
  }, [open])
  if (!notes.length) return null
  return <div ref={root} data-composer-notes className="relative mx-2 mb-1 mt-1 w-fit max-w-full" onKeyDown={event => { if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false) } }}>
    {open && <div className="fw-popover absolute bottom-full left-0 z-20 mb-2 max-h-[min(24rem,50vh)] w-[440px] max-w-[calc(100vw-3rem)] overflow-y-auto"><NoteList session={session} notes={notes} named /></div>}
    <div className="flex items-center rounded-fw-md border border-fw-border bg-fw-surface">
      <button type="button" data-composer-notes-toggle aria-expanded={open} onClick={() => setOpen(!open)} className="fw-button fw-button-ghost">
        <MessageSquareText size={15} aria-hidden="true" className="text-fw-accent" />{t('notes.count', { count: notes.length })}
      </button>
      <button type="button" aria-label={t('notes.clear')} data-tooltip onClick={() => setClearing(true)} className="fw-button fw-button-ghost fw-button-icon"><X size={14} aria-hidden="true" /></button>
    </div>
    {clearing && <ConfirmDialog title={t('notes.clearTitle')} body={t('notes.clearBody')} confirmLabel={t('common.delete')} onConfirm={() => { removeNotes(session, new Set(notes.map(note => note.id))) }} onClose={() => setClearing(false)} />}
  </div>
}
