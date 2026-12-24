// A turn held for a tool approval is waiting on every surface, not running: Session state and
// filters, the Timeline's columns and waterfall, Overview counts, and a running turn's work time.
import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {},
}

async function load(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const state = await load('../src/sessionRuntimeState.ts')
const { matchesArchitectureStatus } = await load('../src/architectureOperations.ts')
const { SessionIdleNotificationTracker } = await load('../src/sessionIdleNotifications.ts')
const { sequenceColumnState } = await load('../src/sessionSequence.ts')
const { buildWaterfallModel, buildTimeScale, waterfallItems, waterfallTotals, busyIntervals, intervalsMs } = await load('../src/sessionWaterfall.ts')
const { OverviewStore, sessionGroups } = await load('../src/overview.ts')
const { buildTimelineRows } = await load('../src/components/timelineRows.ts')

const SECOND = 1000
const held = (since, waits = [{ start: since }]) => ({ state: 'running-tool', busy: true, queueLength: 0, since, awaitingApproval: true, approvalWaits: waits, tool: { id: 'c1', name: 'exec', argsPreview: 'Deploy 0.9.2', startedAt: since, approval: { id: 'a-1', status: 'pending' } } })
const running = since => ({ state: 'running-tool', busy: true, queueLength: 0, since, tool: { id: 'c1', name: 'exec', startedAt: since } })
const idle = { state: 'idle', busy: false, queueLength: 0 }

test('a held turn shows and counts as waiting but still occupies the Session', () => {
  const session = { id: 'main/a', busy: true, runtimeState: held(1) }
  assert.equal(state.getSessionRuntimeStateName(session), 'waiting')
  assert.equal(state.isSessionRuntimeActive(session), false)
  assert.equal(state.isSessionTurnActive(session), true)
  assert.equal(matchesArchitectureStatus(session, 'active'), false)
  assert.equal(matchesArchitectureStatus(session, 'waiting'), true)
  assert.equal(sequenceColumnState(session), 'waiting')
  const busy = { id: 'main/b', busy: true, runtimeState: running(1) }
  assert.equal(matchesArchitectureStatus(busy, 'active'), true)
  assert.equal(matchesArchitectureStatus(busy, 'waiting'), false)
})

test('a watched turn that was only seen held still notifies when it ends', () => {
  const tracker = new SessionIdleNotificationTracker()
  const modes = { 'main/a': 'always' }
  assert.equal(tracker.observe([{ id: 'main/a', runtimeState: held(1) }], modes).length, 0)
  assert.equal(tracker.observe([{ id: 'main/a', runtimeState: idle }], modes).length, 1)
})

test('Overview counts a turn as running while only a background script asks', () => {
  const store = new OverviewStore()
  const tool = { name: 'exec', source: 'node' }
  store.apply({
    type: 'overview-snapshot', overviewId: 'ov', at: 1_000, topology: { agents: [{ agent: 'main', sessions: 3 }] },
    sessions: [
      { id: 'main/a', agent: 'main', active: true, state: 'running-tool', since: 900, tool },
      { id: 'main/b', agent: 'main', active: true, state: 'waiting', since: 900 },
      { id: 'main/c', agent: 'main', active: true, state: 'running-tool', awaitingApproval: true, since: 900 },
    ],
    inFlight: { models: [], tools: [], asks: ['a', 'b', 'c'].map(id => ({ approvalId: id, sessionId: `main/${id}`, tool, startedAt: 950 })) }, recent: [], cooldowns: [], counters: {},
  }, 1_000)
  const [group] = sessionGroups(store, 1_000).agents
  assert.deepEqual([group.active, group.waiting], [1, 2])
  assert.deepEqual(group.rows.map(view => view.tone), ['ask', 'ask', 'ask'], 'every row still says that an approval is open')
})

test('Overview counts a Session that asks for approval as waiting', () => {
  const store = new OverviewStore()
  store.apply({
    type: 'overview-snapshot', overviewId: 'ov', at: 1_000, topology: { agents: [{ agent: 'main', sessions: 2 }] },
    sessions: [
      { id: 'main/a', agent: 'main', active: true, state: 'running-tool', since: 900, tool: { name: 'exec', source: 'node', approval: 'pending' } },
      { id: 'main/b', agent: 'main', active: true, state: 'running-tool', since: 900, tool: { name: 'exec', source: 'node' } },
    ],
    inFlight: { models: [], tools: [], asks: [] }, recent: [], cooldowns: [], counters: {},
  }, 1_000)
  const [group] = sessionGroups(store, 1_000).agents
  assert.deepEqual([group.active, group.waiting], [1, 1])
})

const sequence = (events, runtimeState) => ({ version: 2, generatedAt: 0, peers: [], links: [], cursors: {}, sessions: [{ id: 'main/a', busy: runtimeState.busy, runtimeState }], events })

test('the waterfall gives a pending approval its own bar, outside every count and time', () => {
  const now = 1_000 * SECOND
  const llm = { sessionId: 'main/a', seq: 1, kind: 'llm', start: now - 610 * SECOND, end: now - 600 * SECOND, usage: {} }
  const calls = buildWaterfallModel(sequence([llm], held(now - 600 * SECOND)), now).sessions.get('main/a').calls
  assert.deepEqual(calls.map(call => [call.kind, call.live, call.end - call.start]), [['llm', false, 10 * SECOND], ['approval', true, 600 * SECOND]])
  assert.equal(calls[1].detail, 'Deploy 0.9.2')
  const totals = waterfallTotals(calls)
  assert.deepEqual([totals.modelCalls, totals.toolCalls, totals.running], [1, 0, 0])
  assert.equal(intervalsMs(busyIntervals(calls, 0, now)), 10 * SECOND)
})

test('a decided approval keeps its bar before the call it held', () => {
  const now = 1_000 * SECOND
  const tool = { sessionId: 'main/a', seq: 2, callSeq: 1, call: 1, kind: 'tool', name: 'exec', status: 'ok', start: now - 100 * SECOND, end: now - 99 * SECOND, approval: { start: now - 400 * SECOND, end: now - 100 * SECOND } }
  const model = buildWaterfallModel(sequence([tool], idle), now)
  const calls = model.sessions.get('main/a').calls
  assert.deepEqual(calls.map(call => [call.kind, call.end - call.start, call.seq]), [['approval', 300 * SECOND, 1], ['tool', SECOND, 1]])
  assert.equal(waterfallTotals(calls).toolCalls, 1)
  assert.equal(intervalsMs(busyIntervals(calls, 0, now)), SECOND)
  // However short, a wait keeps its own row.
  const short = Array.from({ length: 5 }, (_, index) => ({ ...tool, seq: 10 + index, start: now - (50 - index) * SECOND, end: now - (50 - index) * SECOND + 10, approval: { start: now - (50 - index) * SECOND - 20, end: now - (50 - index) * SECOND } }))
  const dense = buildWaterfallModel(sequence(short, idle), now)
  const items = waterfallItems(dense.sessions.get('main/a').calls, buildTimeScale(dense, now - 60 * SECOND, now, 0.001))
  assert.equal(items.filter(item => item.type === 'call' && item.call.kind === 'approval').length, 5)
})

test('a running script leaves out the approvals it waited for, as its record will', () => {
  const now = 1_000 * SECOND
  const script = { ...running(now - 100 * SECOND), approvalWaits: [{ start: now - 90 * SECOND, end: now - 30 * SECOND }] }
  const [call] = buildWaterfallModel(sequence([], script), now).sessions.get('main/a').calls
  assert.equal(call.end - call.start, 40 * SECOND)
})

const T = 1_700_000_000_000
const message = (role, seconds, parts, meta = {}) => ({ role, parts, __meta: { seq: seconds + 1, timestamp: T + seconds * SECOND, ...meta } })
const timing = (from, to) => ({ startedAt: T + from * SECOND, completedAt: T + to * SECOND, durationMs: (to - from) * SECOND })
const summary = (messages, runtimeState, seconds) => buildTimelineRows({
  messages, timelineView: 'conversation', showUsageBadge: false, showTimeDividers: false, nestedDepth: 0, expandedGroupKeys: new Set(),
  timing: { runtimeState, busyStartedAt: runtimeState.busy ? T : null, now: T + seconds * SECOND },
}, null).rows.find(row => row.activity)?.activity.summary
const opening = [
  message('user', 0, [{ text: 'Deploy it.' }]),
  message('model', 10, [{ functionCall: { id: 'c1', name: 'exec', args: { command: 'deploy' } } }], { llmRequestId: 'r1', llmRequestTiming: timing(0, 10) }),
]

test('a running turn lists its approval wait apart from its work, during and after the wait', () => {
  const pending = held(T + 10 * SECOND)
  assert.match(summary(opening, pending, 250), /^Worked for 10s · Waited 4m( 0s)?\b/)
  // Decided: the call runs, then the next request. The wait stays a wait.
  const calls = { ...running(T + 250 * SECOND), approvalWaits: [{ start: T + 10 * SECOND, end: T + 250 * SECOND }] }
  assert.match(summary(opening, calls, 280), /^Worked for 40s · Waited 4m( 0s)?\b/)
  const next = [...opening, message('tool', 280, [{ functionResponse: { tool_use_id: 'c1', name: 'exec', response: { output: 'ok' }, executionTiming: timing(250, 280) } }])]
  const requesting = { state: 'requesting-model', busy: true, queueLength: 0, since: T + 280 * SECOND, active: { phase: 'normal-turn' }, approvalWaits: calls.approvalWaits }
  assert.match(summary(next, requesting, 290), /^Worked for 50s · Waited 4m( 0s)?\b/)
})

test('a call turned down or timed out lists its approval wait too', () => {
  for (const status of ['rejected', 'expired']) {
    const approval = { id: 'a-1', status, requestedAt: T + 10 * SECOND, decidedAt: T + 250 * SECOND }
    const ended = [...opening,
      message('tool', 250, [{ functionResponse: { tool_use_id: 'c1', name: 'exec', response: { error: status }, __meta: { approval } } }]),
      message('model', 260, [{ text: 'Not deployed.' }], { llmRequestId: 'r2', llmRequestTiming: timing(250, 260) }),
    ]
    assert.match(summary(ended, idle, 300), /^Worked for 20s · Waited 4m( 0s)?\b/, status)
  }
})
