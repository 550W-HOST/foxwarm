/**
 * The workbench's own keyboard shortcuts, after VS Code ([D-webui-workbench-shortcuts]): the
 * command modifier (Cmd on Apple platforms, Ctrl elsewhere) with B toggles the sidebar and with
 * Option/Alt+B the Session panel, with K opens global search, and in the Desktop app it closes the
 * active tab with W. Focused content that takes one of these keys keeps it: the Code workbench runs
 * in its own document, and xterm cancels the control keys it sends to the shell. The window
 * command, Ctrl+Shift+W in the Windows app, is separate: it works in every WebUI root of the window.
 */
import { isApplePlatform } from './terminalShortcuts'
import { readHostFrame, requestCloseWindow } from './windowFrame'

export type WorkbenchShortcut = 'toggle-sidebar' | 'toggle-session-panel' | 'close-tab' | 'open-search'

export interface ShortcutPlatform {
  /** Cmd is the command modifier. */
  apple: boolean
  /** A Desktop host frames the page, so Ctrl/Cmd+W reaches it instead of closing a browser tab. */
  desktopHost: boolean
}

type ShortcutKey = Pick<KeyboardEvent, 'type' | 'code' | 'ctrlKey' | 'altKey' | 'metaKey' | 'shiftKey'>
  & Partial<Pick<KeyboardEvent, 'defaultPrevented' | 'isComposing' | 'keyCode'>> & { getModifierState?: (key: string) => boolean }

/** The page's platform: the Desktop host's when one frames it, otherwise the browser's. */
export function shortcutPlatform(): ShortcutPlatform {
  const host = readHostFrame()
  return { apple: host ? host.platform === 'macos' : isApplePlatform(), desktopHost: !!host }
}

// Part of IME composition, or typed with AltGraph: Windows reports AltGr as Ctrl+Alt, and AltGr+B
// types a character on some layouts.
const typing = (event: ShortcutKey, platform: ShortcutPlatform) =>
  event.isComposing || event.keyCode === 229 || (!platform.apple && !!event.getModifierState?.('AltGraph'))

/**
 * The workbench shortcut a keydown asks for, or null. Keys by physical position (`code`), and
 * leaves alone a key something already handled or one being typed (`typing`). Control+Option+B
 * also toggles the Session panel on Apple platforms, because Chrome there opens its Bookmark
 * Manager on Cmd+Option+B. Repeats match too: the caller consumes them without acting, so that a
 * held key neither repeats the action nor falls through to the browser or the macOS menu bar.
 */
export function workbenchShortcut(event: ShortcutKey, platform: ShortcutPlatform): WorkbenchShortcut | null {
  if (event.type !== 'keydown' || event.defaultPrevented || typing(event, platform)) return null
  const command = platform.apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (event.code === 'KeyB' && !event.shiftKey) {
    if (command) return event.altKey ? 'toggle-session-panel' : 'toggle-sidebar'
    if (platform.apple && event.ctrlKey && event.altKey && !event.metaKey) return 'toggle-session-panel'
    return null
  }
  if (event.code === 'KeyW' && command && !event.altKey && !event.shiftKey && platform.desktopHost) return 'close-tab'
  if (event.code === 'KeyK' && command && !event.altKey && !event.shiftKey) return 'open-search'
  return null
}

/**
 * Whether focus is in a terminal. It keeps Ctrl/Cmd+K: off macOS xterm sends Ctrl+K to the shell
 * (and has handled it), and on macOS Cmd+K is the terminal's to clear it.
 */
export function terminalFocused(doc: Document = document): boolean {
  return !!doc.activeElement?.closest('.xterm')
}

/**
 * Whether a keydown is the Windows app's window command, Ctrl+Shift+W. The macOS app's File ›
 * Close Window gets Shift+Cmd+W itself, and a browser keeps the key.
 */
export function isCloseWindowShortcut(event: ShortcutKey, platform: ShortcutPlatform): boolean {
  return event.type === 'keydown' && event.code === 'KeyW' && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey
    && !platform.apple && platform.desktopHost && !typing(event, platform)
}

const MODAL = '[aria-modal="true"], dialog:modal'
const POPOVER_UI = 'dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'

// Rendered and not hidden: a workbench tab that isn't shown keeps its content with visibility hidden.
const shown = (element: Element) => element.getClientRects().length > 0
  && element.ownerDocument.defaultView?.getComputedStyle(element).visibility !== 'hidden'

/**
 * While a modal dialog is shown, wherever focus is (it reaches the dialog a moment after it
 * opens, and a click on the dialog's blank space moves it to the body), or while focus is in a
 * popover dialog, menu or listbox, the workbench layout shortcuts do nothing, so that a form
 * isn't unmounted with its draft or a tab closed under it.
 */
export function modalUiActive(doc: Document = document): boolean {
  for (const modal of doc.querySelectorAll(MODAL)) if (shown(modal)) return true
  const focused = doc.activeElement
  return !!focused && focused !== doc.body && !!focused.closest(POPOVER_UI)
}

/** The mouse's back and forward buttons. A press with one moves through history, not focus. */
export const isHistoryButton = (button: number) => button === 3 || button === 4

/** A shortcut as the platform names its keys, for tooltips and menus. */
export function workbenchShortcutLabel(shortcut: 'toggle-sidebar' | 'toggle-session-panel' | 'open-search' | 'find-in-chat', platform: ShortcutPlatform = shortcutPlatform()): string {
  if (shortcut === 'toggle-sidebar') return platform.apple ? 'Cmd+B' : 'Ctrl+B'
  if (shortcut === 'open-search') return platform.apple ? 'Cmd+K' : 'Ctrl+K'
  if (shortcut === 'find-in-chat') return platform.apple ? 'Cmd+F' : 'Ctrl+F'
  if (!platform.apple) return 'Ctrl+Alt+B'
  // In a browser Cmd+Option+B may open Chrome's Bookmark Manager; the Desktop app has no such key.
  return platform.desktopHost ? 'Cmd+Option+B' : 'Ctrl+Option+B'
}

/**
 * The window command for every WebUI root of a Windows app window, in the capture phase so that
 * a dialog stopping its keys doesn't block it. The page has the only say: the host never sees keys.
 */
export function installWindowShortcuts(): void {
  window.addEventListener('keydown', event => {
    if (!isCloseWindowShortcut(event, shortcutPlatform())) return
    event.preventDefault()
    if (!event.repeat) requestCloseWindow()
  }, true)
}

/**
 * Ctrl+Shift+W in a same-origin frame of a Windows app window (the embedded Code workbench, whose
 * keys never reach the WebUI) closes the window, once the frame has had the key and left it alone:
 * Code decides in its own keydown listeners, for a binding or a pending chord. Returns a function
 * that removes the listener.
 */
export function listenForCloseWindow(frame: Window | null | undefined): () => void {
  if (!frame) return () => {}
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.repeat || !isCloseWindowShortcut(event, shortcutPlatform())) return
    setTimeout(() => { if (!event.defaultPrevented) requestCloseWindow() })
  }
  try {
    frame.addEventListener('keydown', onKeyDown)
  } catch {
    return () => {}
  }
  return () => { try { frame.removeEventListener('keydown', onKeyDown) } catch {} }
}
