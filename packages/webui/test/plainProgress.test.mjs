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
const { topicMark, nextSeen, topicNotices } = await loadTypeScriptModule('../src/topicActivity.ts')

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
  assert.equal(plainCallText({ name: 'task', args: { action: 'create', title: 'x' } }), 'Arrange background work')
  // Background work hands back its result and notes progress; a message is a message either way.
  assert.equal(plainCallText({ name: 'task', args: { action: 'complete', taskId: 'task_1', result: 'x' } }), 'Hand back the result')
  assert.equal(plainCallText({ name: 'task', args: { action: 'update', taskId: 'task_1', note: 'x' } }), 'Note progress')
  assert.equal(plainCallText({ name: 'send_to_session', args: { sessionId: 'main/x', message: 'x' } }), 'Send a message')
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

test('a hosted search that failed reads as failed, wherever its result arrived', () => {
  const block = (type, extra) => ({ providerMeta: { anthropic: { contentBlocks: [{ type, ...extra }] } } })
  const use = block('server_tool_use', { id: 'srv1', name: 'web_search', input: { query: 'train fares' } })
  const failed = block('web_search_tool_result', { tool_use_id: 'srv1', content: { type: 'web_search_tool_result_error', error_code: 'too_many_requests' } })
  const model = parts => ({ role: 'model', parts, __meta: { timestamp: 1 } })
  const same = plainActivitySteps([model([use, failed])], false)
  assert.deepEqual(same.map(step => [step.text, step.state]), [['Search the web: train fares', 'failed']])
  // A deferred result in a later message pairs by its tool ID too.
  assert.deepEqual(plainActivitySteps([model([use]), model([failed])], false).map(step => step.state), ['failed'])
  const found = block('web_search_tool_result', { tool_use_id: 'srv1', content: [{ type: 'web_search_result', url: 'https://example.com', title: 'Fares' }] })
  assert.deepEqual(plainActivitySteps([model([use, found])], false).map(step => step.state), ['done'])
})

test('platform models keep whether they search the web', async () => {
  const { readPlatformUsage } = await loadTypeScriptModule('../src/platformUsage.ts')
  const usage = readPlatformUsage({ budgetUsd: 20, spentUsd: 1, periodStart: '2026-12-14T00:00:00Z', periodEnd: '2026-12-21T00:00:00Z', models: [
    { key: 'cloud/searching', webSearch: true, pricing: { input: 1, output: 2 } },
    { key: 'cloud/plain', pricing: { input: 1, output: 2 } },
  ] })
  assert.deepEqual(usage.models.map(model => [model.key, model.webSearch ?? false]), [['cloud/searching', true], ['cloud/plain', false]])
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
  // A reply moves the sequence number, not the topic's last activity time.
  const idle = { id: 't', runtimeState: { state: 'idle' }, lastMessageTime: 100, latestMessageSeq: 4 }
  assert.equal(topicMark({ ...idle, runtimeState: { state: 'running-tool' } }, 0), 'running')
  assert.equal(topicMark({ ...idle, backgroundBusy: 2 }, 9), 'running')
  assert.equal(topicMark({ ...idle, questions: { open: 1 } }, 9), 'waiting')
  // Background work waiting for the user outranks other background work.
  assert.equal(topicMark({ ...idle, backgroundBusy: 1, backgroundWaiting: 1 }, 9), 'waiting')
  assert.equal(topicMark(idle, 3), 'new')
  assert.equal(topicMark(idle, 4), null)
  // A topic never recorded isn't new.
  assert.equal(topicMark(idle, undefined), null)
  // A request that failed in the end, while the user looked elsewhere: its error notice moved
  // the sequence number, but nothing finished.
  assert.equal(topicMark({ ...idle, runtimeState: { state: 'llm-failed' } }, 3), null)
  assert.equal(topicMark({ ...idle, runtimeState: { state: 'idle', retry: { final: true } } }, 3), null)
  const failed = [{ ...idle, id: 'b', displayName: 'Essay', runtimeState: { state: 'llm-failed' } }]
  assert.deepEqual(topicNotices(new Map([['b', 'running']]), new Map([['b', topicMark(failed[0], 3)]]), failed, 'a', 5), [])
})

test('seen moves with the open, visible topic and starts at a new topic\'s latest message', () => {
  const topics = [{ id: 'a', latestMessageSeq: 5 }, { id: 'b', latestMessageSeq: 8 }]
  const first = nextSeen({}, {}, topics, 'a', true)
  assert.deepEqual(first, { a: 5, b: 8 })
  const later = [{ id: 'a', latestMessageSeq: 9 }, { id: 'b', latestMessageSeq: 12 }]
  const moved = nextSeen(first, first, later, 'a', true)
  assert.deepEqual(moved, { b: 8, a: 9 })
  assert.deepEqual(Object.keys(moved), ['b', 'a'])
  // A hidden page sees nothing, and an unchanged read returns the stored record itself.
  assert.equal(nextSeen(first, first, later, 'a', false), first)
  assert.equal(nextSeen(moved, moved, later, 'a', true), moved)
})

test('tabs share seen positions, which only move forward', () => {
  // This tab saw more of b than storage holds, and less of a: b moves forward, a stays.
  assert.deepEqual(nextSeen({ a: 9, b: 3, c: 2 }, { a: 5, b: 7 }, [], null, false), { a: 9, c: 2, b: 7 })
  // Nothing further on: the stored record itself, so nothing is written.
  const stored = { a: 9, b: 3 }
  assert.equal(nextSeen(stored, { a: 9, b: 1 }, [], null, false), stored)
})

test('a full seen record keeps the topics just seen and stays put when nothing changes', () => {
  const full = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`t${index + 1}`, 1]))
  // Opening t1, the first stored topic, moves it last.
  const opened = nextSeen(full, full, [{ id: 't1', latestMessageSeq: 5 }], 't1', true)
  assert.equal(Object.keys(opened).length, 100)
  assert.equal(Object.keys(opened).at(-1), 't1')
  assert.equal(opened.t1, 5)
  // A new topic takes the place of the oldest one, not of t1, and the list read keeps its topics.
  const listed = [{ id: 't1', latestMessageSeq: 5 }, { id: 't2', latestMessageSeq: 1 }, { id: 't101', latestMessageSeq: 3 }]
  const met = nextSeen(opened, opened, listed, 't101', true)
  assert.equal(Object.keys(met).length, 100)
  assert.equal(met.t1, 5)
  assert.equal(met.t2, 1)
  assert.equal(met.t3, undefined)
  assert.equal(Object.keys(met).at(-1), 't101')
  // A tab that still remembers the dropped topic doesn't bring it back.
  assert.equal(nextSeen(met, { ...met, t3: 7 }, listed, 't101', true), met)
  // Repeated reads with nothing new write nothing.
  assert.equal(nextSeen(met, met, listed, 't101', true), met)
  // A topic that went past the limit isn't kept past it either.
  const over = { ...full, t101: 1, t102: 1 }
  const trimmed = nextSeen(over, over, [], null, false)
  assert.deepEqual(Object.keys(trimmed), Object.keys(over).slice(2))
  assert.equal(nextSeen(trimmed, trimmed, [], null, false), trimmed)
})

test('a notice when another topic finishes or starts waiting, not for the open one', () => {
  const topics = [{ id: 'a', displayName: 'Trip page' }, { id: 'b', displayName: 'Essay' }, { id: 'c', displayName: 'Open' }]
  const before = new Map([['a', 'running'], ['b', null], ['c', 'running']])
  const after = new Map([['a', 'new'], ['b', 'waiting'], ['c', 'new']])
  assert.deepEqual(topicNotices(before, after, topics, 'c', 5).map(notice => [notice.topicId, notice.kind]), [['a', 'done'], ['b', 'waiting']])
  // The first read only sets the baseline.
  assert.deepEqual(topicNotices(new Map(), after, topics, 'c', 5), [])
})
