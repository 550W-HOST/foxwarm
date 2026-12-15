import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// The summary a Detailed or Grouped tool card shows as its title, and the tooltip that keeps
// what it stands in for. Only the Node exec, builtin run_script and builtin wait have their own
// arguments; an MCP tool with one of those names is an ordinary tool.
const dir = await mkdtemp(join(tmpdir(), 'tool-card-titles-'))
after(() => rm(dir, { recursive: true, force: true }))
const file = join(dir, 'titles.mjs')
await build({ entryPoints: [new URL('../src/toolCardTitles.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', outfile: file, logLevel: 'silent' })
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }
const { toolCallStatedSummary: summary, toolCallTitleSource: tooltip } = await import(pathToFileURL(file).href)

const ctl = (command, values, own) => ({ name: 'ctl', args: { command, ...(values ? { values: { args: values } } : {}), ...(own ? { summary: own } : {}) } })
// The four ways a call can name an MCP tool called `name`.
const mcpForms = (name, args) => [
  ['ctl tool id', ctl(`tool call mcp:peer/${name} --args @args`, args)],
  ['ctl source and name', ctl(`tool call --source mcp --server peer --name ${name} --args @args`, args)],
  ['call_tool tool id', { name: 'call_tool', args: { toolId: `mcp:peer/${name}`, argsJson: JSON.stringify(args) } }],
  ['call_tool source and name', { name: 'call_tool', args: { source: 'mcp', server: 'peer', name, args } }],
]

test('the built-in tools state their summary through their own arguments', () => {
  assert.equal(summary({ name: 'exec', args: { command: 'make', summary: 'Build' } }), 'Build')
  assert.equal(tooltip({ name: 'exec', args: { command: 'make  all', summary: 'Build' } }), 'make  all')
  assert.equal(summary({ name: 'exec', args: { command: 'make' } }), undefined)
  assert.equal(summary({ name: 'exec', args: { command: 'make', summary: '  ' } }), undefined)
  assert.equal(summary({ name: 'wait', args: { reason: 'Waiting for the report', waitAnySessions: ['a/b'] } }), 'Waiting for the report')
  const script = { name: 'call_tool', args: { toolId: 'builtin:run_script', args: { summary: 'Check', code: 'return 1' } } }
  assert.equal(summary(script), 'Check')
  assert.equal(tooltip(script), 'return 1')
  const nodeExec = ctl('tool call node:worker/exec --args @args', { command: 'make  all', summary: 'Build' })
  assert.equal(summary(nodeExec), 'Build')
  assert.equal(tooltip(nodeExec), 'make  all')
  assert.equal(summary({ name: 'call_tool', args: { source: 'node', nodeId: 'worker', name: 'exec', args: { command: 'make', summary: 'Build' } } }), 'Build')
})

test('an MCP wait is an ordinary tool: its reason is not a summary', () => {
  for (const [form, call] of mcpForms('wait', { reason: 'peer reason', target: 'x' })) {
    assert.equal(summary(call), undefined, form)
    assert.match(tooltip(call), call.name === 'ctl' ? /^ctl tool call / : /reason: peer reason/, form)
  }
  for (const [form, call] of mcpForms('wait', { summary: 'Ask the peer', target: 'x' })) assert.equal(summary(call), 'Ask the peer', form)
  for (const [form, call] of mcpForms('wait', { summary: 'Ask the peer', reason: 'peer reason' })) assert.equal(summary(call), 'Ask the peer', form)
})

test('an MCP exec or run_script keeps the ctl command or its arguments as the tooltip', () => {
  for (const name of ['exec', 'run_script']) {
    for (const [form, call] of mcpForms(name, { command: 'ls', code: 'x = 1', summary: 'List' })) {
      assert.equal(summary(call), 'List', form)
      assert.equal(tooltip(call), call.name === 'ctl' ? `ctl ${call.args.command}` : 'command: ls\ncode: x = 1\nsummary: List', form)
    }
  }
})

test('the ctl tooltip keeps the command as written; the caption comes first', () => {
  const call = ctl('skill load "name  two"', undefined, 'Load the skill')
  assert.equal(summary(call), 'Load the skill')
  assert.equal(tooltip(call), 'ctl skill load "name  two"')
  // A Node exec's own summary wins over the ctl caption, as on its card.
  assert.equal(summary(ctl('tool call node:worker/exec --args @args', { command: 'make', summary: 'Build' }, 'Run make')), 'Build')
  assert.equal(summary(ctl('tool call node:worker/exec --args @args', { command: 'make' }, 'Run make')), 'Run make')
})
