import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' }, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} }
const bundle = await build({ entryPoints: [new URL('../src/messageSelection.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, define: { 'import.meta.env': '{}' } })
const { SelectableHistory, selectionKey, selectionReference, selectionTargets } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const exchangesBundle = await build({ entryPoints: [new URL('../src/toolExchanges.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
const { toolExchanges } = await import(`data:text/javascript;base64,${Buffer.from(exchangesBundle.outputFiles[0].text).toString('base64')}`)
const cases = JSON.parse(await readFile(new URL('./fixtures/toolExchanges.json', import.meta.url), 'utf8'))

const row = (seq, role, parts, extra = {}) => ({ role, parts, __meta: { seq }, ...extra })
const said = (seq, role = 'user') => row(seq, role, [{ text: 'word '.repeat(40) }])
const call = seq => row(seq, 'model', [{ functionCall: { id: 'c' + seq, name: 'exec', args: {} } }])
const result = seq => row(seq, 'tool', [{ functionResponse: { tool_use_id: 'c', name: 'exec', response: 'ok' } }])
const block = { role: 'model', parts: [{ text: 'A summary.' }], __meta: { contextBlock: { id: 4 } } }
const history = () => new SelectableHistory([block, said(10), call(11), result(12), row(13, 'model', [{ text: 'note' }], { modelVisible: false }), result(14), said(15, 'model'), said(16)])

test('only committed messages and summaries can be chosen', () => {
  assert.equal(selectionKey(block), 'b4'); assert.equal(selectionKey(said(7)), 'm7')
  for (const meta of [{ seq: 1, temporary: true }, { seq: 1, queuedPreview: true }, { seq: 1, streaming: true }, { synthetic: 'persistentMemorySnapshot' }, {}]) assert.equal(selectionKey({ role: 'user', parts: [], __meta: meta }), null)
  assert.deepEqual(['b4', 'm7'].map(selectionReference), ['B#4', 'msg#7'])
  assert.deepEqual(selectionTargets(['b4', 'm7', 'm9']), { messages: [7, 9], blocks: [4] })
})
// InContextCompactTests runs the same cases against the server's grouping.
for (const { name, rows, exchanges } of cases) test('exchanges: ' + name, () => {
  assert.deepEqual(toolExchanges(rows).filter(({ start, end }) => end > start).map(({ start, end }) => [start, end]), exchanges)
})
test('a search and the reply that answers it are chosen, counted and estimated together', () => {
  const rows = new SelectableHistory(cases[1].rows), all = ['m2', 'm3', 'm4', 'm5']
  for (const key of all) assert.deepEqual([...rows.set(new Set(), key, key, true)], all)
  const whole = rows.summary(new Set(all))
  assert.equal(whole.count, 3, 'the call with its result, and two replies')
  assert(whole.tokens > rows.summary(new Set(['m2', 'm3'])).tokens)
})
test('a tool call goes with all its results, and the count is of rows', () => {
  const rows = history(), all = ['m11', 'm12', 'm13', 'm14']
  for (const key of all) assert.deepEqual([...rows.set(new Set(), key, key, true)], all)
  assert.equal(rows.summary(new Set(all)).count, 3)
  assert.equal(rows.summary(rows.set(new Set(), 'm10', 'm10', true)).count, 1)
  assert.deepEqual([...rows.set(new Set([...all, 'm15']), 'm14', 'm14', false)], ['m15'])
})
test('ranges run either way and the rest starts at the earliest choice', () => {
  const rows = history()
  assert.deepEqual([...rows.set(new Set(), 'm12', 'm10', true)], ['m10', 'm11', 'm12', 'm13', 'm14'])
  assert.deepEqual([...rows.set(new Set(), 'm10', 'm12', true)], ['m10', 'm11', 'm12', 'm13', 'm14'])
  assert.deepEqual([...rows.rest(new Set(['m16', 'm15']))], ['m15', 'm16'])
  assert.deepEqual([...rows.rest(new Set())], [])
  assert.equal(rows.rest(new Set(['b4'])).size, 8)
})
test('reasoning counts by its recorded usage, not its shown summary', () => {
  const plain = said(1, 'model'), reasoned = { ...said(2, 'model'), __meta: { seq: 2, usage: { reasoningTokens: 500 } } }
  const tokens = message => new SelectableHistory([message]).summary(new Set([selectionKey(message)])).tokens
  assert.equal(tokens(reasoned) - tokens(plain), 500)
})
