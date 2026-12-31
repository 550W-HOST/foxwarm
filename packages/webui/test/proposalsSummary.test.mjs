import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { catalog } from './i18nCatalog.mjs'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout,
  clearTimeout,
  addEventListener() {},
  removeEventListener() {},
}

async function loadProposals() {
  const result = await build({
    stdin: {
      contents: `export * from './proposals'
        export { reviewOutcomeDetail } from './components/proposalLabels'
        export { setLocalePreference } from './i18n'`,
      resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { normalizeProposalSummary, latestReviewRuns, reviewOutcomeDetail, setLocalePreference } = await loadProposals()

test('run progress follows the active language and keeps legacy details separate', async () => {
  assert.equal(reviewOutcomeDetail({ detail: 'Legacy outcome' }), null)
  const run = { proposals: 1, outcome: { reason: 'limit', matched: 4, reviewed: 1, pending: 1234 } }
  for (const locale of ['en', 'zh-CN']) {
    await setLocalePreference(locale)
    const { text } = await catalog('proposals', locale)
    const detail = reviewOutcomeDetail(run)
    assert(detail.includes(text('proposals.run.reason.limit')))
    assert(detail.includes(text('proposals.run.reviewed', { count: 1, value: '1' })))
    assert(detail.includes(text('proposals.run.pending', { count: 1234, value: '1,234' })))
    assert(detail.includes(text('proposals.run.new', { count: 1 })))
    assert(detail.includes(text('proposals.run.matched', { count: 4 })))
    const empty = { kind: 'review', status: 'done', proposals: 0, outcome: { reason: 'completed', matched: 0 } }
    assert.equal(reviewOutcomeDetail(empty, true), text('proposals.review.none'))
    assert.equal(reviewOutcomeDetail({ ...empty, status: 'cancelled', outcome: { reason: 'cancelled', matched: 0 } }, true), text('proposals.run.cancelled'))
    const failed = reviewOutcomeDetail({ kind: 'facts', status: 'failed', proposals: 0,
      outcome: { reason: 'failed', diagnostic: 'Payment required', reviewed: 0, pending: 1, matched: 0 } })
    assert(failed.includes(text('proposals.run.reason.failed')) && failed.includes('Payment required'))
    assert(failed.includes(text('proposals.run.reviewed', { count: 0, value: '0' })))
    assert(failed.includes(text('proposals.run.pending', { count: 1, value: '1' })))
    assert(!failed.includes(text('proposals.run.new', { count: 0 })))
    assert(!failed.includes(text('proposals.run.matched', { count: 0 })))
  }
})

test('a summary without fields reads as nothing open and nothing running', () => {
  for (const value of [{}, null, undefined, 'text', [], { openCount: 'x', reviewing: 'main/chat' }, { openCount: -2, reviewing: null }]) {
    assert.deepEqual(normalizeProposalSummary(value), { openCount: 0, reviewing: [] })
  }
  assert.deepEqual(normalizeProposalSummary({ openCount: 3, reviewing: ['main/chat', 7, null, 'docs/main'] }), { openCount: 3, reviewing: ['main/chat', 'docs/main'] })
})

test('review runs are read only when well formed', () => {
  assert.deepEqual(latestReviewRuns({}), [])
  assert.deepEqual(latestReviewRuns({ runs: 'x' }), [])
  assert.deepEqual(latestReviewRuns({ runs: [null, { id: 'r1' }] }), [])
  assert.deepEqual(latestReviewRuns({ runs: [{ id: 'r2', status: 'done', proposalIds: ['p1', 2] }, { id: 'r3', status: 'cancelled' }] }).map(run => [run.id, run.proposalIds]), [['r2', ['p1']], ['r3', []]])
})
