import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Eye, X } from 'lucide-react'
import Chat from './Chat'
import { useI18n } from '../i18n/react'
import type { SendKeyMode } from '../chatPreferences'

/**
 * A background conversation, read-only: a side panel on wide screens, a full-screen sheet on
 * phones. It has no composer and no control that acts on the conversation; closing is its only
 * action. Questions and approvals of that conversation are answered from the topic's dock.
 */
export default function ChildConversationPanel({ sessionId, name, stateLabel, isMobile, sendKeyMode, onClose }: {
  sessionId: string
  name: string
  stateLabel: string
  isMobile: boolean
  sendKeyMode: SendKeyMode
  onClose: () => void
}) {
  const { t } = useI18n()
  const closeRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    closeRef.current?.focus()
    const handleKey = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) onClose() }
    document.addEventListener('keydown', handleKey)
    return () => document.removeEventListener('keydown', handleKey)
  }, [onClose])
  return createPortal(
    <div data-child-view={sessionId} className={`fixed z-40 flex ${isMobile ? 'inset-0' : 'inset-y-0 right-0 w-[min(40rem,48vw)] pl-0'}`}>
      <aside role="dialog" aria-label={t('simple.child.label', { name })} className={`flex min-w-0 flex-1 flex-col overflow-hidden bg-fw-canvas ${isMobile ? '' : 'border-l border-fw-border shadow-2xl'}`}>
        <header className="flex shrink-0 items-center gap-2 border-b border-fw-border px-3 py-2" data-frame-row="inline" data-frame-drag>
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-fw-text-strong">{name}</div>
            <div className="flex items-center gap-1.5 text-xs text-fw-text-muted">
              <Eye className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('simple.child.viewOnly')}</span>
              <span aria-hidden="true">·</span>
              <span data-child-view-state>{stateLabel}</span>
            </div>
          </div>
          <button ref={closeRef} type="button" data-child-view-close onClick={onClose} aria-label={t('common.close')} title={t('common.close')}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-fw-text hover:bg-fw-hover">
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </header>
        <div className="min-h-0 flex-1">
          <Chat key={sessionId} sessionId={sessionId} canonicalSessionId={sessionId} sessionDisplayName={name} surface="readonly" sendKeyMode={sendKeyMode}
            timelineView="conversation" showUsageBadge={false} showInterAgentMessages={false} showCommentary={false} showUserMessageMetadata={false} />
        </div>
      </aside>
    </div>,
    document.body,
  )
}
