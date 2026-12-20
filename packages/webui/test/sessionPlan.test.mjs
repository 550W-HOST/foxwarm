import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }

const { parseSessionPlan, parsePlanNode, parsePlanTask, planSegments, planStripLayout, defaultPlanOpenGroup, planGroupOf, planStepClass, currentPlanNode, planProgress, planNodeAwaitsUser, PlanReadGate } = await loadTypeScriptModule('../src/sessionPlan.ts')

const plan = parseSessionPlan({
  schema: 'foxwarm.plan/1', rev: 3, title: 'Synthetic plan', status: 'waiting', extra: true,
  log: [{ at: '2026-01-01T00:00:00Z', text: 'Old log entry' }],
  groups: [{ id: 'g1', label: 'Design', nodes: ['draft', 'review'] }, { id: 'g2', label: 'Build', nodes: ['build'] }],
  nodes: [
    { id: 'draft', label: 'Draft', status: 'done', round: 2, taskCount: 3, activeTaskCount: 0, outputs: [{ key: 'doc', value: 'Old output' }], history: [{ event: 'done' }], approval: { status: 'approved' } },
    { id: 'review', label: 'Review', status: 'waiting', questionId: 'q-1', approval: { status: 'pending' }, sessionId: 'old-session', taskId: 'old-task', startedAt: '2026-01-01T00:00:00Z' },
    { id: 'build', label: 'Build', status: 'mystery' },
    { id: 'build~deploy', label: 'Deploy', status: 'running', parent: 'build', activeTaskCount: 1 },
    { id: 'orphan', label: 'Orphan', status: 'skipped', parent: 'missing' },
    { id: 'finish', label: 'Finish', status: 'pending' },
    { label: 'No id' },
  ],
})

test('a plan keeps its nodes in order, ignores old fields and shows an unknown or retired status as pending', () => {
  assert.equal(plan.title, 'Synthetic plan')
  assert.equal(plan.status, 'waiting')
  assert.deepEqual(plan.nodes.map(node => node.id), ['draft', 'review', 'build', 'build~deploy', 'orphan', 'finish'])
  assert.equal(plan.nodes[2].status, 'pending')
  assert.equal(parsePlanNode({ id: 'old', status: 'invalidated' }).status, 'pending')
  assert.equal(plan.nodes[0].taskCount, 3)
  assert.equal(plan.nodes[0].activeTaskCount, 0)
  assert.equal(plan.nodes[3].activeTaskCount, 1)
  assert.equal(parsePlanNode({ id: 'plain' }).taskCount, 0)
  assert.equal(parsePlanNode({ id: 'plain' }).activeTaskCount, 0)
  // Fields of the older, larger document are dropped.
  assert.equal('log' in plan, false)
  for (const field of ['outputs', 'history', 'approval', 'round', 'kind', 'sessionId', 'taskId', 'startedAt', 'finishedAt'])
    assert.equal(field in plan.nodes[0] || field in plan.nodes[1], false, field)
  assert.equal(parseSessionPlan({ schema: 'foxwarm.plan/1' }), null)
  assert.equal(parseSessionPlan({ nodes: [] }).status, 'running')
  assert.equal(parseSessionPlan({ nodes: [] }).title, undefined)
  assert.equal(parseSessionPlan({ nodes: [], title: '  ' }).title, undefined)
  assert.equal(parseSessionPlan({ nodes: [], status: 'mystery' }).status, 'running')
})

test('a step read carries its attached Tasks', () => {
  const task = parsePlanTask({
    id: 'task-1', title: 'Draft it', status: 'completed', ownerSessionId: 'builder', result: '## Done',
    createdAt: 1000, updatedAt: 2000, completedAt: 2000, cancelledAt: null, extra: true,
  })
  assert.equal(task.id, 'task-1')
  assert.equal(task.title, 'Draft it')
  assert.equal(task.status, 'completed')
  assert.equal(task.ownerSessionId, 'builder')
  assert.equal(task.result, '## Done')
  assert.equal(task.createdAt, 1000)
  assert.equal(task.updatedAt, 2000)
  assert.equal(task.completedAt, 2000)
  assert.equal(task.cancelledAt, undefined)
  assert.equal('extra' in task, false)
  assert.equal(parsePlanTask({ id: 'task-2', status: 'mystery' }).status, 'open')
  assert.equal(parsePlanTask({ id: 'task-3' }).title, 'task-3')
  assert.equal(parsePlanTask({ title: 'No id' }), null)
})

test('segments follow the groups, attach child steps and keep ungrouped runs together', () => {
  const segments = planSegments(plan)
  assert.deepEqual(segments.map(segment => segment.group?.id ?? null), ['g1', 'g2', null])
  assert.deepEqual(segments.map(segment => segment.steps.length), [2, 1, 2])
  assert.deepEqual(segments[1].steps[0].attached.map(node => node.id), ['build~deploy'])
  // A step whose host is missing stands on its own.
  assert.deepEqual(segments[2].steps.map(step => step.node.id), ['orphan', 'finish'])
})

test('a short plan expands the current step group and shows other groups as chips', () => {
  assert.equal(planGroupOf(plan, 'review').id, 'g1')
  assert.equal(planGroupOf(plan, 'finish'), null)
  assert.equal(defaultPlanOpenGroup(plan), 'g1')
  const layout = planStripLayout(plan, defaultPlanOpenGroup(plan))
  assert.deepEqual(layout.segments.map(segment => segment.group?.id ?? null), ['g1', 'g2', null])
  assert.deepEqual(layout.segments.map(segment => segment.chip !== null), [true, true, false])
  assert.equal(layout.segments[0].expanded, true)
  assert.equal(layout.segments[1].expanded, false)
  assert.equal(layout.segments[0].items.length, 0)
  assert.equal(layout.segments[1].items.length, 0)
  assert.equal(layout.segments[0].chip.status, 'waiting')
  assert.equal(layout.segments[0].chip.done, 1)
  assert.equal(layout.segments[0].chip.total, 2)
  assert.equal(layout.segments[0].chip.current, false)
  assert.equal(layout.segments[1].chip.status, 'pending')
  assert.equal(layout.segments[1].chip.done, 0)
  assert.equal(layout.segments[1].chip.total, 1)
  assert.deepEqual(layout.openGroup.items.map(item => item.key), ['draft', 'review'])
  assert.equal(layout.openGroup.items[1].current, true)
  assert.equal(layout.openGroup.items[0].current, false)
  assert.deepEqual(layout.segments[2].items.map(item => item.key), ['orphan', 'finish'])

  // Only one group is expanded: switching shows the other group's steps and marks the current
  // step's collapsed group chip; no group expanded keeps one row.
  const switched = planStripLayout(plan, 'g2')
  assert.equal(switched.segments[0].expanded, false)
  assert.equal(switched.segments[0].chip.current, true)
  assert.equal(switched.segments[1].expanded, true)
  assert.equal(switched.openGroup.group.id, 'g2')
  assert.deepEqual(switched.openGroup.items.map(item => item.key), ['build'])
  assert.deepEqual(switched.openGroup.items[0].attached.map(node => node.id), ['build~deploy'])
  const none = planStripLayout(plan, null)
  assert.equal(none.openGroup, null)
  assert.equal(none.segments[0].chip.current, true)
  assert.equal(none.segments[0].chip.expanded, false)
})

test('a long plan keeps one group expanded and folds ungrouped runs', () => {
  const long = parseSessionPlan({
    groups: [
      { id: 'finished', label: 'Finished', nodes: ['f1', 'f2', 'f3'] },
      { id: 'active', label: 'Active', nodes: ['a1', 'a2', 'a3'] },
      { id: 'mixed', label: 'Mixed', nodes: ['m1', 'm2'] },
      { id: 'later', label: 'Later', nodes: ['l1', 'l2'] },
    ],
    nodes: [
      { id: 'f1', label: 'F1', status: 'done' },
      { id: 'f2', label: 'F2', status: 'skipped' },
      { id: 'f3', label: 'F3', status: 'done' },
      { id: 'a1', label: 'A1', status: 'done' },
      { id: 'a2', label: 'A2', status: 'running' },
      { id: 'a3', label: 'A3', status: 'pending' },
      { id: 'm1', label: 'M1', status: 'done' },
      { id: 'm2', label: 'M2', status: 'pending' },
      { id: 'l1', label: 'L1', status: 'pending' },
      { id: 'l2', label: 'L2', status: 'pending' },
      { id: 'u1', label: 'U1', status: 'done' },
      { id: 'u2', label: 'U2', status: 'done' },
      { id: 'u3', label: 'U3', status: 'skipped' },
      { id: 'u4', label: 'U4', status: 'pending' },
      { id: 'u5', label: 'U5', status: 'pending' },
      { id: 'u6', label: 'U6', status: 'pending' },
      { id: 'u1~c', label: 'Child', status: 'pending', parent: 'u1' },
    ],
  })
  assert.equal(defaultPlanOpenGroup(long), 'active')
  const layout = planStripLayout(long, defaultPlanOpenGroup(long))
  const segments = layout.segments
  assert.deepEqual(segments.map(segment => segment.key), ['finished', 'active', 'mixed', 'later', 'ungrouped-4'])
  assert.equal(segments[0].chip.status, 'done')
  assert.equal(segments[0].chip.done, 3)
  assert.equal(segments[0].chip.total, 3)
  assert.equal(segments[0].chip.current, false)
  assert.equal(segments[0].expanded, false)
  assert.equal(segments[0].items.length, 0)
  assert.equal(segments[1].expanded, true)
  assert.equal(segments[1].chip.status, 'running')
  assert.equal(segments[1].chip.done, 1)
  assert.equal(segments[1].chip.total, 3)
  assert.equal(segments[1].chip.current, false)
  assert.deepEqual(layout.openGroup.items.map(item => item.key), ['a1', 'a2', 'a3'])
  assert.equal(layout.openGroup.items[1].current, true)
  assert.equal(segments[2].expanded, false)
  assert.equal(segments[2].chip.status, 'pending')
  assert.equal(segments[2].chip.done, 1)
  assert.equal(segments[2].chip.total, 2)
  assert.equal(segments[3].chip.done, 0)
  assert.equal(segments[3].chip.total, 2)
  assert.equal(segments[3].expanded, false)
  assert.equal(segments[4].chip, null)
  assert.deepEqual(segments[4].items.map(item => item.kind), ['run', 'run'])
  assert.equal(segments[4].items[0].key, 'run:done:u1')
  assert.equal(segments[4].items[0].state, 'done')
  assert.equal(segments[4].items[0].count, 3)
  assert.equal(segments[4].items[0].open, false)
  assert.equal(segments[4].items[1].key, 'run:pending:u4')
  assert.equal(segments[4].items[1].state, 'pending')
  assert.equal(segments[4].items[1].count, 3)
  assert.equal(segments[4].items[1].open, false)

  // Switching groups marks the previous current group chip; opening a run keeps its chip.
  const opened = planStripLayout(long, 'finished', new Set(['run:pending:u4']))
  assert.equal(opened.segments[0].expanded, true)
  assert.equal(opened.segments[0].chip.current, false)
  assert.deepEqual(opened.openGroup.items.map(item => item.key), ['f1', 'f2', 'f3'])
  assert.equal(opened.segments[1].expanded, false)
  assert.equal(opened.segments[1].chip.current, true)
  assert.deepEqual(opened.segments[4].items.map(item => item.kind), ['run', 'run'])
  assert.equal(opened.segments[4].items[0].open, false)
  assert.equal(opened.segments[4].items[1].key, 'run:pending:u4')
  assert.equal(opened.segments[4].items[1].open, true)
  assert.deepEqual(opened.segments[4].items[1].steps.map(step => step.node.id), ['u4', 'u5', 'u6'])
})

test('a pending current step in a group expands its group, and ungrouped steps stay one row', () => {
  const pending = parseSessionPlan({
    groups: [{ id: 'start', label: 'Start', nodes: ['p1', 'p2'] }],
    nodes: [
      { id: 'p1', label: 'P1', status: 'pending' },
      { id: 'p2', label: 'P2', status: 'pending' },
      { id: 'p3', label: 'P3', status: 'pending' },
      { id: 'p4', label: 'P4', status: 'pending' },
      { id: 'p5', label: 'P5', status: 'pending' },
      { id: 'p6', label: 'P6', status: 'pending' },
      { id: 'p7', label: 'P7', status: 'pending' },
    ],
  })
  assert.equal(defaultPlanOpenGroup(pending), 'start')
  const layout = planStripLayout(pending, defaultPlanOpenGroup(pending))
  assert.equal(layout.segments[0].expanded, true)
  assert.equal(layout.segments[0].chip.current, false)
  assert.equal(layout.segments[0].chip.done, 0)
  assert.equal(layout.segments[0].chip.total, 2)
  assert.deepEqual(layout.openGroup.items.map(item => item.key), ['p1', 'p2'])
  assert.equal(layout.openGroup.items[0].current, true)
  assert.deepEqual(layout.segments[1].items.map(item => item.kind), ['run'])
  assert.equal(layout.segments[1].items[0].count, 5)

  // Without a group, the current step stays a step and the later pending steps fold.
  const ungrouped = parseSessionPlan({
    nodes: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'].map(id => ({ id, label: id, status: 'pending' })),
  })
  assert.equal(defaultPlanOpenGroup(ungrouped), null)
  const plain = planStripLayout(ungrouped, null)
  assert.equal(plain.openGroup, null)
  assert.deepEqual(plain.segments[0].items.map(item => item.kind), ['step', 'run'])
  assert.equal(plain.segments[0].items[0].current, true)
  assert.equal(plain.segments[0].items[1].count, 6)
})

test('step classes treat done and skipped as finished and running, waiting or failed as active', () => {
  assert.equal(planStepClass(parsePlanNode({ id: 'a', status: 'done' })), 'finished')
  assert.equal(planStepClass(parsePlanNode({ id: 'a', status: 'skipped' })), 'finished')
  assert.equal(planStepClass(parsePlanNode({ id: 'a', status: 'pending' })), 'pending')
  assert.equal(planStepClass(parsePlanNode({ id: 'a', status: 'running' })), 'active')
  assert.equal(planStepClass(parsePlanNode({ id: 'a', status: 'waiting' })), 'active')
  assert.equal(planStepClass(parsePlanNode({ id: 'a', status: 'failed' })), 'active')
})

test('the current step is the one waiting on the user, then running, then the first pending', () => {
  assert.equal(currentPlanNode(plan).id, 'review')
  const running = parseSessionPlan({ nodes: [{ id: 'a', status: 'done' }, { id: 'b', status: 'running' }, { id: 'c', status: 'pending' }] })
  assert.equal(currentPlanNode(running).id, 'b')
  const finished = parseSessionPlan({ nodes: [{ id: 'a', status: 'done' }, { id: 'b', status: 'done' }] })
  assert.equal(currentPlanNode(finished).id, 'b')
  assert.deepEqual(planProgress(plan), { done: 2, total: 5 })
  assert.equal(planNodeAwaitsUser(plan.nodes[1]), true)
  assert.equal(planNodeAwaitsUser(plan.nodes[0]), false)
})

// Drives a gate the way useSessionPlan does: a read is due after the returned delay, and one
// pending read takes any later request. Counts the reads.
function reader(found) {
  let now = 0, due = null, reads = 0
  const gate = new PlanReadGate(() => now)
  const read = () => { gate.started(); reads++; gate.settled(found()) }
  const request = delay => { if (delay !== null && (due === null || now + delay < due)) due = now + delay }
  const advance = ms => { const end = now + ms; while (due !== null && due <= end) { now = due; due = null; read() } now = end }
  read()
  return { gate, request, advance, get reads() { return reads } }
}

test('the first read and the stream opening are one read', () => {
  const r = reader(() => false)
  r.request(r.gate.opened()); r.advance(1000)
  assert.equal(r.reads, 1)
  r.advance(60_000); r.request(r.gate.opened()); r.advance(1000)
  assert.equal(r.reads, 2, 'a later reconnect reads again')
})

test('a Session without a plan reads at most every 30 seconds while it runs, and when its turn ends', () => {
  let written = false
  const r = reader(() => written)
  // A busy turn sends a notice every second for two minutes.
  for (let second = 0; second < 120; second++) { r.request(r.gate.changed(true)); r.advance(1000) }
  assert.equal(r.reads, 5)
  // The turn writes the plan and ends: the idle notice reads at once.
  written = true
  r.request(r.gate.changed(false)); r.advance(500)
  assert.equal(r.reads, 6)
  // With a plan, every notice reads.
  for (let index = 0; index < 3; index++) { r.request(r.gate.changed(false)); r.advance(1000) }
  assert.equal(r.reads, 9)
})

test('an idle Session without a plan does not read on repeated idle notices', () => {
  const r = reader(() => false)
  for (let index = 0; index < 10; index++) { r.request(r.gate.changed(false)); r.advance(100) }
  assert.equal(r.reads, 1, 'within the window nothing more is read')
  r.advance(30_000)
  assert.equal(r.reads, 2, 'one trailing read after the window')
})
