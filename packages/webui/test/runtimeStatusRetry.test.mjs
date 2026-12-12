import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { getRuntimeStatusView } = await loadTypeScriptModule('../src/runtimeStatus.ts')
const now = 1_000_000
const retry = (retryAt, extra = {}) => ({ attempt: 1, maxAttempts: 6, nextAttempt: 2, retryAt, ...extra })

test('Retry now is offered only while a retry wait with a future retryAt is shown', () => {
  const waiting = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' }, retry: retry(now + 30_000) }, true, now)
  assert.equal(waiting.label, 'Retrying in 30s · 2/6')
  assert.equal(waiting.retryPending, true)
  // The wait has ended (or Retry now ended it): the next attempt is starting.
  const due = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' }, retry: retry(now) }, true, now)
  assert.equal(due.label, 'Retrying · 2/6')
  assert.equal(due.retryPending, false)
  const final = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' }, retry: { attempt: 6, maxAttempts: 6, final: true } }, true, now)
  assert.ok(!final.retryPending)
  assert.ok(!getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' } }, true, now).retryPending)
})

test('a foreground compaction planner retry offers Retry now; a background one stays a detail', () => {
  const compaction = { operationId: 'c', phase: 'planning', background: false, retry: retry(now + 5_000) }
  const foreground = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'compaction' }, compaction }, true, now)
  assert.equal(foreground.retryPending, true)
  const background = getRuntimeStatusView({ state: 'idle', compaction: { ...compaction, background: true } }, false, now)
  assert.equal(background.secondary, true)
  assert.ok(!background.retryPending)
})
