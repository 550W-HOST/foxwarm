// The Chat below its header: the conversation column and, at its right, the Session panel, docked
// beside the conversation or floating over it. Resizing renders only this component, not the
// conversation inside it.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { SESSION_PANEL_MAX_WIDTH, SESSION_PANEL_MIN_CONVERSATION_WIDTH, SESSION_PANEL_MIN_WIDTH, SESSION_PANEL_PEEK, clampSessionPanelWidth, sessionPanelDocks, useSessionPanelPreference } from '../sessionPanel'
import { SessionQuestionsContext } from '../sessionQuestionsState'
import { useI18n } from '../i18n/react'
import { MessageQuoteContext } from './MessageQuote'
import { QuestionCardRevealContext } from './QuestionCard'
import ResizeCommit from './ResizeCommit'
import { ReviewBlockContext } from './SessionReviewBar'

export type SessionPanelMode = 'docked' | 'floating'

/** The panel shows other Sessions' requests: this Chat's own dock, cards, quotes and review stay out of it. */
function OutsideConversation({ children }: { children: ReactNode }) {
  return <SessionQuestionsContext.Provider value={null}>
    <QuestionCardRevealContext.Provider value={null}>
      <ReviewBlockContext.Provider value={null}>
        <MessageQuoteContext.Provider value={null}>{children}</MessageQuoteContext.Provider>
      </ReviewBlockContext.Provider>
    </QuestionCardRevealContext.Provider>
  </SessionQuestionsContext.Provider>
}

export default function SessionPanelLayout({ enabled, mode, panel, toggleRef, conversationRef, onDocksChange, onCloseFloating, beforeResize, afterResize, children }: {
  /** Whether this Chat has a Session panel. */
  enabled: boolean
  mode: SessionPanelMode | null
  panel: ReactNode
  /** The header's panel button. */
  toggleRef: RefObject<HTMLButtonElement>
  conversationRef: RefObject<HTMLDivElement>
  /** The Chat's width allows, or no longer allows, docking the panel. */
  onDocksChange: (docks: boolean) => void
  onCloseFloating: () => void
  /** Around a commit that changes the conversation's width: before with the old layout, after with the new one. */
  beforeResize: () => void
  afterResize: () => void
  children: ReactNode
}) {
  const { t } = useI18n()
  const [preference, updatePreference] = useSessionPanelPreference()
  const rowRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [rowWidth, setRowWidth] = useState(0)
  const [dragWidth, setDragWidth] = useState<number | null>(null)

  useLayoutEffect(() => {
    const row = rowRef.current
    if (!enabled || !row) return
    const measure = () => {
      const width = row.clientWidth
      // Hidden panes keep their last layout until they have a measurable size.
      if (width <= 0) return
      setRowWidth(width)
      onDocksChange(sessionPanelDocks(width))
    }
    measure()
    // Before this frame paints, so a pane being resized never shows the panel at its old width.
    const observer = new ResizeObserver(() => flushSync(measure))
    observer.observe(row)
    return () => observer.disconnect()
  }, [enabled, onDocksChange])

  useEffect(() => {
    if (mode !== 'floating') return
    const conversation = conversationRef.current
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const focused = document.activeElement
      if (event.key !== 'Escape' || event.defaultPrevented || !focused) return
      if (!panelRef.current?.contains(focused) && focused !== toggleRef.current) return
      event.preventDefault()
      onCloseFloating()
      toggleRef.current?.focus({ preventScroll: true })
    }
    conversation?.addEventListener('pointerdown', onCloseFloating)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      conversation?.removeEventListener('pointerdown', onCloseFloating)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [mode, conversationRef, toggleRef, onCloseFloating])

  // What this Chat has room for; the stored width stays as the user set it.
  const maxWidth = Math.min(SESSION_PANEL_MAX_WIDTH, rowWidth - (mode === 'docked' ? SESSION_PANEL_MIN_CONVERSATION_WIDTH : SESSION_PANEL_PEEK))
  const width = Math.min(dragWidth ?? preference.width, maxWidth)

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const startX = event.clientX
    let latest = width
    handle.setPointerCapture(event.pointerId)
    const move = (next: PointerEvent) => {
      latest = Math.min(clampSessionPanelWidth(width + startX - next.clientX), maxWidth)
      setDragWidth(latest)
    }
    const end = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('lostpointercapture', end)
      setDragWidth(null)
      // Released where it started, the stored width stays, even one this Chat has no room for.
      if (latest !== width) updatePreference({ width: latest })
    }
    handle.addEventListener('pointermove', move)
    // Follows every pointerup and pointercancel.
    handle.addEventListener('lostpointercapture', end)
  }
  const resizeByKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowLeft' ? 16 : event.key === 'ArrowRight' ? -16 : 0
    if (!step) return
    event.preventDefault()
    updatePreference({ width: Math.min(clampSessionPanelWidth(width + step), maxWidth) })
  }

  return (
    <div ref={rowRef} className="relative flex min-h-0 flex-1">
      <ResizeCommit revision={mode === 'docked' ? width : 0} before={beforeResize} after={afterResize}>
        <div ref={conversationRef} data-chat-conversation className="foxwarm-chat-conversation relative flex min-w-0 flex-1 flex-col">{children}</div>
        {mode && (
          <div ref={panelRef} data-session-panel-frame={mode} style={{ width }}
            className={`z-30 shrink-0 border-l border-fw-border ${mode === 'docked' ? 'relative' : 'absolute inset-y-0 right-0 shadow-fw-float'}`}>
            <OutsideConversation>{panel}</OutsideConversation>
            <div role="separator" aria-orientation="vertical" aria-label={t('sessionPanel.resize')} tabIndex={0}
              aria-valuenow={width} aria-valuemin={Math.min(SESSION_PANEL_MIN_WIDTH, maxWidth)} aria-valuemax={maxWidth}
              data-session-panel-resize onPointerDown={startResize} onKeyDown={resizeByKey}
              className="absolute inset-y-0 -left-1 z-10 w-1.5 cursor-col-resize touch-none bg-transparent transition-colors duration-fw hover:bg-fw-accent/40 focus:outline-none focus-visible:bg-fw-accent/40" />
          </div>
        )}
      </ResizeCommit>
    </div>
  )
}
