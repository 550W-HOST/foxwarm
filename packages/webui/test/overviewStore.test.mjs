import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

async function load() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/overview.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const topology = {
  sessions: { total: 9 },
  agents: [{ agent: 'main', sessions: 6 }, { agent: 'ops', sessions: 3 }],
  models: { default: 'fast', routes: [{ key: 'fast', provider: 'p1' }, { key: 'pair', provider: 'virtual', targets: ['p1/a', 'p2/b'] }], providers: [{ key: 'p1' }, { key: 'p2' }] },
  rules: { available: true, defaultAction: 'allow', rules: 2, agentLayers: 0 },
  nodes: [{ id: 'master', online: true }, { id: 'gpu', online: false }],
  mcp: [{ name: 'docs', enabled: true, status: 'ok', toolCount: 3 }],
  inputs: { channels: [{ id: 'tg', type: 'telegram', running: true, enabled: true }], webhooks: [{ id: 'ci' }], mcpClients: 0, timers: 2 },
}

const snapshot = (extra = {}) => ({
  type: 'overview-snapshot', overviewId: 'ov', at: 1_000, topology,
  sessions: [{ id: 'main/busy', agent: 'main', active: true, state: 'requesting-model', requestModel: 'fast', since: 900 }],
  inFlight: { models: [{ id: 1, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 950 }], tools: [], asks: [] },
  recent: [], cooldowns: [], counters: { windowMinutes: 15, modelRequests: 4 },
  ...extra,
})

test('a snapshot sets the view and deltas follow flights by ID', async () => {
  const { OverviewStore, rowActivity, sessionGroups } = await load()
  const store = new OverviewStore()
  assert.deepEqual(store.apply(snapshot(), 1_000), [], 'a snapshot animates nothing')
  assert.equal(store.ready, true)
  assert.equal(store.models.size, 1)
  assert.equal(rowActivity(store, store.rows.get('main/busy'), 1_000).activity.kind, 'model')

  const events = store.apply({
    type: 'overview-delta', overviewId: 'ov', at: 1_250,
    events: [
      { kind: 'model', phase: 'first', id: 1, at: 1_100 },
      { kind: 'tool', phase: 'start', id: 7, sessionId: 'main/busy', tool: { source: 'node', name: 'exec', node: 'master' }, at: 1_150 },
      { kind: 'tool', phase: 'end', id: 7, ok: true, at: 1_200 },
      { kind: 'tool', phase: 'end', id: 99, ok: true, at: 1_200 },
      { kind: 'deny', sessionId: 'ops/x', tool: { source: 'node', name: 'edit', node: 'master' }, rule: { layer: 'global', id: 'no-edit' }, at: 1_210 },
    ],
    counters: { windowMinutes: 15, modelRequests: 4, toolCalls: 1, denied: 1 },
  }, 1_250)
  assert.deepEqual(events.map(event => event.kind), ['model-first', 'tool-start', 'tool-end', 'deny'], 'an end without a known start is dropped')
  assert.equal(events[1].short, true, 'a tool that starts and ends in one delta only lights its wires')
  assert.equal(store.models.get(1).firstAt, 1_100)
  assert.equal(store.tools.size, 0)
  assert.deepEqual(store.recent.map(item => item.kind), ['deny', 'tool'])
  assert.equal(store.counters.toolCalls, 1)

  const groups = sessionGroups(store, 1_250)
  assert.deepEqual(groups.agents.map(group => group.agent), ['main', 'ops'])
  assert.equal(groups.agents[1].rows[0].activity.kind, 'denied', 'a denial marks the Session row for a moment')
  assert.equal(groups.total, 9)

  // The Session goes idle: its row lingers, then leaves.
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_300, events: [{ kind: 'model', phase: 'end', id: 1, outcome: 'ok', at: 1_290 }], sessions: [{ id: 'main/busy', agent: 'main', active: false }] }, 1_300)
  assert.equal(store.rows.size, 0)
  assert.ok(store.visibleRows(1_300).some(row => row.id === 'main/busy'))
  const expiry = store.nextExpiry(1_300)
  assert.ok(expiry > 1_300)
  store.prune(100_000)
  assert.equal(store.visibleRows(100_000).length, 0)
  assert.equal(store.nextExpiry(100_000), null, 'nothing left to schedule while idle')
})

test('a tool batch stays active after the last flight ends, without a call identity or count', async () => {
  const { OverviewStore, sessionGroups } = await load()
  const store = new OverviewStore()
  const session = { id: 'main/busy', agent: 'main', active: true, state: 'running-tool', since: 900 }
  const tool = { source: 'builtin', name: 'run_script' }
  store.apply(snapshot({ sessions: [session], inFlight: { tools: [{ id: 7, sessionId: session.id, tool, startedAt: 900 }] } }), 1_000)
  const row = now => sessionGroups(store, now).agents[0].rows[0]
  assert.equal(row(1_000).activity.tool.name, 'run_script', 'a known flight takes precedence')
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_250, events: [{ kind: 'tool', phase: 'end', id: 7, ok: true, at: 1_200 }], sessions: [{ ...session, since: 1_200 }] }, 1_250)
  const settling = row(1_250)
  assert.deepEqual(settling.activity, { kind: 'tool' })
  assert.equal(settling.tone, 'tool')
  assert.equal(settling.since, 1_200)
  assert.equal(store.tools.size, 0)
})

test('a gap keeps the view until the next snapshot replaces it', async () => {
  const { OverviewStore } = await load()
  const store = new OverviewStore()
  store.apply(snapshot(), 1_000)
  assert.deepEqual(store.apply({ type: 'overview-gap', overviewId: 'ov', at: 2_000 }, 2_000), [])
  assert.equal(store.models.size, 1)
  store.apply(snapshot({ sessions: [], inFlight: { models: [], tools: [], asks: [] } }), 2_100)
  assert.equal(store.models.size, 0)
  assert.equal(store.rows.size, 0)
})

test('a backlog of failures yields space to work and waits without inflating Node activity', async () => {
  const { OverviewStore, sessionGroups, nodeViews } = await load()
  const store = new OverviewStore()
  const failures = Array.from({ length: 42 }, (_, i) => ({ id: `failure-${i}`, agent: `agent-${i % 7}`, active: true, state: 'llm-failed' }))
  store.apply(snapshot({ sessions: [
    ...failures,
    { id: 'pending', agent: 'agent-0', active: true, state: 'waiting' },
    { id: 'work', agent: 'z', active: true, state: 'running-tool' },
  ], inFlight: { models: [], tools: [{ id: 1, sessionId: 'work', tool: { source: 'node', name: 'exec' }, startedAt: 900 }], asks: [] } }), 1_000)
  const { agents } = sessionGroups(store, 1_000)
  assert.equal(agents[0].rows[0].row.id, 'pending')
  assert.equal(agents.at(-1).rows[0].row.id, 'work')
  assert.equal(nodeViews(store, 1_000).nodes[0].active, 1)
})

test('ordinary waits yield to running Sessions at both display limits', async () => {
  const { OverviewStore, sessionGroups } = await load()
  const visible = sessions => {
    const store = new OverviewStore()
    store.apply(snapshot({ sessions, inFlight: { models: [], tools: [], asks: [] } }), 1_000)
    return sessionGroups(store, 1_000).agents.flatMap(group => group.rows.map(view => view.row.id))
  }
  const work = { id: 'work', agent: 'z', active: true, state: 'running-tool' }
  const waits = (agent, count) => Array.from({ length: count }, (_, i) => ({ id: `${agent}/${i}`, agent, active: true, state: 'waiting' }))
  assert.ok(visible([...waits('z', 6), work]).includes('work'))
  assert.ok(visible([...'abcdef'].flatMap(agent => waits(agent, 5)).concat(work)).includes('work'))
  assert.deepEqual(visible([
    { ...work, id: 'failure', state: 'llm-failed' },
    ...waits('z', 1), work,
    { ...work, id: 'question', state: 'waiting', hasOpenQuestion: true },
    { ...work, id: 'approval', awaitingApproval: true },
  ]), ['approval', 'question', 'work', 'z/0', 'failure'])
})

test('rows are capped per Agent and overall; quiet Agents share one line', async () => {
  const { OverviewStore, sessionGroups, AGENT_ROW_LIMIT, TOTAL_ROW_LIMIT } = await load()
  const store = new OverviewStore()
  const sessions = []
  for (let agent = 0; agent < 8; agent++) for (let index = 0; index < 7; index++) sessions.push({ id: `a${agent}/s${index}`, agent: `a${agent}`, active: true, state: 'waiting' })
  store.apply(snapshot({ topology: { ...topology, agents: [...Array(8).keys()].map(agent => ({ agent: `a${agent}`, sessions: 7 })).concat([{ agent: 'idle', sessions: 4 }]) }, sessions, inFlight: { models: [], tools: [], asks: [] } }), 1_000)
  const groups = sessionGroups(store, 1_000)
  assert.equal(groups.agents[0].rows.length, AGENT_ROW_LIMIT)
  assert.equal(groups.agents[0].more, 7 - AGENT_ROW_LIMIT)
  assert.equal(groups.agents.reduce((sum, group) => sum + group.rows.length, 0), TOTAL_ROW_LIMIT)
  assert.ok(groups.agents.at(-1).folded)
  assert.deepEqual(groups.quiet, [{ agent: 'idle', sessions: 4 }])
  const expanded = sessionGroups(store, 1_000, new Set(['a0']))
  assert.equal(expanded.agents[0].rows.length, 7)
})

test('choreography sends packets out and back inside the Main server, and marks denials and provider errors', async () => {
  const { overviewChoreography, wireIds } = await load()
  const flight = { id: 3, sessionId: 'main/a', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 0 }
  const tool = { id: 4, sessionId: 'main/a', tool: { source: 'mcp', name: 'search', server: 'docs' }, startedAt: 0 }
  const { flights, marks } = overviewChoreography([
    { kind: 'model-start', flight, short: false },
    { kind: 'model-end', flight, outcome: 'error', status: '503', retry: true, short: false },
    { kind: 'tool-start', flight: tool, short: true },
    { kind: 'tool-end', flight: tool, ok: true, short: true },
    { kind: 'deny', sessionId: 'main/a', tool: { source: 'node', name: 'edit', node: 'master' } },
  ])
  assert.deepEqual(flights[0].legs.map(leg => leg.wire), [wireIds.sessionModel('main/a', 'fast')], 'a request flies to its model key, not on to the API')
  assert.equal(flights[1].after, flights[0].key, 'the reply leaves once the request lands')
  assert.equal(flights[1].tone, 'err')
  assert.ok(!flights.some(item => item.key === 't4' || item.after === 't4'), 'short tool calls do not fly')
  assert.deepEqual(marks.map(mark => mark.mark), ['code', 'deny'])
  assert.equal(marks[0].text, '503')
  assert.equal(marks[0].anchor.keys[0], 'mk:fast', 'a provider error is marked where the request left the Session')

  // A call to a Node or MCP server stops at the Rules hub; a built-in tool goes on below it.
  const exec = { id: 5, sessionId: 'main/a', tool: { source: 'node', name: 'exec', node: 'gpu' }, startedAt: 0 }
  const script = { id: 6, sessionId: 'main/a', tool: { source: 'builtin', name: 'run_script' }, startedAt: 0 }
  const calls = overviewChoreography([
    { kind: 'tool-start', flight: exec, short: false },
    { kind: 'tool-start', flight: script, short: false },
    { kind: 'tool-end', flight: script, ok: true, short: false },
    { kind: 'input', sessionId: 'main/a', source: 'mcp-server', ref: 'docs' },
    { kind: 'input', sessionId: 'main/a', source: 'webui' },
  ]).flights
  assert.deepEqual(calls.map(item => item.legs.map(leg => leg.wire + (leg.reverse ? '<' : ''))), [
    [wireIds.sessionRules('main/a')],
    [wireIds.sessionRules('main/a'), wireIds.rulesBuiltin()],
    [wireIds.rulesBuiltin() + '<', wireIds.sessionRules('main/a') + '<'],
    [wireIds.input('webui', undefined, 'main/a')],
  ], 'an MCP server notification has no input card to fly from')
})

test('wires: only live flows and their fade; configured routes and idle targets have none', async () => {
  const { OverviewStore, overviewWires, wireIds } = await load()
  const store = new OverviewStore()
  store.apply(snapshot(), 1_000)
  const wires = now => new Map(overviewWires(store, now).map(wire => [wire.id, wire]))
  assert.deepEqual([...wires(1_000).keys()], [wireIds.sessionModel('main/busy', 'fast')], 'no standby wire to a configured route or the built-in tools, and none to the model API')
  assert.equal(wires(1_000).get(wireIds.sessionModel('main/busy', 'fast')).state, 'lit')
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_100, events: [{ kind: 'model', phase: 'first', id: 1, at: 1_100 }] }, 1_100)
  assert.equal(wires(1_100).get(wireIds.sessionModel('main/busy', 'fast')).state, 'flow')
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_200, events: [{ kind: 'model', phase: 'end', id: 1, outcome: 'ok', at: 1_200 }] }, 1_200)
  assert.equal(wires(1_200).get(wireIds.sessionModel('main/busy', 'fast')).state, 'linger')
  assert.deepEqual([...wires(60_000).keys()], [], 'once the fade is over nothing is drawn')
  // No wire leaves the Main server: a call on a Node or MCP server lights only the Rules hub's
  // wire; a built-in tool also lights the one down to the built-in tools.
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 60_000, events: [
    { kind: 'tool', phase: 'start', id: 7, sessionId: 'main/busy', tool: { source: 'node', name: 'exec', node: 'master' }, at: 60_000 },
    { kind: 'tool', phase: 'start', id: 8, sessionId: 'ops/x', tool: { source: 'mcp', name: 'search', server: 'docs' }, at: 60_000 },
  ] }, 60_000)
  assert.deepEqual([...wires(60_000).keys()].sort(), [wireIds.sessionRules('main/busy'), wireIds.sessionRules('ops/x')])
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 60_100, events: [
    { kind: 'tool', phase: 'end', id: 7, ok: true, at: 60_100 },
    { kind: 'tool', phase: 'end', id: 8, ok: true, at: 60_100 },
    { kind: 'tool', phase: 'start', id: 9, sessionId: 'ops/x', tool: { source: 'builtin', name: 'run_script' }, at: 60_100 },
  ] }, 60_100)
  assert.deepEqual([...wires(60_100)].map(([id, wire]) => id + ':' + wire.state).sort(), [wireIds.rulesBuiltin() + ':lit', wireIds.sessionRules('main/busy') + ':linger', wireIds.sessionRules('ops/x') + ':lit'])
})

test('a Session row relates to its model keys, their APIs and its Nodes; a model key to its APIs and Sessions', async () => {
  const { OverviewStore, overviewRelations, wireRelated, overviewWires, ROW_LINGER_MS } = await load()
  const store = new OverviewStore()
  store.apply(snapshot({
    sessions: [
      { id: 'main/busy', agent: 'main', active: true, state: 'requesting-model', requestModel: 'fast', model: 'fast', node: 'gpu', since: 900 },
      // Placed on master (no Node), configured with the virtual key, a command running on gpu.
      { id: 'ops/x', agent: 'ops', active: true, state: 'running-tool', model: 'pair', since: 900, execs: 1, execNodes: { gpu: 1 } },
    ],
    inFlight: {
      models: [{ id: 1, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 950 }],
      tools: [{ id: 2, sessionId: 'ops/x', tool: { source: 'mcp', name: 'search', server: 'docs' }, startedAt: 950 }],
      asks: [],
    },
  }), 1_000)
  const keys = focus => [...overviewRelations(store, focus, 1_000)].sort()
  assert.deepEqual(keys({ kind: 'session', id: 'main/busy' }), ['api:p1', 'mk:fast', 'node:gpu', 's:main/busy'])
  assert.deepEqual(keys({ kind: 'session', id: 'ops/x' }), ['api:p1', 'api:p2', 'mcp:docs', 'mk:pair', 'node:gpu', 'node:master', 's:ops/x'], 'a key without a request in flight relates to every API it can use')
  assert.deepEqual(keys({ kind: 'route', key: 'fast' }), ['api:p1', 'mk:fast', 's:main/busy'])
  assert.deepEqual(keys({ kind: 'route', key: 'pair' }), ['api:p1', 'api:p2', 'mk:pair', 's:ops/x'])
  // A wire belongs to the highlight only when every row it joins does.
  const related = overviewRelations(store, { kind: 'route', key: 'pair' }, 1_000)
  assert.deepEqual(overviewWires(store, 1_000).map(wire => [wire.id, wireRelated(wire, related)]).sort(), [['sm|main/busy|fast', false], ['sr|ops/x', true]])

  // Both go idle. While their rows linger they keep their configured key and their Node, both
  // ways; the finished call and the background command no longer relate.
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_100, events: [
    { kind: 'model', phase: 'end', id: 1, outcome: 'ok', at: 1_100 },
    { kind: 'tool', phase: 'end', id: 2, ok: true, at: 1_100 },
  ], sessions: [{ id: 'main/busy', agent: 'main', active: false, model: 'fast', node: 'gpu' }, { id: 'ops/x', agent: 'ops', active: false, model: 'pair' }] }, 1_100)
  const at = now => focus => [...overviewRelations(store, focus, now)].sort()
  assert.deepEqual(at(1_200)({ kind: 'session', id: 'main/busy' }), ['api:p1', 'mk:fast', 'node:gpu', 's:main/busy'])
  assert.deepEqual(at(1_200)({ kind: 'session', id: 'ops/x' }), ['api:p1', 'api:p2', 'mk:pair', 'node:master', 's:ops/x'])
  assert.deepEqual(at(1_200)({ kind: 'route', key: 'fast' }), ['api:p1', 'mk:fast', 's:main/busy'])
  // Once the linger is over, nothing relates to the Session any more.
  const later = 1_100 + ROW_LINGER_MS + 1
  assert.deepEqual(at(later)({ kind: 'session', id: 'main/busy' }), ['s:main/busy'])
  assert.deepEqual(at(later)({ kind: 'route', key: 'fast' }), ['api:p1', 'mk:fast'])
})

test('target cards pulse when a request or call starts there and at a first output', async () => {
  const { overviewPulses } = await load()
  const flight = { id: 3, sessionId: 'main/a', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 0 }
  const call = (id, tool) => ({ kind: 'tool-start', flight: { id, sessionId: 'main/a', tool, startedAt: 0 }, short: true })
  assert.deepEqual(overviewPulses([
    { kind: 'model-start', flight, short: false },
    { kind: 'model-first', flight: { ...flight, provider: 'p2' } },
    call(4, { source: 'node', name: 'exec', node: 'gpu' }),
    call(5, { source: 'mcp', name: 'search', server: 'docs' }),
    call(6, { source: 'builtin', name: 'run_script' }),
    { kind: 'model-end', flight, outcome: 'ok', short: false },
    { kind: 'model-start', flight: { ...flight, id: 9 }, short: true },
  ]), ['api:p1', 'api:p2', 'node:gpu', 'mcp:docs'])
})

test('a target gets a card while it has work and for a linger after it, in the order it started', async () => {
  const { OverviewStore, providerViews, nodeViews, mcpViews, ROW_LINGER_MS } = await load()
  const store = new OverviewStore()
  store.apply(snapshot(), 1_000)
  const providers = now => providerViews(store, now).providers.map(view => view.key)
  assert.deepEqual(providers(1_000), ['api:p1'])
  assert.deepEqual(providerViews(store, 1_000).idle, { names: ['p2'], more: 0, busy: 0, total: 2 })
  assert.deepEqual(nodeViews(store, 1_000), { nodes: [], idle: { names: ['master'], more: 0, busy: 0, total: 1 }, offline: 1 }, 'idle online Nodes are named; offline ones only counted')
  assert.deepEqual(mcpViews(store, 1_000).servers, [])
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_100, events: [
    { kind: 'model', phase: 'start', id: 2, sessionId: 'ops/x', route: 'pair', model: 'p2/b', provider: 'p2', attempt: 1, at: 1_100 },
    { kind: 'tool', phase: 'start', id: 8, sessionId: 'ops/x', tool: { source: 'mcp', name: 'search', server: 'docs' }, at: 1_100 },
    { kind: 'tool', phase: 'start', id: 9, sessionId: 'main/busy', tool: { source: 'node', name: 'exec', node: 'master' }, at: 1_100 },
  ], sessions: [{ id: 'ops/x', agent: 'ops', active: true, node: 'master', execs: 2, execNodes: { master: 2 } }] }, 1_100)
  assert.deepEqual(providers(1_100), ['api:p1', 'api:p2'])
  assert.deepEqual(mcpViews(store, 1_100).servers.map(view => [view.key, view.running]), [['mcp:docs', 1]])
  // The exec and the other Session's two background commands run there; two Sessions are active there.
  assert.deepEqual(nodeViews(store, 1_100).nodes.map(view => [view.key, view.running, view.active]), [['node:master', 3, 2]])
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_200, events: [{ kind: 'model', phase: 'end', id: 1, outcome: 'ok', at: 1_200 }] }, 1_200)
  assert.deepEqual(providers(5_000), ['api:p1', 'api:p2'], 'a finished target keeps its card and its place for a while')
  assert.equal(providerViews(store, 5_000).providers[0].inFlight, 0)
  assert.ok(store.nextExpiry(1_200) <= 1_200 + ROW_LINGER_MS, 'the view redraws when the linger ends')
  assert.deepEqual(providers(1_200 + ROW_LINGER_MS + 1), ['api:p2'])
  assert.deepEqual(providerViews(store, 1_200 + ROW_LINGER_MS + 1).idle.names, ['p1'])
  // Working again, it comes back after the cards already shown.
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 20_000, events: [{ kind: 'model', phase: 'start', id: 3, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, at: 20_000 }] }, 20_000)
  assert.deepEqual(providers(20_000), ['api:p2', 'api:p1'])
  // A resynchronizing snapshot keeps the order of the cards that still have work.
  store.apply(snapshot({ inFlight: { models: [
    { id: 3, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 20_000 },
    { id: 2, sessionId: 'ops/x', route: 'pair', model: 'p2/b', provider: 'p2', attempt: 1, startedAt: 1_100 },
  ], tools: [], asks: [] } }), 21_000)
  assert.deepEqual(providers(21_000), ['api:p2', 'api:p1'])
})

test('a cooling model keeps its provider on a card', async () => {
  const { OverviewStore, providerViews } = await load()
  const store = new OverviewStore()
  store.apply(snapshot({ inFlight: { models: [], tools: [], asks: [] }, cooldowns: [{ route: 'pair', target: 'p2/b', until: 9_000 }] }), 1_000)
  assert.deepEqual(providerViews(store, 1_000).providers.map(view => view.key), ['api:p2'])
  assert.deepEqual(providerViews(store, 9_100).providers, [])
})

test('a provider shows its latest error and its age, within the window only', async () => {
  const { OverviewStore, providerViews } = await load()
  const store = new OverviewStore()
  // The snapshot's recent list gives the latest error; an older one of another status doesn't count.
  store.apply(snapshot({ recent: [
    { kind: 'model', id: 5, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 500, endedAt: 600, outcome: 'error', status: '429' },
    { kind: 'model', id: 4, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 300, endedAt: 400, outcome: 'error', status: '503' },
  ] }), 1_000)
  assert.deepEqual(providerViews(store, 1_000).providers.find(view => view.name === 'p1').error, { status: '429', at: 600 })
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_100, events: [{ kind: 'model', phase: 'end', id: 1, outcome: 'error', errorKind: 'timeout', at: 1_100 }] }, 1_100)
  assert.deepEqual(providerViews(store, 1_100).providers.find(view => view.name === 'p1').error, { status: undefined, at: 1_100 }, 'an error without a status shows only its age')
  assert.deepEqual(providerViews(store, 1_100 + 15 * 60_000).providers, [], 'it leaves with the window, and the card with it')
})

test('Nodes carry the kind Main reports, and an unknown kind shows none', async () => {
  const { OverviewStore, nodeViews } = await load()
  const store = new OverviewStore()
  const exec = (id, node) => ({ id, sessionId: 'main/busy', tool: { source: 'node', name: 'exec', node }, startedAt: 900 })
  store.apply(snapshot({
    topology: { ...topology, nodes: [{ id: 'master', name: 'master', kind: 'main', online: true }, { id: 'box', kind: 'provider', online: true }, { id: 'odd', kind: 'teleport', online: true }] },
    inFlight: { models: [], tools: [exec(1, 'master'), exec(2, 'box'), exec(3, 'odd')], asks: [] },
  }), 1_000)
  assert.deepEqual(nodeViews(store, 1_000).nodes.map(node => [node.id, node.kind]), [['master', 'main'], ['box', 'provider'], ['odd', undefined]])
})

test('background commands count on the Node they run on and linger there when they end', async () => {
  const { OverviewStore, nodeViews, ROW_LINGER_MS } = await load()
  const store = new OverviewStore()
  const nodes = [{ id: 'master', online: true }, { id: 'box', online: true }]
  // The Session started a command on box, then selected master.
  store.apply(snapshot({ topology: { ...topology, nodes }, inFlight: { models: [], tools: [], asks: [] },
    sessions: [{ id: 'main/mover', agent: 'main', active: true, node: 'master', state: 'idle', execs: 1, execNodes: { box: 1 } }] }), 1_000)
  assert.deepEqual(nodeViews(store, 1_000).nodes.map(view => [view.key, view.running, view.active]), [['node:box', 1, 0]], 'no phantom command on master, which keeps only its placement')
  assert.deepEqual(nodeViews(store, 1_000).idle.names, ['master'])
  // The command ends and the Session goes idle: box keeps its card for the linger.
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 2_000, sessions: [{ id: 'main/mover', agent: 'main', active: false }] }, 2_000)
  assert.deepEqual(nodeViews(store, 2_000).nodes.map(view => [view.key, view.running]), [['node:box', 0]])
  assert.deepEqual(nodeViews(store, 2_000 + ROW_LINGER_MS + 1).nodes, [])
  // A linger survives a resynchronizing snapshot, and work that ended across the gap lingers too.
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 30_000, sessions: [{ id: 'main/mover', agent: 'main', active: true, node: 'master', execs: 1, execNodes: { box: 1 } }],
    events: [{ kind: 'tool', phase: 'start', id: 4, sessionId: 'main/other', tool: { source: 'node', name: 'exec', node: 'master' }, at: 30_000 }] }, 30_000)
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 31_000, events: [{ kind: 'tool', phase: 'end', id: 4, ok: true, at: 31_000 }] }, 31_000)
  store.apply(snapshot({ topology: { ...topology, nodes }, inFlight: { models: [], tools: [], asks: [] }, sessions: [] }), 32_000)
  // (Within the delta the tool start on master came before the row that started box's command.)
  assert.deepEqual(nodeViews(store, 32_000).nodes.map(view => view.key), ['node:master', 'node:box'], 'master was lingering; box ended across the gap')
  assert.deepEqual(nodeViews(store, 31_000 + ROW_LINGER_MS + 1).nodes.map(view => view.key), ['node:box'])
  assert.deepEqual(nodeViews(store, 32_000 + ROW_LINGER_MS + 1).nodes, [])
})

test('cards follow the order work started in, also within one delta', async () => {
  const { OverviewStore, providerViews } = await load()
  const store = new OverviewStore()
  store.apply(snapshot({ inFlight: { models: [], tools: [], asks: [] } }), 1_000)
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_100, events: [
    { kind: 'model', phase: 'start', id: 5, sessionId: 'main/a', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, at: 1_050 },
    { kind: 'model', phase: 'end', id: 5, outcome: 'ok', at: 1_060 },
    { kind: 'model', phase: 'start', id: 6, sessionId: 'main/b', route: 'pair', model: 'p2/b', provider: 'p2', attempt: 1, at: 1_070 },
  ] }, 1_100)
  assert.deepEqual(providerViews(store, 1_100).providers.map(view => view.key), ['api:p1', 'api:p2'], 'a call that started and ended in the delta lingers, before the one that started after it')
})

test('the latest list continues with calls from before the feed, once each', async () => {
  const { OverviewStore } = await load()
  const call = (n, startedAt, more = {}) => ({ sessionId: `main/c${n}`, tool: 'exec', source: 'node', server: null, node: 'master', startedAt, durationMs: 100, outcome: 'ok', rules: null, ...more })
  const names = store => store.latest().map(item => `${item.sessionId}:${item.kind}`)
  // Nobody watched before: everything that finished before the snapshot comes from Activity.
  const store = new OverviewStore(), first = { ...snapshot(), at: 100_000 }
  store.apply(first, 100_000)
  store.setPast([call(1, 99_950), call(2, 90_000), call(3, 80_000, { outcome: 'denied', rules: [{ layer: 'global', id: 'no-exec', effect: 'deny' }] }),
    call(4, 70_000, { outcome: 'approval-rejected' }), call(5, 60_000, { sessionId: null }), call(6, 60_000, { deleted: true }), call(7, 50_000, { currentSessionId: 'main/moved' })], first)
  assert.deepEqual(names(store), ['main/c2:tool', 'main/c3:deny', 'main/c4:ask', 'main/moved:tool'])
  assert.equal(store.latest()[1].rule.id, 'no-exec')
  // New work comes first, and a resynchronizing snapshot keeps what came before.
  const recent = [{ kind: 'tool', id: 9, sessionId: 'main/new', tool: { source: 'node', name: 'exec', node: 'master' }, startedAt: 101_000, endedAt: 102_000, ok: true }]
  const again = { ...snapshot({ recent }), at: 103_000 }
  store.apply(again, 103_000)
  assert.equal(names(store)[0], 'main/new:tool')
  assert.equal(names(store).length, 5)
  // A call that ends while the first snapshot is prepared is in Activity and in the next delta: it
  // shows once, also after a resynchronizing snapshot, and one like it a moment earlier stays.
  const early = new OverviewStore(), blank = { ...snapshot(), at: 10_000 }
  const live = { id: 11, sessionId: 'main/c1', tool: { source: 'node', name: 'exec', node: 'master' } }
  early.apply(blank, 10_000)
  early.setPast([call(1, 9_840), call(1, 9_810), call(1, 9_000)], blank)
  assert.equal(names(early).length, 3)
  early.apply({ type: 'overview-delta', at: 10_010, events: [{ kind: 'tool', phase: 'start', ...live, at: 9_860 }, { kind: 'tool', phase: 'end', id: 11, ok: true, at: 9_942 }] }, 10_010)
  assert.deepEqual(early.latest().map(item => item.endedAt), [9_942, 9_910, 9_100])
  const resync = { ...snapshot({ recent: [{ kind: 'tool', ...live, startedAt: 9_860, endedAt: 9_942, ok: true }] }), at: 11_000 }
  early.apply(resync, 11_000)
  assert.equal(names(early).length, 3)
  // Another page watched already: only calls before its list are added, up to its first entry.
  const second = new OverviewStore()
  second.apply(again, 103_000)
  second.setPast([call(8, 101_950), { ...call(0, 101_890), sessionId: 'main/new' }, call(3, 101_500), call(2, 90_000)], again)
  assert.deepEqual(names(second), ['main/new:tool', 'main/c3:tool', 'main/c2:tool'])
  second.reset()
  assert.deepEqual(names(second), [])
})

test('hours of traffic keep the store bounded without the view pruning it', async () => {
  const { OverviewStore } = await load()
  const store = new OverviewStore()
  store.apply(snapshot({ inFlight: { models: [], tools: [], asks: [] } }), 0)
  // A frame every 300 ms for two hours; every 10th frame a new short-lived target, a Session
  // running a command on a new Node until five frames later, a denial, an input, and a provider
  // error now and then. Nothing calls prune or the views.
  let id = 100
  for (let frame = 1; frame <= 24_000; frame++) {
    const now = frame * 300
    const events = []
    if (frame % 10 === 0) {
      const n = frame / 10
      events.push(
        { kind: 'tool', phase: 'start', id: ++id, sessionId: `main/s${n}`, tool: { source: n % 2 ? 'node' : 'mcp', name: 'call', node: `node-${n}`, server: `server-${n}` }, at: now },
        { kind: 'tool', phase: 'end', id, ok: true, at: now },
        { kind: 'model', phase: 'start', id: ++id, sessionId: `main/s${n}`, route: 'fast', model: 'p1/m', provider: n % 50 ? 'p1' : 'p2', attempt: 1, at: now },
        { kind: 'model', phase: 'end', id, outcome: n % 7 ? 'ok' : 'error', status: '503', at: now },
        { kind: 'deny', sessionId: `main/s${n}`, tool: { source: 'node', name: 'edit', node: 'master' }, at: now },
        { kind: 'input', sessionId: `main/s${n}`, source: 'webui', at: now },
      )
    }
    const sessions = frame % 10 === 0 ? [{ id: `main/s${frame / 10}`, agent: 'main', active: true, execs: 1, execNodes: { [`exec-node-${frame}`]: 1 } }]
      : frame % 10 === 5 ? [{ id: `main/s${(frame - 5) / 10}`, agent: 'main', active: false }] : []
    store.apply({ type: 'overview-delta', overviewId: 'ov', at: now, events, sessions }, now)
  }
  const sizes = Object.fromEntries(['targetLingers', 'promoted', 'providerErrors', 'lingers', 'flashes', 'lingerRows'].map(key => [key, store[key].size]))
  // About 12 s of targets (4 frames of new work each 3 s, with their exec Nodes), the last 2.4 s of wires.
  for (const [key, size] of Object.entries(sizes)) assert.ok(size <= 20, `${key} holds ${size} entries: ${JSON.stringify(sizes)}`)
  assert.ok(store.rows.size <= 2, 'the snapshot\'s busy row and at most one traffic row are active')
  assert.ok(store.recent.length <= 40)
})
