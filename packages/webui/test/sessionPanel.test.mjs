import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const { sessionPanelChildRows, sessionPanelMode, isSessionPanelShortcut, parseSessionPanelPreference, sessionPanelShortcutLabel } = await loadTypeScriptModule('../src/sessionPanel.ts')

const idle = { runtimeState: { state: 'idle' } }
const running = { runtimeState: { state: 'requesting-model' } }
const failed = { runtimeState: { state: 'llm-failed' } }
const subtree = sessions => ({ sessionId: 'root', root: null, total: sessions.length, truncated: false, sessions, requests: [] })
const noMemory = { since: 0, opened: {} }

test('child rows form a tree and collapse finished work behind a count', () => {
  const tree = subtree([
    { id: 'done', parentSessionId: 'root', lastMessageTime: 50, ...idle },
    { id: 'parent', parentSessionId: 'root', lastMessageTime: 10, ...idle },
    { id: 'grandchild', parentSessionId: 'parent', lastMessageTime: 20, ...running },
    { id: 'broken', parentSessionId: 'root', lastMessageTime: 30, ...failed },
  ])
  // The running grandchild brings its finished parent along to place it.
  const collapsed = sessionPanelChildRows(tree, noMemory, false)
  assert.deepEqual(collapsed.rows.map(row => [row.session.id, row.depth]), [['broken', 0], ['parent', 0], ['grandchild', 1]])
  assert.equal(collapsed.finished, 2)
  const all = sessionPanelChildRows(tree, noMemory, true)
  // Siblings keep the progress-card order: attention first, then newest.
  assert.deepEqual(all.rows.map(row => row.session.id), ['broken', 'done', 'parent', 'grandchild'])
  // A failed child opened since it ended counts as finished.
  const opened = sessionPanelChildRows(tree, { since: 0, opened: { broken: 30 } }, false)
  assert.deepEqual(opened.rows.map(row => row.session.id), ['parent', 'grandchild'])
})

test('the panel floats once the panes would keep less than 640 px', () => {
  assert.equal(sessionPanelMode(1000, 340), 'docked')
  assert.equal(sessionPanelMode(980, 340), 'overlay')
})

test('Ctrl+Alt+B toggles, except with AltGraph, other modifiers or repeats', () => {
  const key = extra => ({ type: 'keydown', code: 'KeyB', ctrlKey: true, altKey: true, metaKey: false, shiftKey: false, repeat: false, getModifierState: () => false, ...extra })
  assert.equal(isSessionPanelShortcut(key()), true)
  assert.equal(isSessionPanelShortcut(key({ getModifierState: name => name === 'AltGraph' })), false)
  assert.equal(isSessionPanelShortcut(key({ metaKey: true })), false)
  assert.equal(isSessionPanelShortcut(key({ shiftKey: true })), false)
  assert.equal(isSessionPanelShortcut(key({ repeat: true })), false)
  assert.equal(isSessionPanelShortcut(key({ code: 'KeyN' })), false)
  // Something already handled it, or it is part of IME composition.
  assert.equal(isSessionPanelShortcut(key({ defaultPrevented: true })), false)
  assert.equal(isSessionPanelShortcut(key({ isComposing: true })), false)
  assert.equal(isSessionPanelShortcut(key({ keyCode: 229 })), false)
  assert.equal(sessionPanelShortcutLabel('MacIntel'), 'Ctrl+Option+B')
  assert.equal(sessionPanelShortcutLabel('Win32'), 'Ctrl+Alt+B')
})

test('the stored preference is read defensively and the width clamped', () => {
  assert.deepEqual(parseSessionPanelPreference(null), { open: false, width: 340, collapsed: {}, showFinished: false, filesTree: false })
  assert.deepEqual(parseSessionPanelPreference('{"open":true,"width":9999,"collapsed":{"children":true,"files":true,"other":true},"showFinished":true,"filesTree":true}'), { open: true, width: 480, collapsed: { children: true, files: true }, showFinished: true, filesTree: true })
  assert.equal(parseSessionPanelPreference('not json').open, false)
})

const { panelPath, parseSessionFiles } = await loadTypeScriptModule('../src/sessionPanelData.ts')

test('file paths are shown relative to the cwd only on the cwd\'s Node', () => {
  assert.deepEqual(panelPath('/work/src/a.ts', '/work/'), { folder: 'src/', name: 'a.ts' })
  assert.deepEqual(panelPath('/work/src/a.ts', '/work', false), { folder: '/work/src/', name: 'a.ts' })
  assert.deepEqual(panelPath('/other/a.ts', '/work'), { folder: '/other/', name: 'a.ts' })
})

test('a file the index could not locate is listed but opens nothing', () => {
  const files = parseSessionFiles({ changed: { items: [{ sessionId: 's', nodeId: 'n', path: '/a.txt', edits: 1 }, { sessionId: 's', nodeId: 'n', path: 'b.txt', edits: 1, located: false }], total: 2 }, cwdNode: 'n' })
  assert.deepEqual(files.changed.items.map(file => file.located), [true, false])
  assert.equal(files.cwdNode, 'n')
})
