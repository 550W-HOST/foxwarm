import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, loader: { '.css': 'empty' } })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }

const {
  parseMessageReference, formatReferenceRange, markTerms,
  readRecentSessions, recordRecentSession, forgetRecentSessions, readRecentSearches, recordRecentSearch,
} = await loadTypeScriptModule('../src/globalSearch.ts')

test('a bare message reference names the current Session', () => {
  assert.deepEqual(parseMessageReference('msg#14'), { sessionId: null, start: 14, end: null })
  assert.deepEqual(parseMessageReference('  MSG#14-18 '), { sessionId: null, start: 14, end: 18 })
})

test('a reference after a Session ID, or copied from a message, names that Session', () => {
  assert.deepEqual(parseMessageReference('tidepool/fix-ci msg#14-18'), { sessionId: 'tidepool/fix-ci', start: 14, end: 18 })
  assert.deepEqual(parseMessageReference('sessionId=tidepool/fix-ci msg#9'), { sessionId: 'tidepool/fix-ci', start: 9, end: null })
  assert.deepEqual(parseMessageReference('sessionid=main/a\tmsg#3-3'), { sessionId: 'main/a', start: 3, end: null })
})

test('anything else is not a reference', () => {
  for (const value of ['', 'msg#', 'msg#0', 'msg#014', 'msg#5-3', 'msg#1-', 'B#14', 'fix invoice', 'a b msg#1', 'sessionId= msg#1', 'sessionId=a=b msg#1', 'msg#1 tidepool/fix-ci', 'msg#99999999999999999']) {
    assert.equal(parseMessageReference(value), null, value)
  }
})

test('ranges format as the reference wrote them', () => {
  assert.equal(formatReferenceRange({ start: 14, end: null }), '14')
  assert.equal(formatReferenceRange({ start: 14, end: 18 }), '14-18')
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
