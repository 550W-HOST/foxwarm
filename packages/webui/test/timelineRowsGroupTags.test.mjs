import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'
import { catalog } from './i18nCatalog.mjs'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout,
  clearTimeout,
  addEventListener() {},
  removeEventListener() {},
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-timeline-group-tags-test-'))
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

async function load(relativePath) {
  const result = await esbuild.build({ entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))], bundle: true, format: 'esm', platform: 'node', target: 'node20', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}
const { activityLabel } = await load('../src/components/conversationActivity.ts')

const call = (id, name) => ({ role: 'model', parts: [{ functionCall: { id, name, args: {} } }] })
const result = (id, name) => ({ role: 'tool', parts: [{ functionResponse: { tool_use_id: id, name, response: { output: 'ok' } } }] })
const system = (kind, attrs = '') => ({ role: 'user', parts: [{ system: `<foxwarm-system kind="${kind}"${attrs}>\nbody\n</foxwarm-system>` }] })

test('collapsed Conversation activity identifies a failed request after the next input, but not a retry', async () => {
  const { text } = await catalog('runtimeStatus')
  // Folding and requestFailed are asserted in dotnet/Foxwarm.Tests/Channels/ConversationActivityTests.cs.
  const collapsed = failed => ({ detailCount: 1, called: 0, created: 0, sent: 0, received: 0, requestFailed: failed })
  assert.ok(activityLabel(collapsed(true), false).includes(text('runtimeStatus.failed')))
  assert.ok(!activityLabel(collapsed(false), false).includes(text('runtimeStatus.failed')))
})

test('system kinds in a tool group summary keep their protocol names', () => {
  const messages = [
    { role: 'user', parts: [{ text: 'go' }] },
    call('a', 'exec'), system('event', ' type="background-process-finished"'), result('a', 'exec'),
    call('b', 'exec'), system('goal-reminder'), result('b', 'exec'),
    call('c', 'exec'), result('c', 'exec'),
    { role: 'model', parts: [{ text: 'Done.' }] },
  ]
  const { rows } = buildTimelineRows({ messages, timelineView: 'grouped', isMobile: false, showUsageBadge: false, showTimeDividers: false, nestedDepth: 0, expandedGroupKeys: new Set() }, null)
  const items = rows.find(row => row.group?.summaryItems.length)?.group.summaryItems ?? []
  assert.deepEqual(items.filter(item => item.tone === 'system').map(item => [item.name, item.label]), [['system-event', 'event'], ['system-goal-reminder', 'goal-reminder']])
})
