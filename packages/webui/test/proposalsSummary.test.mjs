import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout,
  clearTimeout,
  addEventListener() {},
  removeEventListener() {},
}

async function loadProposals() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/proposals.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { normalizeProposalSummary, latestReviewRuns } = await loadProposals()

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
