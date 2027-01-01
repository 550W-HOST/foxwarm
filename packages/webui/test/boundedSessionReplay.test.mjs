import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'

const source = await readFile(new URL('../src/boundedSessionReplay.ts', import.meta.url), 'utf8')
const javascript = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 } }).outputText
const replay = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`)

test('root and branch windows follow an advancing cursor across filtered pages', async () => {
  const page = cursor => cursor === 'end'
    ? { items: ['tail'], nextCursor: null }
    : cursor === 'first' ? { items: [], nextCursor: 'end' } : { items: ['first'], nextCursor: 'first' }
  const roots = await replay.replayCursorWindow({ targetCount: 2, pageCap: 1, fetchPage: page })
  const branches = await replay.replayCursorBranches({
    targets: new Map([['parent', 2]]), pageCap: 1, parentBatchCap: 1,
    fetchBatch: async ([{ parentSessionId, cursor }]) => ({ groups: [{ parentSessionId, total: 2, ...page(cursor) }] }),
  })
  assert.deepEqual(roots.items, ['first', 'tail'])
  assert.deepEqual(branches.get('parent').items, ['first', 'tail'])
})

test('newer SSE deltas and tombstones win over older HTTP rows', () => {
  const state = replay.createEpochRows()
  const start = state.epoch
  replay.mergeDeltaRows(state, [{ id: 'live', value: 'delta' }], ['deleted'])
  replay.mergeHttpRows(state, [{ id: 'live', value: 'old-http' }, { id: 'deleted', value: 'old-http' }, { id: 'untouched', value: 'http' }], start)
  assert.equal(state.rows.get('live').value, 'delta')
  assert.equal(state.rows.has('deleted'), false)
  assert.equal(state.rows.get('untouched').value, 'http')
})

test('root-to-branch mutation restarts the entire atomic operation before publish', async () => {
  let rootLoads = 0; let branchLoads = 0
  const result = await replay.replayAtomicWindows({
    loadRoots: async () => ({ revision: ++rootLoads === 1 ? 'r1' : 'r2', items: ['root'] }),
    loadBranches: async roots => { branchLoads += 1; if (roots.revision === 'r1') throw new replay.BoundedReplayRevisionMismatch(); return { revision: 'r2', items: ['child'] } },
  })
  assert.equal(rootLoads, 2); assert.equal(branchLoads, 2)
  assert.equal(result.roots.revision, 'r2'); assert.equal(result.branches.revision, 'r2')
})

test('a deep and a shallow Sidebar branch each get a complete window despite revision churn', async () => {
  const requests = []
  const pages = await replay.replayCursorBranches({
    targets: new Map([['lead', 23], ['triage', 3]]),
    pageCap: 20, parentBatchCap: 20, singleParentCap: 400, independentWindows: true,
    fetchBatch: async (parents, limit) => {
      requests.push([parents.map(parent => parent.parentSessionId), limit])
      return {
        revision: String(requests.length), reset: parents.some(parent => parent.cursor),
        groups: parents.map(({ parentSessionId }) => ({ parentSessionId,
          items: Array.from({ length: limit }, (_, i) => i), nextCursor: 'next', total: 50 })),
      }
    },
  })
  assert.equal(requests.length, 2)
  assert.equal(pages.get('lead').items.length, 23)
  assert.equal(pages.get('triage').items.length, 3)
})

test('uncached raw alias tombstone blocks older canonical root/search rows carrying that alias', () => {
  const state = replay.createEpochRows(); const rootStart = replay.beginHttpRowsRequest(state); const searchStart = replay.beginHttpRowsRequest(state); const exactStart = replay.beginHttpRowsRequest(state)
  const known = replay.captureExactAliasKeys(state, ['uncached-alias']); replay.applyExactMissTombstone(state, 'uncached-alias', known.get('uncached-alias'), exactStart); replay.pruneEpochRows(state, new Set()); replay.endHttpRowsRequest(state, exactStart)
  replay.mergeHttpRows(state, [{ id: 'canonical', aliases: ['uncached-alias'] }], rootStart); replay.endHttpRowsRequest(state, rootStart)
  replay.mergeHttpRows(state, [{ id: 'canonical', aliases: ['uncached-alias'] }], searchStart); assert.equal(state.rows.has('canonical'), false)
  replay.endHttpRowsRequest(state, searchStart); assert.equal(state.tombstones.size, 0)
})

test('the known Sessions stay one array until the rows change', async () => {
  globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }
  const { outputFiles } = await build({
    stdin: {
      // A state change while rendering renders again with the same hooks, so no DOM is needed.
      contents: `import { createElement, useState } from 'react'
        import { renderToString } from 'react-dom/server.browser'
        import { useBoundedSessionList } from ${JSON.stringify(fileURLToPath(new URL('../src/boundedSessionList.ts', import.meta.url)))}
        export function renders() {
          const seen = []
          function Probe() {
            const [count, setCount] = useState(0)
            seen.push(useBoundedSessionList({ focusIds: [], connectStream: false }).knownSessions)
            if (count < 2) setCount(count + 1)
            return null
          }
          renderToString(createElement(Probe))
          return seen
        }`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, platform: 'browser', format: 'esm', write: false, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' },
  })
  const seen = (await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)).renders()
  assert.equal(seen.length, 3)
  assert.ok(seen.every(sessions => sessions === seen[0]))
})
