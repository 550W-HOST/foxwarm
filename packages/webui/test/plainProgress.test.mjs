import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty', '.json': 'json' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const { plainActivitySteps, plainCallText } = await loadTypeScriptModule('../src/components/plainActivity.ts')
const { buildConversationActivitySummary } = await loadTypeScriptModule('../src/components/conversationActivity.ts')
const { getRuntimeActivityText, getRuntimeStatusView, plainRuntimeLabel } = await loadTypeScriptModule('../src/runtimeStatus.ts')
const { topicMark, updateSeen, topicNotices } = await loadTypeScriptModule('../src/topicActivity.ts')

const call = (id, name, args) => ({ role: 'model', parts: [{ functionCall: { id, name, args } }], __meta: { timestamp: 1 } })
const result = (id, name, response) => ({ role: 'user', parts: [{ functionResponse: { tool_use_id: id, name, response } }], __meta: { timestamp: 2 } })

test('a call reads as its stated summary, otherwise as the kind of thing it did', () => {
  assert.equal(plainCallText({ name: 'exec', args: { summary: '查看可用运行节点', command: 'pwd' } }), '查看可用运行节点')
  assert.equal(plainCallText({ name: 'ctl', args: { command: 'node list', summary: 'List the Nodes' } }), 'List the Nodes')
  assert.equal(plainCallText({ name: 'wait', args: { reason: 'Waiting for the report' } }), 'Waiting for the report')
  // Without one: the file by name, or a plain kind; never a command, a path or a tool name.
  assert.equal(plainCallText({ name: 'read', args: { filePath: 'docs/notes.txt' } }), 'Read notes.txt')
  assert.equal(plainCallText({ name: 'write', args: { filePath: 'site/trip.html', content: '<html>' } }), 'Change trip.html')
  assert.equal(plainCallText({ name: 'apply_patch', args: { patch: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch' } }), 'Change app.ts')
  assert.equal(plainCallText({ name: 'exec', args: { command: 'curl https://www.bing.com/search?q=x' } }), 'Run a command')
  assert.equal(plainCallText({ name: 'ctl', args: { command: 'skill load web-search' } }), 'Take an action')
  assert.equal(plainCallText({ name: 'create_child_session', args: { name: 'x' } }), 'Arrange background work')
  assert.equal(plainCallText({ name: 'mcp:github/list_issues', args: {} }), 'Take an action')
})

test('steps keep their order and say how each went', () => {
  const messages = [
    call('a', 'exec', { summary: 'Check the environment', command: 'pwd' }),
    result('a', 'exec', { output: '/work' }),
    call('b', 'exec', { summary: 'Fetch train prices', command: 'curl x' }),
    result('b', 'exec', { error: 'HTTPError 403' }),
    call('c', 'write', { filePath: 'page.html', content: 'x' }),
  ]
  // A command that exits nonzero didn't work either.
  const exited = [call('d', 'exec', { summary: 'Fetch', command: 'false' }), result('d', 'exec', { output: 'Exit code: 0 in the text\n---\nExit code: 3\nDuration: 4ms' })]
  assert.equal(plainActivitySteps(exited, false)[0].state, 'failed')
  const ok = [call('e', 'exec', { summary: 'Fetch', command: 'true' }), result('e', 'exec', { output: 'ok\n---\nExit code: 0' })]
  assert.equal(plainActivitySteps(ok, false)[0].state, 'done')
  assert.deepEqual(plainActivitySteps(messages, true).map(step => [step.text, step.state]), [
    ['Check the environment', 'done'],
    ['Fetch train prices', 'failed'],
    ['Change page.html', 'running'],
  ])
  // After a Stop, a call without a result never finished.
  assert.equal(plainActivitySteps(messages, false).at(-1).state, 'unfinished')
})

test('a plain Activity summary counts steps and leaves out communication', () => {
  const messages = [
    call('a', 'exec', { summary: 'Check', command: 'pwd' }),
    result('a', 'exec', { output: 'ok' }),
    call('b', 'create_child_session', { name: 'x' }),
    result('b', 'create_child_session', { sessionId: 'main/x' }),
  ]
  assert.equal(buildConversationActivitySummary(messages, messages, true)(messages), '2 steps')
  assert.match(buildConversationActivitySummary(messages, messages)(messages), /2 calls/)
})

test('the plain status shows tool summaries and plain stages, not reasoning headings or captions', () => {
  const thinking = { state: 'requesting-model', activity: { latest: 'reasoning', reasoning: 'Inspecting directory setup' } }
  const view = getRuntimeStatusView(thinking, false, 0)
  assert.equal(getRuntimeActivityText(thinking, view), 'Inspecting directory setup')
  assert.equal(getRuntimeActivityText(thinking, view, { plain: true }), undefined)
  assert.equal(plainRuntimeLabel(view, thinking), 'Thinking…')
  const tool = { state: 'running-tool', tool: { name: 'exec' }, activity: { latest: 'reasoning', reasoning: 'Considering output', tool: '运行 summarize.py' } }
  assert.equal(getRuntimeActivityText(tool, getRuntimeStatusView(tool, false, 0), { plain: true }), '运行 summarize.py')
  assert.equal(plainRuntimeLabel(getRuntimeStatusView(tool, false, 0), tool), 'Working…')
  const background = { state: 'waiting', waiting: { waitingFor: 'any-session', sessionIds: ['main/x'] } }
  assert.equal(plainRuntimeLabel(getRuntimeStatusView(background, false, 0), background), 'Waiting for background work…')
})

test('topic marks: waiting first, then working, then a reply not yet seen', () => {
  const idle = { id: 't', runtimeState: { state: 'idle' }, lastMessageTime: 200 }
  assert.equal(topicMark({ ...idle, runtimeState: { state: 'running-tool' } }, 0), 'running')
  assert.equal(topicMark({ ...idle, backgroundBusy: 2 }, 300), 'running')
  assert.equal(topicMark({ ...idle, questions: { open: 1 } }, 300), 'waiting')
  assert.equal(topicMark(idle, 100), 'new')
  assert.equal(topicMark(idle, 200), null)
  // A topic never recorded isn't new.
  assert.equal(topicMark(idle, undefined), null)
})

test('seen moves with the open, visible topic and starts at a new topic\'s current activity', () => {
  const topics = [{ id: 'a', lastMessageTime: 50 }, { id: 'b', lastMessageTime: 80 }]
  const first = updateSeen({}, topics, 'a', true)
  assert.deepEqual(first, { a: 50, b: 80 })
  const later = [{ id: 'a', lastMessageTime: 90 }, { id: 'b', lastMessageTime: 120 }]
  assert.deepEqual(updateSeen(first, later, 'a', true), { b: 80, a: 90 })
  // A hidden page sees nothing.
  assert.equal(updateSeen(first, later, 'a', false), first)
})

test('a notice when another topic finishes or starts waiting, not for the open one', () => {
  const topics = [{ id: 'a', displayName: 'Trip page' }, { id: 'b', displayName: 'Essay' }, { id: 'c', displayName: 'Open' }]
  const before = new Map([['a', 'running'], ['b', null], ['c', 'running']])
  const after = new Map([['a', 'new'], ['b', 'waiting'], ['c', 'new']])
  assert.deepEqual(topicNotices(before, after, topics, 'c', 5).map(notice => [notice.topicId, notice.kind]), [['a', 'done'], ['b', 'waiting']])
  // The first read only sets the baseline.
  assert.deepEqual(topicNotices(new Map(), after, topics, 'c', 5), [])
})
