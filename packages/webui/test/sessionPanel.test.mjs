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

test('child rows list a few active children as a tree and the finished ones flat, newest first', () => {
  const sessions = [
    { id: 'done', parentSessionId: 'root', lastMessageTime: 50, ...idle },
    { id: 'broken', parentSessionId: 'root', lastMessageTime: 30, ...failed },
    { id: 'grandchild', parentSessionId: 'parent', lastMessageTime: 20, ...running },
    { id: 'parent', parentSessionId: 'root', lastMessageTime: 10, ...idle },
  ]
  // The running grandchild brings its finished parent along to place it; failed stays active.
  const result = sessionPanelChildRows('root', sessions, 5)
  assert.deepEqual(result.rows.map(row => [row.session.id, row.depth]), [['broken', 0], ['parent', 0], ['grandchild', 1]])
  assert.equal(result.active, 2)
  // Finished children in the server's newest-first order.
  assert.deepEqual(result.finished.map(card => card.session.id), ['done', 'parent'])
  // The cap counts active children; their ancestors come along.
  assert.deepEqual(sessionPanelChildRows('root', sessions, 1).rows.map(row => row.session.id), ['broken'])
  assert.equal(sessionPanelChildRows('root', sessions, 1).active, 2)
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

const { panelPath, parseSessionFiles, fetchSessionTasks } = await loadTypeScriptModule('../src/sessionPanelData.ts')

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

test('Task pages list each Task once and read again when a Task arrives during the read', async () => {
  // Open Tasks, newest first; a new one arrives after the first page has been read.
  let open = Array.from({ length: 60 }, (_, index) => ({ id: `t${59 - index}`, title: `Task ${59 - index}`, status: 'open', updatedAt: 1000 - index }))
  const reads = []
  const native = globalThis.fetch
  globalThis.fetch = async input => {
    const url = new URL(String(input))
    const status = url.searchParams.get('status'), limit = Number(url.searchParams.get('limit')), offset = Number(url.searchParams.get('offset') || 0)
    if (status === 'open') reads.push(offset)
    if (status === 'open' && offset === 50 && open.length === 60) open = [{ id: 'new', title: 'New', status: 'open', updatedAt: 2000 }, ...open]
    const rows = status === 'open' ? open : []
    return new Response(JSON.stringify({ tasks: rows.slice(offset, offset + limit), total: rows.length }))
  }
  try {
    const result = await fetchSessionTasks('s', 70, new AbortController().signal)
    const ids = result.tasks.map(task => task.id)
    assert.equal(new Set(ids).size, ids.length, 'no Task twice')
    assert.equal(ids[0], 'new')
    assert.equal(ids.length, 61)
    assert.equal(result.total, 61)
    // The prefix was read once more after the total changed.
    assert.deepEqual(reads, [0, 50, 0, 50])
  } finally { globalThis.fetch = native }
})

test('a Task that changes status between the reads appears once, as the later read saw it', async () => {
  const native = globalThis.fetch
  const moved = { id: 'moved', title: 'Moved', updatedAt: 5 }
  globalThis.fetch = async input => {
    const status = new URL(String(input)).searchParams.get('status')
    // The active read lands last and still sees the Task as active.
    if (status === 'active') await new Promise(resolve => setTimeout(resolve, 20))
    const rows = status === 'active' ? [{ ...moved, status: 'active' }] : status === 'completed' ? [{ ...moved, status: 'completed' }, { id: 'done', title: 'Done', status: 'completed', updatedAt: 1 }] : []
    return new Response(JSON.stringify({ tasks: rows, total: rows.length }))
  }
  try {
    const result = await fetchSessionTasks('s', 10, new AbortController().signal)
    assert.deepEqual(result.tasks.map(task => [task.id, task.status]), [['moved', 'active'], ['done', 'completed']])
  } finally { globalThis.fetch = native }
})

const { LaterPages } = await loadTypeScriptModule('../src/sessionPanelPaging.ts')

const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }

test('later pages: a read dropped for a newer window still ends busy', async () => {
  const pending = deferred()
  const pages = new LaterPages(() => pending.promise, 50)
  const read = pages.loadMore(rows => rows.length >= 5)
  assert.equal(pages.busy, true)
  // The first window's membership changes while the first later read is in flight.
  await pages.windowChanged()
  pending.resolve({ rows: ['a', 'b'], more: true })
  assert.equal(await read, false)
  assert.equal(pages.busy, false)
  assert.deepEqual(pages.rows, [])
})

test('later pages: a failed re-read keeps the rows and the next read starts at the boundary again', async () => {
  const offsets = []
  let fail = false
  const server = ['c', 'd', 'e', 'f']
  const pages = new LaterPages(async offset => {
    offsets.push(offset)
    if (fail) throw new Error('offline')
    return { rows: server.slice(offset - 50, offset - 50 + 2), more: offset - 50 + 2 < server.length }
  }, 50)
  assert.equal(await pages.loadMore(rows => rows.length >= 2), true)
  assert.deepEqual(pages.rows, ['c', 'd'])
  fail = true
  await pages.windowChanged()
  assert.deepEqual(pages.rows, ['c', 'd'], 'nothing disappears')
  assert.equal(pages.busy, false)
  assert.equal(pages.hasMore, true, 'the control stays')
  fail = false
  server.unshift('b')
  offsets.length = 0
  assert.equal(await pages.loadMore(rows => rows.length >= 4), true)
  assert.deepEqual(offsets, [50, 52])
  assert.deepEqual(pages.rows, ['b', 'c', 'd', 'e'])
})
