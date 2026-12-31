import { useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Eye, Square, X } from 'lucide-react'
import Chat from './Chat'
import { useI18n } from '../i18n/react'
import type { SendKeyMode } from '../chatPreferences'
import type { ProgressState, SubtreeSession } from '../simpleTopic'
import { ChildViewContext } from '../plainPresentation'
import { useWorkStop } from '../simpleBackground'

/**
 * A background conversation, read-only: a side panel on wide screens, a full-screen sheet on
 * phones. It shows the brief the work got from the topic, its steps (open while it runs, folded
 * once it is done) and the result it handed back. Stop, while it runs (the sidebar row's Stop,
 * shared), and Close are its only actions; questions and approvals are answered from the topic's
 * dock.
 */
export default function ChildConversationPanel({ session, name, state, stateLabel, isMobile, sendKeyMode, onClose }: {
  session: SubtreeSession
  name: string
  state: ProgressState
  stateLabel: string
  isMobile: boolean
  sendKeyMode: SendKeyMode
  onClose: () => void
}) {
  const { t } = useI18n()
  const closeRef = useRef<HTMLButtonElement | null>(null)
  const { available, stopping, failed: stopFailed, stop } = useWorkStop(session)
  const sessionId = session.id
  const parentSessionId = session.parentSessionId
  useEffect(() => {
    closeRef.current?.focus()
    const handleKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) onClose() }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [onClose])
  const view = useMemo(() => ({ parentSessionId: parentSessionId ?? null, activitiesExpanded: state !== 'done' }), [parentSessionId, state])
  return createPortal(
    <div data-child-view={sessionId} className={`fixed z-40 flex ${isMobile ? 'foxwarm-fixed-viewport-shell inset-x-0' : 'inset-y-0 right-0 w-[min(40rem,48vw)] pl-0'}`}>
      <aside role="dialog" aria-label={t('simple.child.label', { name })} className={`flex min-w-0 flex-1 flex-col overflow-hidden bg-fw-canvas ${isMobile ? 'foxwarm-safe-area-shell' : 'border-l border-fw-border pr-[var(--foxwarm-safe-area-right)] pt-[var(--foxwarm-safe-area-top)] shadow-2xl'}`}>
        <header className="flex shrink-0 items-center gap-2 border-b border-fw-border px-3 py-2" data-frame-row="inline" data-frame-drag>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-fw-text-strong">{name}</div>
            <div className="flex items-center gap-1.5 text-xs text-fw-text-muted">
              <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('simple.child.viewOnly')}</span>
              <span aria-hidden="true">·</span>
              <span data-child-view-state>{stopping ? t('simple.sidebar.stopping') : stateLabel}</span>
              {stopFailed && <span role="alert" className="text-fw-danger">{t('simple.child.stopFailed')}</span>}
            </div>
          </div>
          {available && <button type="button" data-child-view-stop disabled={stopping} onClick={stop}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-fw-border px-3 text-sm text-fw-text-strong hover:border-fw-danger-border hover:bg-fw-danger-surface hover:text-fw-danger disabled:opacity-50">
            <Square className="h-3 w-3 fill-current" aria-hidden="true" />{t('simple.child.stop')}
          </button>}
          <button ref={closeRef} type="button" data-child-view-close onClick={onClose} aria-label={t('common.close')} data-tooltip
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text hover:bg-fw-hover">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </header>
        <div className="min-h-0 flex-1">
          <ChildViewContext.Provider value={view}>
            <Chat key={sessionId} sessionId={sessionId} canonicalSessionId={sessionId} sessionDisplayName={name} surface="readonly" sendKeyMode={sendKeyMode}
              timelineView="conversation" showUsageBadge={false} showInterAgentMessages={false} showCommentary={false} showUserMessageMetadata={false} />
          </ChildViewContext.Provider>
        </div>
      </aside>
    </div>,
    document.body,
  )
}
