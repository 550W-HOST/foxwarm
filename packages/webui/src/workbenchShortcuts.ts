/**
 * The workbench's own keyboard shortcuts, after VS Code ([D-webui-workbench-shortcuts]): the
 * command modifier (Cmd on Apple platforms, Ctrl elsewhere) with B toggles the sidebar and with
 * Option/Alt+B the Session panel; in the Desktop app it closes the active tab with W, and on
 * Windows the window with Shift+W. Focused content that takes one of these keys keeps it: the
 * Code workbench runs in its own document, and xterm cancels the control keys it sends to the shell.
 */
import { isApplePlatform } from './terminalShortcuts'
import { readHostFrame, requestCloseWindow } from './windowFrame'

export type WorkbenchShortcut = 'toggle-sidebar' | 'toggle-session-panel' | 'close-tab' | 'close-window'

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

/**
 * The shortcut a keydown asks for, or null. Keys by physical position (`code`). A key something
 * already handled, part of IME composition, or typed with AltGraph (Windows reports AltGr as
 * Ctrl+Alt, and AltGr+B types a character on some layouts) is left alone. Control+Option+B also
 * toggles the Session panel on Apple platforms, because Chrome there opens its Bookmark Manager on
 * Cmd+Option+B. Shift+Cmd+W is left to the macOS app's Close Window menu item, which gets the keys
 * the page doesn't take. Repeats match too: the caller consumes them without acting, so that a
 * held key neither repeats the action nor falls through to the browser or the macOS menu bar.
 */
export function workbenchShortcut(event: ShortcutKey, platform: ShortcutPlatform): WorkbenchShortcut | null {
  if (event.type !== 'keydown' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return null
  if (!platform.apple && event.getModifierState?.('AltGraph')) return null
  const command = platform.apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
  if (event.code === 'KeyB' && !event.shiftKey) {
    if (command) return event.altKey ? 'toggle-session-panel' : 'toggle-sidebar'
    if (platform.apple && event.ctrlKey && event.altKey && !event.metaKey) return 'toggle-session-panel'
    return null
  }
  if (event.code === 'KeyW' && command && !event.altKey && platform.desktopHost) {
    if (!event.shiftKey) return 'close-tab'
    if (!platform.apple) return 'close-window'
  }
  return null
}

/** A shortcut as the platform names its keys, for tooltips and menus. */
export function workbenchShortcutLabel(shortcut: 'toggle-sidebar' | 'toggle-session-panel', platform: ShortcutPlatform = shortcutPlatform()): string {
  if (shortcut === 'toggle-sidebar') return platform.apple ? 'Cmd+B' : 'Ctrl+B'
  if (!platform.apple) return 'Ctrl+Alt+B'
  // In a browser Cmd+Option+B may open Chrome's Bookmark Manager; the Desktop app has no such key.
  return platform.desktopHost ? 'Cmd+Option+B' : 'Ctrl+Option+B'
}

/**
 * Ctrl+Shift+W in a same-origin frame of a Windows Desktop window (the embedded Code workbench,
 * whose keys never reach the WebUI) closes that window when the frame leaves the key alone.
 * Returns a function that removes the listener.
 */
export function listenForCloseWindow(frame: Window | null | undefined): () => void {
  if (!frame) return () => {}
  const onKeyDown = (event: KeyboardEvent) => {
    if (workbenchShortcut(event, shortcutPlatform()) !== 'close-window') return
    event.preventDefault()
    if (!event.repeat) requestCloseWindow()
  }
  try {
    frame.addEventListener('keydown', onKeyDown)
  } catch {
    return () => {}
  }
  return () => { try { frame.removeEventListener('keydown', onKeyDown) } catch {} }
}
