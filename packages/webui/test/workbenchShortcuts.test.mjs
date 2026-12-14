import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const { workbenchShortcut, workbenchShortcutLabel } = await loadTypeScriptModule('../src/workbenchShortcuts.ts')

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

test('W closes the tab, and Shift+W the window on Windows, only under a Desktop host', () => {
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true }), windows), 'close-tab')
  assert.equal(workbenchShortcut(key('KeyW', { metaKey: true }), mac), 'close-tab')
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true, shiftKey: true }), windows), 'close-window')
  // macOS: the Close Window menu item gets Shift+Cmd+W, which the page leaves alone.
  assert.equal(workbenchShortcut(key('KeyW', { metaKey: true, shiftKey: true }), mac), null)
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true }), browser), null)
  assert.equal(workbenchShortcut(key('KeyW', { metaKey: true }), macBrowser), null)
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true }), mac), null)
  assert.equal(workbenchShortcut(key('KeyW', { ctrlKey: true, altKey: true }), windows), null)
})

test('labels name the platform keys', () => {
  assert.equal(workbenchShortcutLabel('toggle-sidebar', windows), 'Ctrl+B')
  assert.equal(workbenchShortcutLabel('toggle-sidebar', mac), 'Cmd+B')
  assert.equal(workbenchShortcutLabel('toggle-session-panel', windows), 'Ctrl+Alt+B')
  assert.equal(workbenchShortcutLabel('toggle-session-panel', mac), 'Cmd+Option+B')
  assert.equal(workbenchShortcutLabel('toggle-session-panel', macBrowser), 'Ctrl+Option+B')
})
