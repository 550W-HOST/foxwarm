// What Conversation says about queued input that has no bubble of its own.
import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {},
}
const source = "export * from './src/components/queuedEventModel.ts'; export { buildTimelineRows } from './src/components/timelineRows.ts'; export { setLocale } from './src/i18n/core.ts'"
const bundle = await build({ stdin: { contents: source, resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts' }, bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent' })
const { buildTimelineRows, describeQueuedEvents, isQueuedEvent, queuedCardView, summarizeQueuedEvents } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const queued = (queueType, parts, meta = {}) => ({ role: 'user', parts, __meta: { queuedPreview: true, queueType, ...meta } })
const system = (queueType, text, meta) => queued(queueType, [{ system: text }], meta)
const session = (id, body, meta) => system('intersession', `<foxwarm-message type="inter-agent" sourceSessionId="${id}" time="2026-12-25 15:30:32 +0800">\n${body}\n</foxwarm-message>`, meta)
const task = (event, body, recipient = 'creator') => system('intersession', `<foxwarm-message type="task" taskId="task_1" event="${event}" recipient="${recipient}" sourceSessionId="main/worker">\n${body}\n</foxwarm-message>`)
const command = (code, text) => system('background', `<foxwarm-system kind="event" type="background-process-finished">\n[calm-fox] Finished: exit code ${code}, 3s\ncommand: \`${text}\`\nNode: \`master\`\nout\n</foxwarm-system>`)
const names = { 'main/worker': 'Lock cleanup' }
const describe = messages => describeQueuedEvents(messages, names)

test('only input without a bubble counts as an event', () => {
  assert.equal(isQueuedEvent(queued('user', [{ text: 'hello' }], { clientMessageId: 'c1' })), false)
  assert.equal(isQueuedEvent(system('user', '<foxwarm-message type="channel" channel="telegram">\nhi\n</foxwarm-message>')), false)
  for (const message of [session('main/worker', 'hi'), task('completed', 'x'), command(0, 'ls')]) assert.equal(isQueuedEvent(message), true)
})

test('a script reservation stays on its own event in a mixed queue', () => {
  const row = task('completed', 'Check complete')
  row.__meta.scriptRunId = 'tsr_collect'
  const events = describe([row, task('assigned', 'New check')])
  assert.deepEqual(events.map(event => event.waitingForScript), [true, false])
})

test('each event names its source and the first line of its content', () => {
  const rows = describe([
    session('main/worker', '\n## Ready for review\nmore'),
    session('main/unnamed', 'hi'),
    task('completed', 'Task completed: task_1 — Fix the lock\nStatus: completed\n\nDone.'),
    task('released', 'Task released', 'previous-owner'),
    command(0, 'npm test'),
    command(2, 'npm run lint'),
    system('background', '<foxwarm-system kind="event" type="background-script-finished">\nrunId: tsr_1\nstatus: completed\nresult: 12 files\n</foxwarm-system>'),
    system('background', '<foxwarm-system kind="event" type="background-transfer-finished">\n{"sourcePath":"/a","targetPath":"/b","error":null}\n</foxwarm-system>'),
    system('background', '<foxwarm-message type="timer" timerId="t">\nCheck the build\n</foxwarm-message>'),
    queued('trigger', [{ system: '<foxwarm-system kind="external-input" webhook="github" event="push">' }, { text: 'payload' }, { system: '</foxwarm-system>' }]),
    system('background', '<foxwarm-system kind="event" type="session-resumed" hint="…" />'),
  ])
  assert.deepEqual(rows.map(row => [row.kind, row.source, row.text]), [
    ['session', 'Lock cleanup', 'Ready for review'],
    ['session', 'main/unnamed', 'hi'],
    ['taskDone', 'Lock cleanup', 'Task completed · Fix the lock'],
    ['taskOther', 'Lock cleanup', 'Task · Task released'],
    ['command', 'Command finished', 'npm test'],
    ['command', 'Command finished', 'Exit code 2 · npm run lint'],
    ['script', 'Script finished', '12 files'],
    ['copy', 'Copy finished', '/a → /b'],
    ['timer', 'Timer', 'Check the build'],
    ['webhook', 'Webhook · github', 'push · payload'],
    ['notice', 'System notice', 'session-resumed'],
  ])
  assert.equal(rows[0].time, Date.UTC(2026, 11, 25, 7, 30, 32))
  assert.equal(rows[4].time, null)
  assert.equal(describe([session('main/worker', 'x', { queuedAt: 5 })])[0].time, 5)
})

test('every queued event opens to a card, with the messages a background run sent', () => {
  const card = message => buildTimelineRows({ messages: [message], showUsageBadge: false, showTimeDividers: false, nestedDepth: 0, expandedGroupKeys: new Set(), ...queuedCardView(message) }).rows
  const script = system('background', '<foxwarm-system kind="event" type="background-script-finished">\nrunId: tsr_1\nstatus: completed\n</foxwarm-system>',
    { sessionMessages: [{ id: 'd1', targetSessionId: 'main/worker', message: 'Please check the lock' }] })
  const events = [
    session('main/worker', 'hi'), task('completed', 'Task completed: task_1 — Fix'), task('note', 'x', 'owner'),
    task('released', 'Task ownership released: task_1', 'previous-owner'), task('transferred', 'Task ownership transferred to main/other: task_1', 'previous-owner'),
    command(0, 'ls'), script, queued('trigger', [{ text: 'bare event text' }]), system('background', '<foxwarm-system kind="event" type="session-resumed" hint="…" />'),
  ]
  for (const event of events) {
    assert.equal(isQueuedEvent(event), true)
    assert.ok(card(event).length > 0, JSON.stringify(event.parts))
  }
  assert.deepEqual(card(script).map(row => row.communication?.message ?? 'event'), ['event', 'Please check the lock'])
})

test('a stated purpose names a command or script, with what still needs attention', () => {
  const withPurpose = (message, queuedPurpose) => ({ ...message, __meta: { ...message.__meta, queuedPurpose } })
  const script = (type, body) => system('background', `<foxwarm-system kind="event" type="${type}">\nrunId: tsr_1\n${body}\n</foxwarm-system>`)
  const rows = describe([
    withPurpose(command(0, 'npm test'), 'Wait for CI'),
    withPurpose(command(2, 'npm test'), 'Wait for CI'),
    withPurpose(script('background-script-finished', 'status: completed\nresult: 12 files'), 'Count files'),
    withPurpose(script('background-script-finished', 'status: failed\nerror: no such file'), 'Count files'),
    withPurpose(script('background-script-waiting', 'status: waiting\nquestion: Which folder?'), 'Count files'),
  ])
  assert.deepEqual(rows.map(row => row.text), ['Wait for CI', 'Exit code 2 · Wait for CI', 'Count files', 'Count files · no such file', 'Count files · Which folder?'])
})

test('input held for the end of the turn comes last, and keys survive the queue moving on', () => {
  const held = session('main/worker', 'later', { delivery: 'when-idle', synthetic: 'queued-0-intersession' })
  const passive = session('main/worker', 'fyi', { delivery: 'no-wake', synthetic: 'queued-1-intersession' })
  const last = session('main/worker', 'now', { synthetic: 'queued-2-intersession' })
  const rows = describe([held, passive, last])
  assert.deepEqual(rows.map(row => [row.text, row.delivery]), [['fyi', 'no-wake'], ['now', null], ['later', 'when-idle']])
  const after = describe([held, { ...last, __meta: { ...last.__meta, synthetic: 'queued-1-intersession' } }])
  assert.deepEqual(after.map(row => row.key), [rows[1].key, rows[2].key])
  const twins = describe([last, last])
  assert.notEqual(twins[0].key, twins[1].key)
})

test('the summary counts each kind and what the preview leaves out', () => {
  const rows = describe([command(0, 'a'), session('main/worker', 'a'), session('main/worker', 'b'), task('completed', 'x')])
  assert.equal(summarizeQueuedEvents(rows, 0), '2 session messages, 1 completed task, 1 finished command')
  assert.equal(summarizeQueuedEvents(rows, 5), '2 session messages, 1 completed task, 1 finished command, 5 more')
})
