import { EditorView } from '@codemirror/view'
import { isPrimaryPointerCoarse } from './pointerQueries'

/** Focuses the Session's composer once its Chat shows, unless `current` stops holding before. */
export type FocusComposer = (sessionId: string, current?: () => boolean) => void

/**
 * Starts moving focus to the composer of a Session the user opens from search. Call it with the
 * press or key that opens the Session, and the returned function once the Session's ID is known
 * and its Chat is opening. A press, focus or window switch anywhere until then gives it up, so
 * focus stays where the user put it. On a touch device it does nothing: focus would raise the
 * on-screen keyboard.
 */
export function beginComposerFocus(): FocusComposer {
  if (isPrimaryPointerCoarse()) return () => {}
  const waiting = new AbortController()
  const { signal } = waiting
  const giveUp = () => waiting.abort()
  document.addEventListener('pointerdown', giveUp, { capture: true, signal })
  document.addEventListener('focusin', giveUp, { capture: true, signal })
  window.addEventListener('blur', giveUp, { signal })
  return (sessionId, current = () => true) => {
    const selector = `.foxwarm-chat-root[data-chat-session-id="${CSS.escape(sessionId)}"] .foxwarm-chat-composer .cm-content`
    const attempt = () => {
      if (signal.aborted) return
      if (!current()) { giveUp(); return }
      const content = document.querySelector<HTMLElement>(selector)
      // CodeMirror's own focus keeps its caret and doesn't scroll.
      if (content) EditorView.findFromDOM(content)?.focus()
      // A pane takes no focus while it is still being placed or is switching its content.
      if (content && (document.activeElement === content || !content.isContentEditable)) giveUp()
      else requestAnimationFrame(attempt)
    }
    requestAnimationFrame(attempt)
  }
}
