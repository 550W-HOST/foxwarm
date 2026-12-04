import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }

const result = await build({
  entryPoints: [new URL('../src/sessionListFields.ts', import.meta.url).pathname],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
})
const {
  SESSION_LIST_DETAILED_FIELDS,
  SESSION_LIST_DETAILED_OPTIONS,
  DEFAULT_SESSION_LIST_DETAILED_FIELDS,
  SESSION_LIST_DETAILED_FIELDS_KEY,
  loadSessionListDetailedFields,
  saveSessionListDetailedFields,
  resolveDetailedRowStatus,
  getDetailedRowModelKey,
  formatRunningCommandsLabel,
  formatElapsedDuration,
} = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

test('detailed field defaults, order, and browser-local storage parsing', () => {
  assert.equal(SESSION_LIST_DETAILED_FIELDS_KEY, 'foxwarm_session_list_detailed_fields_v1')
  assert.deepEqual([...SESSION_LIST_DETAILED_FIELDS], [
    'model',
    'node',
    'cwd',
    'cost',
    'runningExecs',
    'children',
    'sessionId',
  ])
  // The Status line toggle comes first and is stored with the fields.
  assert.deepEqual([...SESSION_LIST_DETAILED_OPTIONS], ['status', ...SESSION_LIST_DETAILED_FIELDS])
  assert.deepEqual(DEFAULT_SESSION_LIST_DETAILED_FIELDS, {
    status: true,
    model: true,
    node: true,
    cwd: false,
    cost: true,
    runningExecs: false,
    children: true,
    sessionId: false,
  })
  assert.deepEqual(loadSessionListDetailedFields({ getItem: () => null }), DEFAULT_SESSION_LIST_DETAILED_FIELDS)
  for (const bad of ['', '{broken', '[]', '"text"', '42']) {
    assert.deepEqual(loadSessionListDetailedFields({ getItem: () => bad }), DEFAULT_SESSION_LIST_DETAILED_FIELDS)
  }
  assert.deepEqual(
    loadSessionListDetailedFields({ getItem() { throw new Error('blocked') } }),
    DEFAULT_SESSION_LIST_DETAILED_FIELDS,
  )
  // Partial valid objects merge with defaults and ignore invalid types or unknown keys.
  assert.deepEqual(
    loadSessionListDetailedFields({
      getItem: () => JSON.stringify({ model: false, cwd: true, cost: 'yes', extra: true }),
    }),
    {
      ...DEFAULT_SESSION_LIST_DETAILED_FIELDS,
      model: false,
      cwd: true,
    },
  )

  // A selection saved before the Status toggle existed keeps the Status line on.
  const legacy = { model: false, node: true, cwd: false, cost: false, runningExecs: false, children: false, sessionId: false }
  assert.deepEqual(loadSessionListDetailedFields({ getItem: () => JSON.stringify(legacy) }), { ...legacy, status: true })
  assert.equal(loadSessionListDetailedFields({ getItem: () => JSON.stringify({ ...legacy, status: false }) }).status, false)

  const saved = new Map()
  const custom = { ...DEFAULT_SESSION_LIST_DETAILED_FIELDS, status: false, cwd: true, sessionId: true, cost: false }
  saveSessionListDetailedFields(custom, { setItem: (k, v) => saved.set(k, v) })
  assert.deepEqual(loadSessionListDetailedFields({ getItem: k => saved.get(k) ?? null }), custom)
})

test('status line obeys strict priority: question/approval > llm-failed > running/compacting > queued > idle excerpt', () => {
  const now = 1_700_000_125_000
  const busyStartedAt = now - 65_000 // 1m 5s

  // 1. Waiting question overrides llm-failed, running, queued, and excerpt.
  assert.deepEqual(
    resolveDetailedRowStatus(
      {
        busy: true,
        busyStartedAt,
        queueLength: 2,
        runtimeState: { state: 'llm-failed', busy: false, queueLength: 2 },
        questions: { open: 1, waiting: true },
        lastReplyExcerpt: 'Should not show',
      },
      now,
    ),
    { kind: 'question-waiting', label: 'Waiting for your answer', title: undefined, tone: 'warning' },
  )

  // Waiting approval uses the existing approval attention label.
  assert.deepEqual(
    resolveDetailedRowStatus(
      {
        questions: { open: 2, approvals: 2, waiting: true },
        lastReplyExcerpt: 'Hidden',
      },
      now,
    ),
    { kind: 'question-waiting', label: '2 tool calls waiting for approval', title: undefined, tone: 'warning' },
  )

  // If questions already carries question text, prefer it without backend changes.
  assert.deepEqual(
    resolveDetailedRowStatus(
      {
        questions: { open: 1, waiting: true, text: 'Which target branch?' },
      },
      now,
    ),
    { kind: 'question-waiting', label: 'Which target branch?', title: undefined, tone: 'warning' },
  )

  // Pending tool approval in runtimeState also hits priority 1.
  assert.deepEqual(
    resolveDetailedRowStatus(
      {
        busy: true,
        runtimeState: {
          state: 'running-tool',
          busy: true,
          queueLength: 0,
          tool: { name: 'exec', approval: { id: 'a1', status: 'pending' }, startedAt: 1 },
        },
      },
      now,
    ),
    { kind: 'question-waiting', label: 'Waiting for approval · exec', title: undefined, tone: 'warning' },
  )

  // Async non-waiting open question does not override running or idle excerpt.
  assert.equal(
    resolveDetailedRowStatus(
      {
        questions: { open: 1 },
        lastReplyExcerpt: 'Still visible while question is async',
      },
      now,
    )?.kind,
    'excerpt',
  )

  // 2. llm-failed overrides queued and excerpt.
  assert.deepEqual(
    resolveDetailedRowStatus(
      {
        queueLength: 3,
        runtimeState: { state: 'llm-failed', busy: false, queueLength: 3, note: 'Upstream 502' },
        lastReplyExcerpt: 'Old reply',
      },
      now,
    ),
    { kind: 'llm-failed', label: 'Request failed', title: 'Upstream 502', tone: 'danger' },
  )

  // 3. Running with live activity, elapsed time from busyStartedAt, and queued count.
  assert.deepEqual(
    resolveDetailedRowStatus(
      {
        busy: true,
        busyStartedAt,
        queueLength: 2,
        runtimeState: {
          state: 'running-tool',
          busy: true,
          queueLength: 2,
          tool: { name: 'exec', executionNode: 'dev-box', startedAt: busyStartedAt },
          activity: { tool: 'Running unit tests', latest: 'tool' },
        },
        lastReplyExcerpt: 'Old reply',
      },
      now,
    ),
    {
      kind: 'runtime',
      state: 'running-tool',
      label: 'Running unit tests',
      isActivity: true,
      title: 'Executing exec · dev-box · Running unit tests',
      tone: 'special',
      elapsed: '1m 5s',
      queued: 2,
    },
  )

  // Compacting in foreground or background shows compaction summary.
  const compacting = resolveDetailedRowStatus(
    {
      busy: true,
      busyStartedAt: now - 14_000,
      runtimeState: {
        state: 'requesting-model',
        busy: true,
        queueLength: 0,
        active: { phase: 'compaction' },
      },
    },
    now,
  )
  assert.equal(compacting?.kind, 'runtime')
  assert.equal(compacting.label, 'Compacting context…')
  assert.equal(compacting.elapsed, '14s')
  assert.equal(compacting.queued, 0)

  // Non-question waiting keeps its runtime label without elapsed time.
  const waiting = resolveDetailedRowStatus(
    {
      busy: false,
      busyStartedAt,
      runtimeState: { state: 'waiting', busy: false, queueLength: 1, waiting: { waitId: 'w1', waitingFor: 'input' } },
    },
    now,
  )
  assert.equal(waiting?.kind, 'runtime')
  assert.equal(waiting.label, 'Waiting for input')
  assert.equal(waiting.elapsed, null)
  assert.equal(waiting.queued, 1)

  // 4. Queued while idle beats excerpt.
  assert.deepEqual(
    resolveDetailedRowStatus(
      {
        busy: false,
        queueLength: 3,
        runtimeState: { state: 'idle', busy: false, queueLength: 3 },
        lastReplyExcerpt: 'Old reply',
      },
      now,
    ),
    { kind: 'queued', label: '3 queued', queued: 3, tone: 'warning' },
  )

  // 5. Idle shows trimmed lastReplyExcerpt, or null when empty/absent.
  assert.deepEqual(
    resolveDetailedRowStatus({ lastReplyExcerpt: '  Done refactoring the sidebar.  ' }, now),
    { kind: 'excerpt', text: 'Done refactoring the sidebar.', tone: 'muted' },
  )
  assert.equal(resolveDetailedRowStatus({ lastReplyExcerpt: '   ' }, now), null)
  assert.equal(resolveDetailedRowStatus({}, now), null)
})

test('field helpers format model key, running commands, and elapsed durations', () => {
  assert.equal(
    getDetailedRowModelKey({ runtimeState: { state: 'requesting-model', busy: true, queueLength: 0, active: { modelKey: 'opus' } }, modelKey: 'sol' }),
    'opus',
  )
  assert.equal(getDetailedRowModelKey({ modelKey: 'neon', model: 'sol' }), 'neon')
  assert.equal(getDetailedRowModelKey({ model: 'sol' }), 'sol')
  assert.equal(getDetailedRowModelKey({ defaultModelKey: 'worker' }), 'worker')
  assert.equal(getDetailedRowModelKey({}), null)

  assert.equal(formatRunningCommandsLabel(0), null)
  assert.equal(formatRunningCommandsLabel(undefined), null)
  assert.equal(formatRunningCommandsLabel(1), '1 running command')
  assert.equal(formatRunningCommandsLabel(3), '3 running commands')

  const base = 1_700_000_000_000
  assert.equal(formatElapsedDuration(base, base + 9_000), '9s')
  assert.equal(formatElapsedDuration(base, base + 125_000), '2m 5s')
  assert.equal(formatElapsedDuration(base, base + 3_725_000), '1h 2m')
})
