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

test('a final request failure is explained in the interface language; the original stays in Details', async () => {
  const en = await catalog('timeline')
  const failure = (retry, text = 'LLM Error: provider text') => getSessionNotice({ role: 'model', modelVisible: false, parts: [{ text }],
    __meta: { seq: 7, noticeType: 'llm-retry', retry: { attempt: 1, maxRetries: 6, final: true, modelId: 'custom/gpt-x', ...retry } } })
  const denied = failure({ kind: 'http-error', status: '403', cause: 'permission', explanation: 'The custom provider denied access to the model gpt-x.' })
  assert.equal(denied.id, 'retry:7')
  assert.equal(denied.summary, en.text('timeline.notice.cause.permission', { model: 'custom/gpt-x' }))
  assert.equal(denied.details, 'LLM Error: provider text')
  assert.equal(denied.action, 'open-model-settings')
  assert.equal(failure({ cause: 'model-not-found' }).summary, en.text('timeline.notice.cause.modelNotFound', { model: 'custom/gpt-x' }))
  assert.equal(failure({ cause: 'authentication' }).summary, en.text('timeline.notice.cause.authentication'))
  // A refused key names its model, so Models can open that key; other causes don't.
  assert.equal(failure({ cause: 'authentication' }).modelKey, 'custom/gpt-x')
  assert.equal(denied.modelKey, undefined)
  assert.equal(failure({ cause: 'missing-api-key' }).summary, en.text('timeline.notice.cause.missingApiKey'))
  const connection = { cause: 'connection-failed', host: 'models.example:8443' }
  const warning = failure({ ...connection, final: false })
  assert.equal(warning.title, en.text('timeline.notice.retryTitle', { attempt: 1 }))
  assert.equal(warning.summary, en.text('timeline.notice.retryConnection', { host: connection.host }))
  assert.equal(warning.action, undefined)
  const live = getRuntimeStatusView({ state: 'requesting-model', retry: retry(now + 5000, connection) }, true, now)
  assert.ok(live.label.includes(connection.host))
  assert.equal(live.retryWaitId, 'w1')
  assert.equal(failure(connection).summary, en.text('timeline.notice.cause.connectionFailed', { host: connection.host }))
  assert.equal(failure(connection).action, 'open-model-settings')
  assert.equal(failure({ cause: 'connection-failed' }).summary, en.text('timeline.notice.cause.platformConnectionFailed'))
  const large = failure({ cause: 'context-length-exceeded', status: '400' })
  assert.equal(large.summary, en.text('timeline.notice.cause.contextLengthExceeded'))
  assert.equal(large.action, 'open-model-settings')
  assert.equal(failure({ cause: 'something-new' }).summary, en.text('timeline.notice.cause.rejected'))
  // Not a configuration problem: no settings action, and the next step is to try again.
  const busy = failure({ kind: 'http-error', status: '429' })
  assert.equal(busy.summary, en.text('timeline.notice.failure.busy'))
  assert.equal(busy.action, undefined)
  assert.equal(failure({ kind: 'http-error', status: '502' }).summary, en.text('timeline.notice.failure.serverError'))
  // A request error can be a timeout or an in-stream refusal too: no guess at the connection.
  assert.equal(failure({ kind: 'request-error' }).summary, en.text('timeline.notice.requestIncomplete'))
  assert.equal(failure({ kind: 'response-error' }).summary, en.text('timeline.notice.requestIncomplete'))
  // A retry that will be attempted again keeps the short warning.
  assert.equal(failure({ final: false, kind: 'http-error', status: '500' }).summary, en.text('timeline.notice.attemptFailed'))
})

test('an empty catalog is identified before the first attempt, never by matching error text', async () => {
  const en = await catalog('timeline')
  const notice = extra => getSessionNotice({ role: 'model', modelVisible: false, parts: [{ text: 'No model is configured.' }],
    __meta: { noticeType: 'system-event', ...extra, sessionNotice: { version: 1, id: 'error', source: 'session', severity: 'error', title: 'Run failed', summary: 'Run incomplete' } } })
  assert.equal(notice({}).action, undefined)
  const empty = notice({ modelFailureCause: 'no-model' })
  assert.equal(empty.summary, en.text('timeline.notice.cause.noModel'))
  assert.equal(empty.action, 'open-model-settings')
})
