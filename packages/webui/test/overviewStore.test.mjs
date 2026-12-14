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
  nodes: [{ id: 'master', online: true, sessions: 9 }, { id: 'gpu', online: false, sessions: 0 }],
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

test('choreography sends packets out and back, and marks denials and provider errors', async () => {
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
  assert.deepEqual(flights[0].legs.map(leg => leg.wire), [wireIds.sessionModel('main/a', 'fast'), wireIds.routeProvider('fast', 'p1')])
  assert.equal(flights[1].after, flights[0].key, 'the reply leaves once the request lands')
  assert.equal(flights[1].tone, 'err')
  assert.ok(!flights.some(item => item.legs.some(leg => leg.wire === wireIds.rulesTarget('mcp:docs'))), 'short tool calls do not fly')
  assert.deepEqual(marks.map(mark => mark.mark), ['code', 'deny'])
  assert.equal(marks[0].text, '503')
})

test('wires: configured routes stay faint, live flows light up and finished ones linger', async () => {
  const { OverviewStore, overviewWires, routeViews, nodeViews, mcpViews, wireIds } = await load()
  const store = new OverviewStore()
  store.apply(snapshot(), 1_000)
  const visible = () => ({ routes: routeViews(store, 1_000).routes, nodes: nodeViews(store).nodes, servers: mcpViews(store).servers })
  const byId = new Map(overviewWires(store, 1_000, visible()).map(wire => [wire.id, wire]))
  assert.equal(byId.get(wireIds.routeProvider('pair', 'p2')).state, 'static')
  assert.equal(byId.get(wireIds.sessionModel('main/busy', 'fast')).state, 'lit')
  assert.equal(byId.get(wireIds.rulesTarget('node:master')).state, 'static')
  assert.ok(!byId.has(wireIds.rulesTarget('node:gpu')), 'offline Nodes fold into a count')
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_100, events: [{ kind: 'model', phase: 'first', id: 1, at: 1_100 }] }, 1_100)
  assert.equal(new Map(overviewWires(store, 1_100, visible()).map(wire => [wire.id, wire])).get(wireIds.sessionModel('main/busy', 'fast')).state, 'flow')
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_200, events: [{ kind: 'model', phase: 'end', id: 1, outcome: 'ok', at: 1_200 }] }, 1_200)
  assert.equal(new Map(overviewWires(store, 1_200, visible()).map(wire => [wire.id, wire])).get(wireIds.sessionModel('main/busy', 'fast')).state, 'linger')
  assert.ok(!overviewWires(store, 60_000, visible()).some(wire => wire.id === wireIds.sessionModel('main/busy', 'fast')))
})

test('a provider shows its latest error and its age, within the window only', async () => {
  const { OverviewStore, providerViews } = await load()
  const store = new OverviewStore()
  // The snapshot's recent list gives the latest error; an older one of another status doesn't count.
  store.apply(snapshot({ recent: [
    { kind: 'model', id: 5, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 500, endedAt: 600, outcome: 'error', status: '429' },
    { kind: 'model', id: 4, sessionId: 'main/busy', route: 'fast', model: 'p1/m', provider: 'p1', attempt: 1, startedAt: 300, endedAt: 400, outcome: 'error', status: '503' },
  ] }), 1_000)
  assert.deepEqual(providerViews(store, 1_000).providers.find(view => view.key === 'p1').error, { status: '429', at: 600 })
  store.apply({ type: 'overview-delta', overviewId: 'ov', at: 1_100, events: [{ kind: 'model', phase: 'end', id: 1, outcome: 'error', errorKind: 'timeout', at: 1_100 }] }, 1_100)
  assert.deepEqual(providerViews(store, 1_100).providers.find(view => view.key === 'p1').error, { status: undefined, at: 1_100 }, 'an error without a status shows only its age')
  assert.equal(providerViews(store, 1_100 + 15 * 60_000).providers.find(view => view.key === 'p1').error, undefined, 'it leaves with the window')
})

test('Nodes carry the kind Main reports, and an unknown kind shows none', async () => {
  const { OverviewStore, nodeViews } = await load()
  const store = new OverviewStore()
  store.apply(snapshot({ topology: { ...topology, nodes: [{ id: 'master', name: 'master', kind: 'main', online: true, sessions: 1 }, { id: 'box', kind: 'provider', online: true }, { id: 'odd', kind: 'teleport', online: true }] } }), 1_000)
  assert.deepEqual(nodeViews(store).nodes.map(node => [node.id, node.kind]), [['master', 'main'], ['box', 'provider'], ['odd', undefined]])
})
