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
const { buildWaterfallModel, buildTimeScale, waterfallItems, waterfallRows, waterfallTotals, busyIntervals, intervalsMs } = await load('../src/sessionWaterfall.ts')
const { OverviewStore, sessionGroups } = await load('../src/overview.ts')
const { activityLabel } = await load('../src/components/conversationActivity.ts')

const SECOND = 1000
const held = (since, waits = [{ start: since }]) => ({ state: 'running-tool', busy: true, queueLength: 0, since, awaitingApproval: true, approvalWaits: waits, tool: { id: 'c1', name: 'exec', argsPreview: 'Deploy 0.9.2', startedAt: since, approval: { id: 'a-1', status: 'pending' } } })
const running = since => ({ state: 'running-tool', busy: true, queueLength: 0, since, tool: { id: 'c1', name: 'exec', startedAt: since } })
const idle = { state: 'idle', busy: false, queueLength: 0 }

test('a branch combines overlapping work across descendants without counting approval time', () => {
  const sessions = [{ id: 'lead' }, { id: 'child', parentSessionId: 'lead' }, { id: 'leaf', parentSessionId: 'child' }]
  const events = [
    { sessionId: 'lead', seq: 1, kind: 'llm', start: 30, end: 60, usage: { cost: 1 } },
    { sessionId: 'child', seq: 1, kind: 'llm', start: 10, end: 40, usage: { cost: 2 } },
    { sessionId: 'leaf', seq: 1, kind: 'llm', start: 45, end: 70, usage: { cost: 4 } },
    { sessionId: 'leaf', seq: 2, kind: 'tool', name: 'exec', approval: { start: 70, end: 90 }, start: 90, end: 95 },
    { sessionId: 'lead', seq: 2, kind: 'llm', start: 110, end: 120, usage: { cost: 8 } },
  ]
  const model = buildWaterfallModel({ sessions, events, links: [], peers: [] }, 130)
  const rows = expanded => waterfallRows(model, new Map(), call => call.start < 100, () => false, new Map([['session|lead', expanded]]))
  const [branch, summary] = rows(true)
  assert.deepEqual(busyIntervals(branch.calls, 0, 100), [[10, 70], [90, 95]])
  assert.equal(waterfallTotals(branch.calls).cost, 7)
  assert.deepEqual(branch.calls, rows(false)[0].calls)
  assert.deepEqual(busyIntervals(summary.calls, 0, 100), [[30, 60]])
  assert.equal(waterfallTotals(summary.calls).cost, 1)
})

test('a failed attempt spans only a nearby recovery and does not imply missing usage', () => {
  const start = 1_000_000
  const failed = { sessionId: 's', seq: 1, kind: 'llm', status: 'error', start, end: start }
  const model = (gap, links = []) => buildWaterfallModel({
    sessions: [{ id: 's', runtimeState: idle }], peers: [], links, cursors: {},
    events: [failed, { sessionId: 's', seq: 3, kind: 'llm', partial: true, start: start + gap, end: start + gap + SECOND }],
  }, start + gap + SECOND).sessions.get('s').calls.find(call => call.failed)
  const retry = model(600 * SECOND)
  assert.equal(retry.end, start + 600 * SECOND)
  assert.equal(model(601 * SECOND).end, start)
  assert.equal(model(30 * SECOND, [{ key: 'input', kind: 'user', from: { lane: 'user' }, to: { sessionId: 's', seq: 2, at: start + SECOND }, sentAt: start + SECOND }]).end, start)
  const totals = waterfallTotals([retry])
  assert.equal(totals.failed, 1)
  assert.equal(totals.withoutCost, 0)
  assert.equal(totals.withoutTokens, 0)
})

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
  const script = running(now - 100 * SECOND)
  script.tool.heldMs = 60 * SECOND
  const [call] = buildWaterfallModel(sequence([], script), now).sessions.get('main/a').calls
  assert.equal(call.end - call.start, 40 * SECOND)
  // Asking beside a command that still runs: the turn itself has no wait yet, the script has.
  const asking = held(now - 100 * SECOND, undefined)
  delete asking.approvalWaits
  asking.tool.approval.since = now - 20 * SECOND
  const [wait] = buildWaterfallModel(sequence([], asking), now).sessions.get('main/a').calls
  assert.equal(wait.end - wait.start, 20 * SECOND)
})

// Timing facts are asserted in dotnet/Foxwarm.Tests/Channels/ConversationActivityTests.cs.
const turn = (facts) => ({
  detailCount: 1, called: 1, created: 0, sent: 0, received: 0, requestFailed: false,
  complete: true, dynamic: true, workedShown: true, runningField: 'worked', ...facts,
})

test('a running turn lists its approval wait apart from its work, during and after the wait', () => {
  assert.match(activityLabel(turn({ workedMs: 10 * SECOND, waitedMs: 240 * SECOND, elapsedMs: 250 * SECOND }), false), /^Worked for 10s · Waited 4m( 0s)?\b/)
  // Decided: the call runs, then the next request. The wait stays a wait.
  assert.match(activityLabel(turn({ workedMs: 40 * SECOND, waitedMs: 240 * SECOND, elapsedMs: 280 * SECOND }), false), /^Worked for 40s · Waited 4m( 0s)?\b/)
  assert.match(activityLabel(turn({ workedMs: 50 * SECOND, waitedMs: 240 * SECOND, elapsedMs: 290 * SECOND }), false), /^Worked for 50s · Waited 4m( 0s)?\b/)
})

test('a call turned down or timed out lists its approval wait too', () => {
  for (const status of ['rejected', 'expired']) {
    const ended = turn({ dynamic: false, runningField: undefined, workedMs: 20 * SECOND, waitedMs: 240 * SECOND, elapsedMs: 260 * SECOND })
    assert.match(activityLabel(ended, false), /^Worked for 20s · Waited 4m( 0s)?\b/, status)
  }
})
