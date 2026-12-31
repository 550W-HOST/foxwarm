// A call whose arguments a tool refused stays in history, so its card has to render: folded and
// open, for every shape a model has sent or could send. So does the approval review of such a call.
import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'

const root = new URL('..', import.meta.url).pathname
const storage = { getItem: () => null, setItem() {}, removeItem() {} }
globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '', protocol: 'http:', host: 'localhost' },
  setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {}, localStorage: storage, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}
globalThis.localStorage ??= storage

const dir = await mkdtemp(join(root, 'node_modules/.tool-args-'))
let render, renderApproval
try {
  const file = join(dir, 'render.cjs')
  const bundle = await build({
    stdin: { resolveDir: join(root, 'src'), loader: 'tsx', contents: `
      import { renderToStaticMarkup } from 'react-dom/server'
      import { ToolCallsBlock } from './components/ToolTimelineItems'
      import { ApprovalDecisionForm } from './components/ApprovalCard'
      export const render = (call, open) => renderToStaticMarkup(<ToolCallsBlock msg={{ role: 'model', parts: [{ functionCall: call }] }} expandedToolKeys={new Set(open ? ['call-id-' + call.id] : [])} />)
      export const renderApproval = args => renderToStaticMarkup(<ApprovalDecisionForm sessionId="main/a" adding={false} setAdding={() => {}} lastView={{ current: null }} onDecide={async () => {}}
        record={{ id: 'ap-1', status: 'pending', requestedAt: 1, origin: 'turn', tool: { source: 'node', name: 'edit', executionNode: 'master' }, args, rules: [], canDecide: true }} />)` },
    bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'error', jsx: 'automatic', external: ['react', 'react-dom', 'vega', 'vega-*'],
    // Editor workers and charts load on demand in a browser; a card's markup needs neither.
    plugins: [{ name: 'no-workers', setup(plugin) {
      plugin.onResolve({ filter: /\?worker/ }, ({ path }) => ({ path, namespace: 'no-worker' }))
      plugin.onLoad({ filter: /.*/, namespace: 'no-worker' }, () => ({ contents: 'export default class {}' }))
    } }],
    loader: { '.css': 'empty', '.svg': 'dataurl', '.woff2': 'dataurl' }, define: { 'import.meta.env': '{}', 'import.meta.url': '"http://localhost/"' },
  })
  await writeFile(file, bundle.outputFiles[0].text)
  ;({ render, renderApproval } = createRequire(import.meta.url)(file))
} finally { await rm(dir, { recursive: true, force: true }) }

// Server rendering warns about every layout effect; the markup is all this reads.
const warn = console.error
console.error = (...args) => { if (!String(args[0]).includes('useLayoutEffect does nothing on the server')) warn(...args) }

const edit = args => ({ id: 'c1', name: 'edit', args })
const both = (call, check) => { for (const open of [false, true]) check(render(call, open)) }

test('an edit with no replacements renders without counts', () => {
  both(edit({ filePath: 'notes.txt', edits: [] }), html => {
    assert.match(html, /notes\.txt/)
    assert.doesNotMatch(html, /data-edit-counts/)
  })
})

test('an edit with missing fields renders without counts', () => {
  for (const args of [{}, { filePath: 'notes.txt' }, { filePath: 'notes.txt', oldText: 'a' }, { filePath: 'notes.txt', edits: [{}] }, { filePath: 'notes.txt', edits: [{ oldText: 'a' }] }])
    both(edit(args), html => assert.doesNotMatch(html, /data-edit-counts/, JSON.stringify(args)))
})

test('an edit with values of the wrong type renders without counts', () => {
  for (const args of [{ filePath: 'notes.txt', edits: 'x' }, { filePath: 'notes.txt', edits: {} }, { filePath: 'notes.txt', edits: [null, 3] }, { filePath: 'notes.txt', edits: [{ oldText: 1, newText: [] }] }, { filePath: 3, oldText: {}, newText: null }])
    both(edit(args), html => assert.doesNotMatch(html, /data-edit-counts/, JSON.stringify(args)))
})

test('counts come from the replacement the arguments do state', () => {
  both(edit({ filePath: 'notes.txt', oldText: 'one', newText: 'ONE\ntwo', edits: [null] }), html => assert.match(html, /data-edit-counts/))
  both(edit({ filePath: 'notes.txt', edits: [{ oldText: 'one', newText: 'ONE\nmore' }, { oldText: 'three', newText: 'THREE' }] }), html => assert.match(html.replace(/<[^>]*>/g, ''), /-2\/\+3/))
})

test('an approval shows what such an edit does state, and the arguments as they are otherwise', () => {
  const empty = renderApproval({ filePath: 'notes.txt', edits: [] })
  assert.match(empty, /data-approval-change/)
  assert.match(empty, /notes\.txt/)
  const one = { filePath: 'notes.txt', oldText: 'one', newText: 'ONE' }
  assert.match(renderApproval(one), /data-approval-change/)
  for (const args of [{}, { filePath: 'notes.txt', edits: [{}] }, { filePath: 'notes.txt', edits: [null] }, { filePath: 'notes.txt', edits: 'x' }, { filePath: 'notes.txt', edits: [{ oldText: 1, newText: [] }] },
    // One replacement beside edits that are none: the approver sees both.
    { ...one, edits: [null] }, { ...one, edits: [{}] }]) {
    const html = renderApproval(args)
    assert.doesNotMatch(html, /data-approval-change/, JSON.stringify(args))
    if (Object.keys(args).length) assert.match(html, /data-approval-args/, JSON.stringify(args))
  }
})
