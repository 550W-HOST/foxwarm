import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty', '.json': 'json' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const { plainActivityStepText } = await loadTypeScriptModule('../src/components/plainActivity.ts')
const { activityLabel } = await loadTypeScriptModule('../src/components/conversationActivity.ts')
const { getRuntimeActivityText, getRuntimeStatusView, plainRuntimeLabel } = await loadTypeScriptModule('../src/runtimeStatus.ts')
const { topicMark, nextSeen, topicNotices } = await loadTypeScriptModule('../src/topicActivity.ts')

test('a server-projected step localizes its phrase and keeps a call summary as stated', () => {
  const step = text => ({ seq: 1, key: 'a', state: 'done', text })
  assert.equal(plainActivityStepText(step({ summary: 'Check the environment' })), 'Check the environment')
  assert.equal(plainActivityStepText(step({ key: 'read', name: 'notes.txt' })), 'Read notes.txt')
  assert.equal(plainActivityStepText(step({ key: 'readFile' })), 'Read a file')
  assert.equal(plainActivityStepText(step({ key: 'change', name: 'page.html' })), 'Change page.html')
  assert.equal(plainActivityStepText(step({ key: 'changeFiles' })), 'Change files')
  assert.equal(plainActivityStepText(step({ key: 'command' })), 'Run a command')
  assert.equal(plainActivityStepText(step({ key: 'question' })), 'Ask you a question')
  assert.equal(plainActivityStepText(step({ key: 'wait' })), 'Wait for background work')
  assert.equal(plainActivityStepText(step({ key: 'handBack' })), 'Hand back the result')
  assert.equal(plainActivityStepText(step({ key: 'progressNote' })), 'Note progress')
  assert.equal(plainActivityStepText(step({ key: 'message' })), 'Send a message')
  assert.equal(plainActivityStepText(step({ key: 'background' })), 'Arrange background work')
  assert.equal(plainActivityStepText(step({ key: 'image' })), 'Make an image')
  assert.equal(plainActivityStepText(step({ key: 'other' })), 'Take an action')
  assert.equal(plainActivityStepText(step({ key: 'search', query: 'train fares' })), 'Search the web: train fares')
  assert.equal(plainActivityStepText(step({ key: 'webSearch' })), 'Search the web')
  assert.equal(plainActivityStepText(step({ key: 'openPage', site: 'example.com' })), 'Open example.com')
  // Missing safe parameters fall back to the general phrase instead of rendering an empty slot.
  assert.equal(plainActivityStepText(step({ key: 'read' })), 'Read a file')
  assert.equal(plainActivityStepText(step({ key: 'change' })), 'Change files')
  assert.equal(plainActivityStepText(step({ key: 'search' })), 'Search the web')
})

test('platform models keep whether they search the web', async () => {
  const { readPlatformUsage } = await loadTypeScriptModule('../src/platformUsage.ts')
  const usage = readPlatformUsage({ budgetUsd: 20, spentUsd: 1, periodStart: '2026-12-14T00:00:00Z', periodEnd: '2026-12-21T00:00:00Z', models: [
    { key: 'cloud/searching', webSearch: true, pricing: { input: 1, output: 2 } },
    { key: 'cloud/plain', pricing: { input: 1, output: 2 } },
  ] })
  assert.deepEqual(usage.models.map(model => [model.key, model.webSearch ?? false]), [['cloud/searching', true], ['cloud/plain', false]])
})

test('an Activity label counts steps in plain mode and leaves out child sessions and messages', () => {
  const activity = { detailCount: 4, stepCount: 2, called: 2, created: 1, sent: 1, received: 1, requestFailed: false }
  assert.equal(activityLabel(activity, true), '2 steps')
  assert.match(activityLabel(activity, false), /2 calls/)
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
