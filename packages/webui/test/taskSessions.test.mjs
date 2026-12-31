import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const result = await build({
  stdin: { contents: "export { mergeWaitingTasks, mergeTaskSessions, taskNeedsAnswer } from './taskSessions.ts'", resolveDir: fileURLToPath(new URL('../src', import.meta.url)) },
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent', define: { 'import.meta.env': '{}' },
  banner: { js: 'globalThis.window ??= { location: { origin: "http://x", pathname: "/", search: "", hash: "" }, addEventListener() {} }; globalThis.document ??= { addEventListener() {}, baseURI: "http://x/" }; globalThis.localStorage ??= { getItem: () => null };' },
})
const { mergeWaitingTasks, mergeTaskSessions, taskNeedsAnswer } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

test('an unfinished Task needs an answer while its owner has an open request', () => {
  const sessions = { a: { questions: { open: 1 } }, b: { questions: { open: 0 } }, c: { questions: null } }
  const needs = (status, ownerSessionId) => taskNeedsAnswer({ status, ownerSessionId }, sessions)
  assert.deepEqual([needs('active', 'a'), needs('open', 'a'), needs('completed', 'a'), needs('cancelled', 'a'), needs('active', 'b'), needs('active', 'c'), needs('active', 'gone'), needs('open', null)],
    [true, true, false, false, false, false, false, false])
})

test('Tasks that wait join the newest ones once and leave the count of those not loaded', () => {
  const row = (id, status, updatedAt, ownerSessionId) => ({ id, status, updatedAt, ownerSessionId })
  const loaded = { tasks: [row('a', 'open', 9, 'x'), row('b', 'active', 8, 'x'), row('c', 'active', 7, 'new')], omitted: { open: 0, active: 2 } }
  // A row read later than the waiting list stays.
  assert.deepEqual(mergeWaitingTasks(loaded, [row('old', 'active', 1, 'y'), row('b', 'active', 10, 'y'), row('c', 'active', 6, 'old')]),
    { tasks: [row('b', 'active', 10, 'y'), row('a', 'open', 9, 'x'), row('c', 'active', 7, 'new'), row('old', 'active', 1, 'y')], omitted: { open: 0, active: 1 } })
})

test('a pushed row reaches the Session under the alias its Task names, and others are kept', () => {
  const current = { old: { id: 'team/new', name: 'Old', questions: null }, b: { id: 'b', name: 'B', questions: null } }
  const next = mergeTaskSessions(current, [{ id: 'team/new', displayName: 'New', questions: { open: 2 } }, { id: 'z' }])
  assert.deepEqual(next, { old: { id: 'team/new', name: 'New', questions: { open: 2 } }, b: current.b })
  assert.equal(mergeTaskSessions(current, [{ id: 'z' }]), current)
})
