import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout,
  clearTimeout,
  addEventListener() {},
  removeEventListener() {},
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-timeline-questions-test-'))
const bundledPath = path.join(tempDir, 'timelineRows.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/components/timelineRows.ts')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const { buildTimelineRows } = await import(pathToFileURL(bundledPath).href)
test.after(() => rm(tempDir, { recursive: true, force: true }))

let seq = 0
const meta = () => ({ seq: ++seq })
const call = (id, name, args) => ({ role: 'model', parts: [{ functionCall: { id, name, args } }], __meta: meta() })
const result = (id, name, response = { output: 'ok' }) => ({ role: 'tool', parts: [{ functionResponse: { tool_use_id: id, name, response } }], __meta: meta() })
const asks = { questions: [{ question: 'Which layout?', options: [{ label: 'A' }, { label: 'B' }] }] }
const rowsOf = messages => buildTimelineRows({
  messages, timelineView: 'grouped', isMobile: false, showUsageBadge: false, showTimeDividers: false, nestedDepth: 0, expandedGroupKeys: new Set(),
}, null).rows
const groupOf = (rows, id) => rows.find(row => row.msg.parts.some(part => part.functionCall?.id === id))?.group?.key ?? null

test('an asking call breaks the tool run and stands outside any group', () => {
  const messages = [
    { role: 'user', parts: [{ text: 'go' }], __meta: meta() },
    call('r1', 'read', { filePath: 'a' }), result('r1', 'read'),
    call('r2', 'read', { filePath: 'b' }), result('r2', 'read'),
    { role: 'model', parts: [{ thinking: 'Weighing.' }, { functionCall: { id: 'q1', name: 'ask_user', args: asks } }], __meta: meta() },
    result('q1', 'ask_user', { questionId: 'q-1', status: 'open' }),
    call('r3', 'read', { filePath: 'c' }), result('r3', 'read'),
    call('r4', 'read', { filePath: 'd' }), result('r4', 'read'),
  ]
  const rows = rowsOf(messages)
  const question = rows.find(row => row.msg === messages[5])
  assert.equal(question.group, null)
  assert(groupOf(rows, 'r1'))
  assert.equal(groupOf(rows, 'r1'), groupOf(rows, 'r2'))
  assert(groupOf(rows, 'r3'))
  assert.notEqual(groupOf(rows, 'r1'), groupOf(rows, 'r3'))
  // The ask's response renders in its card, not as a row of its own.
  assert.equal(rows.some(row => row.msg === messages[6]), false)
  // Thinking before the asking call folds into the group the ask ended.
  assert.equal(question.hideFoldedThinking, true)
  const before = rows.find(row => row.group?.key === groupOf(rows, 'r1'))
  assert(before.group.summaryItems.some(item => item.name === 'reasoning'))
})

test('an ask through ctl counts as a question; a closing call stays with the tools', () => {
  const ctlAsk = { command: 'tool call builtin:ask_user --args @args', values: { args: asks } }
  const messages = [
    call('r1', 'read', { filePath: 'a' }), result('r1', 'read'),
    call('q1', 'ctl', ctlAsk), result('q1', 'ctl', { questionId: 'q-1', status: 'open' }),
    call('r2', 'read', { filePath: 'b' }), result('r2', 'read'),
    call('c1', 'ask_user', { close: 'q-1' }), result('c1', 'ask_user'),
    call('r3', 'read', { filePath: 'c' }), result('r3', 'read'),
    { role: 'model', parts: [{ text: 'Done.' }], __meta: meta() },
  ]
  const rows = rowsOf(messages)
  assert.equal(rows.find(row => row.msg === messages[2]).group, null)
  assert.notEqual(groupOf(rows, 'r1'), groupOf(rows, 'r2'))
  assert.equal(groupOf(rows, 'c1'), groupOf(rows, 'r2'))
  assert.equal(groupOf(rows, 'r3'), groupOf(rows, 'r2'))
})
