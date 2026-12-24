import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const { workbenchShortcut, workbenchShortcutLabel, isCloseWindowShortcut, modalUiActive, isHistoryButton, terminalFocused } = await loadTypeScriptModule('../src/workbenchShortcuts.ts')

const windows = { apple: false, desktopHost: true }
const mac = { apple: true, desktopHost: true }
const browser = { apple: false, desktopHost: false }
const macBrowser = { apple: true, desktopHost: false }
const key = (code, modifiers = {}, extra = {}) => ({ type: 'keydown', code, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, getModifierState: () => false, ...modifiers, ...extra })

test('the command modifier with B toggles the sidebar and with Alt/Option+B the Session panel', () => {
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true }), windows), 'toggle-sidebar')
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true }), browser), 'toggle-sidebar')
  assert.equal(workbenchShortcut(key('KeyB', { metaKey: true }), mac), 'toggle-sidebar')
  assert.equal(workbenchShortcut(key('KeyB', { metaKey: true }), macBrowser), 'toggle-sidebar')
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true, altKey: true }), windows), 'toggle-session-panel')
  assert.equal(workbenchShortcut(key('KeyB', { metaKey: true, altKey: true }), mac), 'toggle-session-panel')
  // Control+Option+B stays on Apple platforms, where Chrome takes Cmd+Option+B.
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true, altKey: true }), macBrowser), 'toggle-session-panel')
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true, altKey: true }), mac), 'toggle-session-panel')
  // The other platform's modifier, Shift (the browsers' bookmarks bar) or both modifiers do nothing.
  assert.equal(workbenchShortcut(key('KeyB', { metaKey: true }), windows), null)
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true }), mac), null)
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true, shiftKey: true }), windows), null)
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true, metaKey: true }), mac), null)
})

test('a handled key, IME composition and AltGraph are left alone; repeats still match', () => {
  const ctrlB = { ctrlKey: true }
  assert.equal(workbenchShortcut(key('KeyB', ctrlB, { defaultPrevented: true }), windows), null)
  assert.equal(workbenchShortcut(key('KeyB', ctrlB, { isComposing: true }), windows), null)
  assert.equal(workbenchShortcut(key('KeyB', ctrlB, { keyCode: 229 }), windows), null)
  assert.equal(workbenchShortcut(key('KeyB', { ctrlKey: true, altKey: true }, { getModifierState: name => name === 'AltGraph' }), windows), null)
  assert.equal(workbenchShortcut(key('KeyB', ctrlB, { repeat: true }), windows), 'toggle-sidebar')
  assert.equal(workbenchShortcut({ ...key('KeyB', ctrlB), type: 'keyup' }, windows), null)
})

test('W closes the tab only under a Desktop host', () => {
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true }), windows), 'close-tab')
  assert.equal(workbenchShortcut(key('KeyW', { metaKey: true }), mac), 'close-tab')
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true }), browser), null)
  assert.equal(workbenchShortcut(key('KeyW', { metaKey: true }), macBrowser), null)
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true }), mac), null)
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true, altKey: true }), windows), null)
  // Shift+W is the window command, not a layout shortcut.
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true, shiftKey: true }), windows), null)
  assert.equal(workbenchShortcut(key('KeyW', { metaKey: true, shiftKey: true }), mac), null)
})

test('the command modifier with K opens global search everywhere, except when already handled', () => {
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true }), browser), 'open-search')
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true }), windows), 'open-search')
  assert.equal(workbenchShortcut(key('KeyK', { metaKey: true }), mac), 'open-search')
  assert.equal(workbenchShortcut(key('KeyK', { metaKey: true }), macBrowser), 'open-search')
  // Control+K on Apple platforms stays the text fields' kill-line; Shift and Alt variants are left alone.
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true }), mac), null)
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true, shiftKey: true }), browser), null)
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true, altKey: true }), browser), null)
  // xterm sends Ctrl+K to the shell and cancels it; IME composition and AltGraph type.
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true }, { defaultPrevented: true }), browser), null)
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true }, { isComposing: true }), browser), null)
  assert.equal(workbenchShortcut(key('KeyK', { ctrlKey: true, altKey: true }, { getModifierState: name => name === 'AltGraph' }), windows), null)
})

test('focus in a terminal keeps the search key', () => {
  const doc = inTerminal => ({ activeElement: { closest: selector => selector === '.xterm' && inTerminal ? {} : null } })
  assert.equal(terminalFocused(doc(true)), true)
  assert.equal(terminalFocused(doc(false)), false)
  assert.equal(terminalFocused({ activeElement: null }), false)
})

test('Ctrl+Shift+W is the window command in the Windows app only, even when already handled', () => {
  const ctrlShiftW = key('KeyW', { ctrlKey: true, shiftKey: true })
  assert.equal(isCloseWindowShortcut(ctrlShiftW, windows), true)
  // A dialog that cancels every key doesn't block it.
  assert.equal(isCloseWindowShortcut({ ...ctrlShiftW, defaultPrevented: true }, windows), true)
  // macOS: the Close Window menu item gets Shift+Cmd+W. A browser keeps the key.
  assert.equal(isCloseWindowShortcut(key('KeyW', { metaKey: true, shiftKey: true }), mac), false)
  assert.equal(isCloseWindowShortcut(ctrlShiftW, browser), false)
  assert.equal(isCloseWindowShortcut(key('KeyW', { ctrlKey: true }), windows), false)
  assert.equal(isCloseWindowShortcut(key('KeyW', { ctrlKey: true, shiftKey: true, altKey: true }), windows), false)
  assert.equal(isCloseWindowShortcut({ ...ctrlShiftW, isComposing: true }, windows), false)
  assert.equal(isCloseWindowShortcut({ ...ctrlShiftW, keyCode: 229 }, windows), false)
  assert.equal(isCloseWindowShortcut({ ...ctrlShiftW, getModifierState: name => name === 'AltGraph' }, windows), false)
})

test('a shown modal dialog, or focus in a popover form, turns the layout shortcuts off', () => {
  // focused: the selector of the focused element's popover ancestor, null for none, or 'body'.
  // modals: the modal dialogs in the document, each with its rects and computed visibility.
  const doc = (focused, modals = []) => {
    const view = { getComputedStyle: element => ({ visibility: element.visibility }) }
    const body = { closest: () => null }
    return {
      body,
      activeElement: focused === 'body' ? body : { closest: query => focused && query.split(', ').includes(focused) ? {} : null },
      querySelectorAll: () => modals.map(modal => ({ ownerDocument: { defaultView: view }, getClientRects: () => modal.rects, visibility: modal.visibility })),
    }
  }
  const shown = { rects: [{}], visibility: 'visible' }
  assert.equal(modalUiActive(doc('[role="dialog"]')), true)
  assert.equal(modalUiActive(doc('[role="menu"]')), true)
  assert.equal(modalUiActive(doc('[role="listbox"]')), true)
  // A modal dialog counts wherever focus is: on the body after a click on its blank space, or
  // still on the control that opened it.
  assert.equal(modalUiActive(doc('body', [shown])), true)
  assert.equal(modalUiActive(doc(null, [shown])), true)
  // Not one kept in a hidden workbench tab or not rendered.
  assert.equal(modalUiActive(doc(null, [{ rects: [{}], visibility: 'hidden' }, { rects: [], visibility: 'visible' }])), false)
  // An ordinary input or the composer.
  assert.equal(modalUiActive(doc(null)), false)
  assert.equal(modalUiActive(doc('body')), false)
})

test('the back and forward mouse buttons are buttons 3 and 4', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(isHistoryButton), [false, false, false, true, true])
})

test('labels name the platform keys', () => {
  assert.equal(workbenchShortcutLabel('toggle-sidebar', windows), 'Ctrl+B')
  assert.equal(workbenchShortcutLabel('toggle-sidebar', mac), 'Cmd+B')
  assert.equal(workbenchShortcutLabel('toggle-session-panel', windows), 'Ctrl+Alt+B')
  assert.equal(workbenchShortcutLabel('toggle-session-panel', mac), 'Cmd+Option+B')
  assert.equal(workbenchShortcutLabel('toggle-session-panel', macBrowser), 'Ctrl+Option+B')
  assert.equal(workbenchShortcutLabel('open-search', windows), 'Ctrl+K')
  assert.equal(workbenchShortcutLabel('open-search', macBrowser), 'Cmd+K')
  assert.equal(workbenchShortcutLabel('find-in-chat', windows), 'Ctrl+F')
  assert.equal(workbenchShortcutLabel('find-in-chat', macBrowser), 'Cmd+F')
})
