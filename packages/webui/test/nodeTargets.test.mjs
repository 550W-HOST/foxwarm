import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

async function load() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/nodeTargets.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { splitNodeRows } = await load()
const node = id => ({ id, type: 'cli-node', displayName: id, online: true, services: {} })
const nodes = [node('master'), node('gpu')]
const counts = new Map([['master', 4], ['gpu', 1], ['development/a', 1], ['development/b', 3], ['old-box', 3], ['start-gone', 2]])
const starts = new Map([['gpu', { installation: false, agents: ['ops'] }], ['start-gone', { installation: false, agents: ['builder'] }], ['default-gone', { installation: true, agents: [] }]])

test('IDs outside the directory fold, most Sessions first; missing start Nodes stay', () => {
  const split = splitNodeRows(nodes, counts, starts, { loaded: true, directoryLoaded: true })
  assert.deepEqual(split.rows.map(row => [row.id, !!row.unavailable]), [['master', false], ['gpu', false], ['default-gone', true], ['start-gone', true]])
  assert.deepEqual(split.folded.map(row => row.id), ['development/b', 'old-box', 'development/a'])
  assert.ok(split.folded.every(row => row.unavailable))
  assert.equal(split.foldedSessions, 7)
})

test('nothing folds before the directory has loaded once', () => {
  const pending = splitNodeRows(nodes, counts, starts, { loaded: false, directoryLoaded: false })
  assert.deepEqual(pending.rows.map(row => [row.id, !!row.pending]), [['master', false], ['gpu', false], ['default-gone', true], ['start-gone', true]])
  assert.deepEqual(pending.folded, [])
  // A failed first load settles the start Nodes as unavailable but still doesn't call anything gone.
  const failed = splitNodeRows(nodes, counts, starts, { loaded: true, directoryLoaded: false })
  assert.ok(failed.rows.slice(2).every(row => row.unavailable))
  assert.deepEqual(failed.folded, [])
})
