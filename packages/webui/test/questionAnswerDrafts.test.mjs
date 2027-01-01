import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }
const values = new Map()
globalThis.localStorage = {
  getItem: key => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, String(value)),
  removeItem: key => values.delete(key),
}

const drafts = await loadTypeScriptModule('../src/questionAnswerDrafts.ts')
const KEY = drafts.QUESTION_DRAFT_STORAGE_KEY
const record = {
  id: 'q-0123456789',
  questions: [
    { question: 'Database?', options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }] },
    { question: 'Regions?', multiSelect: true, options: [{ label: 'Europe' }, { label: 'Asia' }] },
    { question: 'Name?' },
  ],
}
const filled = { entries: [{ selected: ['SQLite'], text: '' }, { selected: ['Europe', 'Asia'], text: 'later more' }, { selected: [], text: 'svc-data' }], step: 2, note: 'backups nightly', noteOpen: true }
const stored = () => JSON.parse(values.get(KEY) ?? 'null')
const reload = () => drafts.resetQuestionAnswerDraftCache()

beforeEach(() => { values.clear(); reload() })

test('a draft is restored per Session and question after a reload', () => {
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-1', record), drafts.emptyQuestionAnswerDraft(record))
  drafts.saveQuestionAnswerDraft('s-1', record.id, filled)
  reload()
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-1', record), filled)
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-2', record), drafts.emptyQuestionAnswerDraft(record))
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-1', { ...record, id: 'q-other' }), drafts.emptyQuestionAnswerDraft(record))
})

test('an accepted answer removes one draft and pruning keeps only open questions of that Session', () => {
  for (const [session, id] of [['s-1', 'q-a'], ['s-1', 'q-b'], ['s-1', 'q-c'], ['s-2', 'q-a']]) drafts.saveQuestionAnswerDraft(session, id, { ...filled, entries: filled.entries })
  drafts.releaseQuestionAnswerDraft('s-1', 'q-a', true)
  drafts.pruneQuestionAnswerDrafts('s-1', ['q-b'])
  assert.deepEqual(stored().drafts.map(item => [item.sessionId, item.questionId]).sort(), [['s-1', 'q-b'], ['s-2', 'q-a']])
  drafts.pruneQuestionAnswerDrafts('s-1', [])
  drafts.pruneQuestionAnswerDrafts('s-2', [])
  assert.equal(values.has(KEY), false)
})

// What another browser tab does: it writes the stored list and this page may not have heard yet.
const elsewhere = change => values.set(KEY, JSON.stringify({ version: 1, drafts: change(stored()?.drafts ?? []) }))
const draftOf = (sessionId, questionId, note) => ({ sessionId, questionId, updatedAt: Date.now(), ...filled, note })
const notes = () => Object.fromEntries((stored()?.drafts ?? []).map(item => [`${item.sessionId} ${item.questionId}`, item.note]))

test('a draft stays while its answer is under way, also when the list drops the question, and goes once accepted', () => {
  drafts.saveQuestionAnswerDraft('s-1', record.id, filled)
  drafts.holdQuestionAnswerDraft('s-1', record.id)
  drafts.pruneQuestionAnswerDrafts('s-1', [])
  drafts.releaseQuestionAnswerDraft('s-1', record.id, false)
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-1', record), filled)
  drafts.holdQuestionAnswerDraft('s-1', record.id)
  drafts.releaseQuestionAnswerDraft('s-1', record.id, true)
  assert.equal(values.has(KEY), false)
})

test('a failed answer leaves the drafts other tabs have written meanwhile, for its own question too', () => {
  drafts.saveQuestionAnswerDraft('s-1', 'q-a', filled)
  drafts.holdQuestionAnswerDraft('s-1', 'q-a')
  elsewhere(() => [draftOf('s-1', 'q-a', 'newer'), draftOf('s-2', 'q-b', 'other')])
  drafts.releaseQuestionAnswerDraft('s-1', 'q-a', false)
  assert.deepEqual(notes(), { 's-1 q-a': 'newer', 's-2 q-b': 'other' })
})

test('every change touches its own draft only', () => {
  drafts.saveQuestionAnswerDraft('s-1', 'q-a', filled)
  elsewhere(list => [...list, draftOf('s-2', 'q-b', 'other')])
  drafts.saveQuestionAnswerDraft('s-1', 'q-c', filled)
  assert.deepEqual(Object.keys(notes()).sort(), ['s-1 q-a', 's-1 q-c', 's-2 q-b'])
  elsewhere(list => [...list, draftOf('s-2', 'q-d', 'other')])
  drafts.pruneQuestionAnswerDrafts('s-1', ['q-a'])
  assert.deepEqual(Object.keys(notes()).sort(), ['s-1 q-a', 's-2 q-b', 's-2 q-d'])
  elsewhere(list => [...list, draftOf('s-3', 'q-e', 'other')])
  drafts.holdQuestionAnswerDraft('s-1', 'q-a')
  drafts.releaseQuestionAnswerDraft('s-1', 'q-a', true)
  assert.deepEqual(Object.keys(notes()).sort(), ['s-2 q-b', 's-2 q-d', 's-3 q-e'])
})

test('drafts the browser could not store stay in the page', () => {
  const write = globalThis.localStorage.setItem
  globalThis.localStorage.setItem = () => { throw new Error('full') }
  try {
    drafts.saveQuestionAnswerDraft('s-1', record.id, filled)
    drafts.saveQuestionAnswerDraft('s-2', record.id, filled)
    assert.deepEqual(drafts.loadQuestionAnswerDraft('s-1', record), filled)
  } finally { globalThis.localStorage.setItem = write }
  drafts.saveQuestionAnswerDraft('s-3', record.id, filled)
  assert.equal(stored().drafts.length, 3)
})

test('malformed or mismatched stored drafts fall back to an empty draft', () => {
  values.set(KEY, '{not json')
  reload()
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-1', record), drafts.emptyQuestionAnswerDraft(record))
  values.set(KEY, JSON.stringify({ version: 1, drafts: [
    { sessionId: 's-1', questionId: record.id, updatedAt: Date.now(), entries: [{ selected: 'SQLite', text: '' }], step: 0, note: '', noteOpen: false },
    { sessionId: 's-2', questionId: record.id, updatedAt: Date.now(), ...filled, entries: filled.entries.slice(0, 2) },
    { sessionId: 's-3', questionId: record.id, updatedAt: Date.now(), ...filled,
      entries: [{ selected: ['SQLite', 'PostgreSQL', 'Gone'], text: '' }, { selected: ['Asia', 'Gone'], text: '' }, { selected: [], text: 'x' }], step: 9 },
  ] }))
  reload()
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-1', record), drafts.emptyQuestionAnswerDraft(record))
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-2', record), drafts.emptyQuestionAnswerDraft(record))
  // Unknown options are dropped, a single-choice question keeps one choice, and the step is clamped.
  assert.deepEqual(drafts.loadQuestionAnswerDraft('s-3', record), {
    entries: [{ selected: ['SQLite'], text: '' }, { selected: ['Asia'], text: '' }, { selected: [], text: 'x' }], step: 2, note: filled.note, noteOpen: true,
  })
})
