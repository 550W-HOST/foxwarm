// A wait's stated reason replaces the generic wait text in the status every surface shows; the
// generic text stays the label (accessible name, tooltip lead), and stays the visible text when
// the wait has no reason or waits on the user's answer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

// sessionListFields reads browser-local preferences at import.
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const { getRuntimeStatusView } = await loadTypeScriptModule('../src/runtimeStatus.ts')
const { resolveDetailedRowStatus } = await loadTypeScriptModule('../src/sessionListFields.ts')
const { OverviewStore, rowActivity } = await loadTypeScriptModule('../src/overview.ts')

const waiting = (wait) => ({ state: 'waiting', busy: false, queueLength: 0, since: 1_000, waiting: { waitId: 'w', ...wait } })
const reason = '等待索引重建和全局搜索设计'

test('the runtime view carries the reason beside the generic wait label', () => {
  const view = getRuntimeStatusView(waiting({ waitingFor: 'any-session', waitAnySessions: ['main/peer'], reason }))
  assert.equal(view.kind, 'waiting')
  assert.equal(view.label, 'Waiting for a session reply')
  assert.equal(view.reason, reason)
  const plain = getRuntimeStatusView(waiting({ waitingFor: 'exec', waitExecIds: ['e1'] }))
  assert.equal(plain.label, 'Waiting for command')
  assert.equal(plain.reason, undefined)
  // Waiting on the user's answer keeps its call to act.
  const question = getRuntimeStatusView(waiting({ waitingFor: 'question', waitQuestionIds: ['q-1'], reason }))
  assert.equal(question.reason, undefined)
  // Other states never carry it.
  assert.equal(getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' } }, true).reason, undefined)
})

test('a Detailed row shows the reason, with the generic text leading its title', () => {
  const status = resolveDetailedRowStatus({ id: 'main/a', runtimeState: waiting({ waitingFor: 'any-session', waitAnySessions: ['main/peer'], reason }) })
  assert.equal(status.kind, 'runtime')
  assert.equal(status.label, reason)
  assert.equal(status.isWaitReason, true)
  assert.equal(status.isActivity, false)
  assert.equal(status.title, `Waiting for a session reply · ${reason}`)
  const plain = resolveDetailedRowStatus({ id: 'main/b', runtimeState: waiting({ waitingFor: 'exec', waitExecIds: ['e1'] }) })
  assert.equal(plain.label, 'Waiting for command')
  assert.equal(plain.isWaitReason, false)
})

test('an Overview row reads the projected reason into its waiting activity', () => {
  const store = new OverviewStore()
  store.apply({
    type: 'overview-snapshot', overviewId: 'ov', at: 1_000, topology: { agents: [] },
    sessions: [
      { id: 'main/a', agent: 'main', active: true, state: 'waiting', since: 900, waitReason: reason },
      { id: 'main/b', agent: 'main', active: true, state: 'waiting', since: 900 },
    ],
    inFlight: { models: [], tools: [], asks: [] }, recent: [], cooldowns: [], counters: {},
  }, 1_000)
  assert.deepEqual(rowActivity(store, store.rows.get('main/a'), 1_000).activity, { kind: 'waiting', reason })
  assert.equal(rowActivity(store, store.rows.get('main/b'), 1_000).activity.reason, undefined)
})
