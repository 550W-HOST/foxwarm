import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, dispatchEvent() {} }

const { isGeneratedSessionName, sessionDisplayTitle } = await loadTypeScriptModule('../src/sessionTitle.ts')
const { approvalCommandAndArgs } = await loadTypeScriptModule('../src/sessionApprovals.ts')
const { DEFAULT_SESSION_LIST_DETAILED_FIELDS } = await loadTypeScriptModule('../src/sessionListFields.ts')

test('an unnamed Session with a generated ID reads as New session; meaningful IDs stay', () => {
  assert.equal(isGeneratedSessionName('1219_bc4vi'), true)
  assert.equal(isGeneratedSessionName('research/1219_a'), true)
  assert.equal(isGeneratedSessionName('1219_'), true)
  assert.equal(isGeneratedSessionName('main'), false)
  assert.equal(isGeneratedSessionName('payment-child'), false)
  assert.equal(isGeneratedSessionName('1219_bc4vi_fork'), false)
  // MMdd is a real date: a year or an impossible day is a chosen name.
  assert.equal(isGeneratedSessionName('2026_plan'), false)
  assert.equal(isGeneratedSessionName('0230_abcde'), false)
  assert.equal(isGeneratedSessionName('1300_abcde'), false)
  assert.equal(isGeneratedSessionName('0229_abcde'), true)
  assert.equal(isGeneratedSessionName('1219_bc4vi9'), false)
  assert.equal(isGeneratedSessionName('1219_BC4VI'), false)
  assert.equal(sessionDisplayTitle({ id: '1219_bc4vi' }), 'New session')
  assert.equal(sessionDisplayTitle({ id: '1219_bc4vi', displayName: '  ' }), 'New session')
  assert.equal(sessionDisplayTitle({ id: '1219_bc4vi', displayName: 'Weekly report' }), 'Weekly report')
  assert.equal(sessionDisplayTitle({ id: 'main' }), 'main')
  // A caller's fallback (the list's relative ID) applies only where New session doesn't.
  assert.equal(sessionDisplayTitle({ id: 'payment-child' }, '-child'), '-child')
  assert.equal(sessionDisplayTitle({ id: 'payment_1219_ab' }, '_1219_ab'), '_1219_ab')
  assert.equal(sessionDisplayTitle(undefined, 'x'), 'x')
})

test('a command tool shows its command as written and the other arguments apart', () => {
  const exec = { tool: { name: 'exec' }, args: { summary: 'Remove old drafts', command: 'rm -f drafts/*.old.md\nls', timeout: 30 } }
  assert.deepEqual(approvalCommandAndArgs(exec), { command: 'rm -f drafts/*.old.md\nls', args: '{\n  "timeout": 30\n}' })
  assert.deepEqual(approvalCommandAndArgs({ tool: { name: 'exec' }, args: { command: 'ls' } }), { command: 'ls', args: '' })
  assert.deepEqual(approvalCommandAndArgs({ tool: { name: 'run_script' }, args: { code: 'return 1', args: { a: 1 } } }).command, 'return 1')
  // Other tools, and stored previews of arguments too large to keep, show the arguments as they are.
  const write = { tool: { name: 'write' }, args: { filePath: 'a.md', content: 'x' } }
  assert.deepEqual(approvalCommandAndArgs(write), { command: null, args: JSON.stringify(write.args, null, 2) })
  assert.deepEqual(approvalCommandAndArgs({ tool: { name: 'exec' }, argsTruncated: true, argsPreview: '{"command":"long' }), { command: null, args: '{"command":"long…' })
  assert.equal(approvalCommandAndArgs({ tool: { name: 'exec' }, args: { command: '  ' } }).command, null)
})

test('detailed rows start with state, model and children', () => {
  assert.deepEqual(Object.entries(DEFAULT_SESSION_LIST_DETAILED_FIELDS).filter(([, on]) => on).map(([key]) => key).sort(), ['children', 'model', 'status'])
})
