import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const {
  parseSearchReference, formatReference, markTerms,
  readRecentSessions, recordRecentSession, forgetRecentSessions, readRecentSearches, recordRecentSearch,
} = await loadTypeScriptModule('../src/globalSearch.ts')

const message = (sessionId, start, end = null) => ({ kind: 'message', sessionId, start, end })

test('a bare message or block reference names the current Session', () => {
  assert.deepEqual(parseSearchReference('msg#14'), message(null, 14))
  assert.deepEqual(parseSearchReference('  MSG#14-18 '), message(null, 14, 18))
  assert.deepEqual(parseSearchReference('B#3'), { kind: 'block', sessionId: null, block: 3 })
  assert.deepEqual(parseSearchReference('b#12'), { kind: 'block', sessionId: null, block: 12 })
})

test('a reference after a Session ID, or copied from a message, names that Session', () => {
  assert.deepEqual(parseSearchReference('tidepool/fix-ci msg#14-18'), message('tidepool/fix-ci', 14, 18))
  assert.deepEqual(parseSearchReference('sessionId=tidepool/fix-ci msg#9'), message('tidepool/fix-ci', 9))
  assert.deepEqual(parseSearchReference('sessionid=main/a\tmsg#3-3'), message('main/a', 3))
  assert.deepEqual(parseSearchReference('sessionId=tidepool/fix-ci B#7'), { kind: 'block', sessionId: 'tidepool/fix-ci', block: 7 })
})

test('a Task ID alone is a Task reference', () => {
  assert.deepEqual(parseSearchReference('task_0a1b2c3d4e5f'), { kind: 'task', taskId: 'task_0a1b2c3d4e5f' })
  assert.deepEqual(parseSearchReference(' TASK_0A1B2C3D4E5F '), { kind: 'task', taskId: 'task_0a1b2c3d4e5f' })
})

test('anything else is not a reference', () => {
  for (const value of ['', 'msg#', 'msg#0', 'msg#014', 'msg#5-3', 'msg#1-', 'B#0', 'B#1-3', 'fix invoice', 'a b msg#1', 'sessionId= msg#1', 'sessionId=a=b msg#1', 'msg#1 tidepool/fix-ci', 'msg#99999999999999999',
    'task_0a1b2c3d4e5', 'task_0a1b2c3d4e5fa', 'task_0a1b2c3d4e5g', 'main/a task_0a1b2c3d4e5f']) {
    assert.equal(parseSearchReference(value), null, value)
  }
})

test('references format as written, without their Session', () => {
  assert.equal(formatReference(message('a', 14)), 'msg#14')
  assert.equal(formatReference(message(null, 14, 18)), 'msg#14-18')
  assert.equal(formatReference({ kind: 'block', sessionId: 'a', block: 3 }), 'B#3')
  assert.equal(formatReference({ kind: 'task', taskId: 'task_0a1b2c3d4e5f' }), 'task_0a1b2c3d4e5f')
})

test('query terms are marked case-insensitively, overlapping runs merged', () => {
  assert.deepEqual(markTerms('Fix failing invoice tests', 'INVOICE fix'), [
    { text: 'Fix', mark: true }, { text: ' failing ', mark: false }, { text: 'invoice', mark: true }, { text: ' tests', mark: false },
  ])
  assert.deepEqual(markTerms('aaa', 'aa'), [{ text: 'aaa', mark: true }])
  assert.deepEqual(markTerms('name', ''), [{ text: 'name', mark: false }])
})

function memoryStorage() {
  const values = new Map()
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), values }
}

test('recent Sessions keep the latest first, without duplicates, and drop deleted ones', () => {
  const storage = memoryStorage()
  assert.deepEqual(readRecentSessions(storage), [])
  for (const id of ['a', 'b', 'c', 'b']) recordRecentSession(id, storage)
  assert.deepEqual(readRecentSessions(storage), ['b', 'c', 'a'])
  for (let index = 0; index < 20; index++) recordRecentSession(`s${index}`, storage)
  assert.equal(readRecentSessions(storage).length, 12)
  assert.equal(readRecentSessions(storage)[0], 's19')
  forgetRecentSessions(['s19', 's18'], storage)
  assert.equal(readRecentSessions(storage)[0], 's17')
})

test('recent searches keep the last three trimmed queries', () => {
  const storage = memoryStorage()
  for (const query of ['one', ' two ', '', 'three', 'one', 'four']) recordRecentSearch(query, storage)
  assert.deepEqual(readRecentSearches(storage), ['four', 'one', 'three'])
})

test('unreadable storage reads as empty', () => {
  const broken = { getItem: () => '{not json', setItem: () => { throw new Error('full') } }
  assert.deepEqual(readRecentSessions(broken), [])
  recordRecentSession('a', broken)
  assert.deepEqual(readRecentSearches({ getItem: () => JSON.stringify([1, 'x', null]), setItem() {} }), ['x'])
})
