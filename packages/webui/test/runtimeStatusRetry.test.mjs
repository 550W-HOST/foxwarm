import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { catalog } from './i18nCatalog.mjs'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { getRuntimeStatusView } = await loadTypeScriptModule('../src/runtimeStatus.ts')
const { getSessionNotice } = await loadTypeScriptModule('../src/sessionNotices.ts')
const now = 1_000_000
const retry = (retryAt, extra = {}) => ({ attempt: 1, maxAttempts: 6, nextAttempt: 2, retryAt, waitId: 'w1', ...extra })

test('only a structured platform refusal replaces the generic retry summary', async () => {
  const en = await catalog('platformModels')
  const legacy = { kind: 'platform-budget', final: true, reason: 'This week’s platform model budget is used up.' }
  const notice = fields => getSessionNotice({ role: 'model', modelVisible: false, parts: [{ text: legacy.reason }],
    __meta: { seq: 1, noticeType: 'llm-retry', retry: { ...legacy, ...fields } } })
  const exhausted = { code: 'platform_budget_exhausted', resetAt: '2026-12-21T17:05:00Z' }
  assert.equal(notice({}).details, legacy.reason)
  assert.equal(notice({}).action, undefined)
  assert.deepEqual(notice({ ...exhausted, resetAt: 'bad date' }), notice({}))
  assert.equal(notice(exhausted).action, 'open-model-settings')
  assert.ok(!notice(exhausted).summary.includes(en.text('platformModels.ownUnaffected')))
  const failover = notice({ ...exhausted, final: false })
  assert.equal(failover.severity, 'warning')
  assert.equal(failover.action, undefined)
  const live = getRuntimeStatusView({ state: 'requesting-model', retry: { ...legacy, ...exhausted } })
  assert.equal(live.details[0][1], failover.summary)
  const temporary = getSessionNotice({ role: 'model', modelVisible: false, parts: [{ text: legacy.reason }],
    __meta: { noticeType: 'system-event', temporary: true, retry: { ...legacy, ...exhausted },
      sessionNotice: { version: 1, id: 'error', source: 'session', severity: 'error', title: 'Run failed', summary: 'Run incomplete' } } })
  assert.equal(temporary.title, 'Run failed')
  assert.equal(temporary.summary, notice(exhausted).summary)
  for (const hasOwnModels of [true, false]) {
    const disabled = notice({ code: 'platform_models_unavailable', hasOwnModels })
    assert.equal(disabled.summary, [en.text('platformModels.off'), en.text('platformModels.historyKept'),
      en.text(hasOwnModels ? 'platformModels.ownUnaffected' : 'platformModels.addOwn')].join('\n'))
    assert.equal(disabled.action, 'open-model-settings')
  }
  const unavailable = notice({ code: 'platform_spend_write_failed' })
  assert.equal(unavailable.summary, en.text('platformModels.spendWriteFailed'))
  assert.equal(unavailable.action, undefined)
})

test('Retry now is offered only while a retry wait with a future retryAt is shown', () => {
  const waiting = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' }, retry: retry(now + 30_000) }, true, now)
  assert.equal(waiting.label, 'Retrying in 30s · 2/6')
  assert.equal(waiting.retryWaitId, 'w1')
  // The wait has ended (or Retry now ended it): the next attempt is starting.
  const due = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' }, retry: retry(now) }, true, now)
  assert.equal(due.label, 'Retrying · 2/6')
  assert.equal(due.retryWaitId, undefined)
  const final = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' }, retry: { attempt: 6, maxAttempts: 6, final: true } }, true, now)
  assert.ok(!final.retryWaitId)
  assert.ok(!getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' } }, true, now).retryWaitId)
})

test('a foreground compaction planner retry offers Retry now; a background one stays a detail', () => {
  const compaction = { operationId: 'c', phase: 'planning', background: false, retry: retry(now + 5_000, { waitId: 'planner' }) }
  const foreground = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'compaction' }, compaction }, true, now)
  assert.equal(foreground.retryWaitId, 'planner')
  // The turn's own wait is the one shown and addressed, not a hidden background planner's.
  const turn = getRuntimeStatusView({ state: 'requesting-model', active: { phase: 'normal-turn' }, retry: retry(now + 5_000), compaction: { ...compaction, background: true } }, true, now)
  assert.equal(turn.retryWaitId, 'w1')
  const background = getRuntimeStatusView({ state: 'idle', compaction: { ...compaction, background: true } }, false, now)
  assert.equal(background.secondary, true)
  assert.ok(!background.retryWaitId)
})
