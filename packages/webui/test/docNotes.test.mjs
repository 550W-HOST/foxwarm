import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

const saved = new Map()
globalThis.localStorage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => { if (globalThis.full) throw new Error('quota'); saved.set(key, value) }, removeItem: key => saved.delete(key) }
globalThis.window = { location: { pathname: '/', origin: 'https://example.test' }, addEventListener() {} }
globalThis.location = globalThis.window.location
globalThis.document = { cookie: '', addEventListener() {} }
const result = await build({
  stdin: { contents: "export * from './src/docNotes.ts'; export * from './src/messageQuote.ts'; export { setPendingOwner } from './src/pendingStore.ts'", resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent', external: ['react'],
})
const module = { exports: {} }
const { createRequire } = await import('node:module')
new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url))
const { editNote, documentVersion, notesAvailable, notesUnchanged, setPendingOwner, moveNotes, readNotes, relocateNote, removeNotes, serializeNotes, parseUserTextSegments, serializeDocumentQuote, withoutQuotes, MAX_NOTES } = module.exports
assert.equal(notesAvailable(), false)
assert.equal(editNote({ id: 'early', file: '/a', quote: '', comment: 'x' }, true).put('', { id: 'early', file: '/a', quote: '', comment: 'x' }), 'failed')
setPendingOwner({})

/** Writes as a box just opened on the note would. */
const putNote = (session, next) => { const own = readNotes(session).find(item => item.id === next.id); return editNote(own ?? next, !own).put(session, next) === 'kept' }
const note = (over = {}) => ({ id: 'n', file: '/w/a.md', node: 'box', lines: '3', quote: 'stop the job', source: '2. stop the job, wait', comment: 'say how', ...over })

test('notes become quotes of a file, brief or image place, each followed by its comment', () => {
  const text = serializeNotes([note(), note({ file: undefined, node: undefined, brief: 'main/release', lines: '9', quote: 'missing' }), note({ file: '/w/a "b" <c>&.png', lines: undefined, region: '6,4,20,10', quote: '', comment: 'hides October' }), note({ changed: true })])
  assert.equal(text, `<quote file="/w/a.md" node="box" lines="3">stop the job</quote>
say how

<quote brief="main/release" lines="9">missing</quote>
say how

<quote file="/w/a &quot;b&quot; &lt;c&gt;&amp;.png" node="box" region="6,4,20,10"></quote>
hides October

<quote file="/w/a.md" node="box" state="changed">stop the job</quote>
say how`)
  const quotes = parseUserTextSegments(text).filter(segment => segment.kind === 'quote')
  assert.deepEqual(quotes.map(quote => quote.document), [
    { file: '/w/a.md', node: 'box', lines: '3' }, { brief: 'main/release', lines: '9' },
    { file: '/w/a "b" <c>&.png', node: 'box', region: '6,4,20,10' }, { file: '/w/a.md', node: 'box', changed: true },
  ])
  assert.equal(quotes.map(quote => quote.raw).join(''), text.match(/<quote [^>]*>[^]*?<\/quote>/g).join(''))
  assert.equal(withoutQuotes(text).trim().split(/\s+/).join(' '), 'say how say how hides October say how')
  assert.equal(withoutQuotes(serializeDocumentQuote({ file: '/w/a.png' }, '')), 'a.png')
})

test('a malformed document quote stays text', () => {
  for (const attributes of ['file="/a" brief="b"', 'brief="b" node="n"', 'file="/a" lines="0"', 'file="/a" lines="x"', 'file="/a" region="1"', 'file="/a" state="old"', 'file="/a" lines="1" lines="2"', 'node="n"', 'file=""'])
    assert.deepEqual(parseUserTextSegments(`<quote ${attributes}>x</quote>`).map(segment => segment.kind), ['text'], attributes)
})

test('a note follows its whole paragraph or row; anything less is marked changed', () => {
  const row = '| Upgrade | 4 days | 4.5 days refunded |'
  const document = `title\n\n${row}\nend\n`
  const placed = note({ lines: '3', quote: '4.5 days refunded', source: row })
  assert.equal(relocateNote(placed, document), placed)
  assert.equal(relocateNote(placed, 'new line\r\n' + document.replaceAll('\n', '\r\n')).lines, '4')
  const changed = text => { const { changed, lines } = relocateNote(placed, text); return changed === true && lines === undefined }
  // The words are still there once, in another row.
  assert.ok(changed(document.replace('4.5 days', '4.7 days') + '| Other plan | 4.5 days refunded |\n'))
  assert.ok(changed(document.replace('4 days', '5 days')))
  assert.ok(changed(`a\n${row}\nb\nc\n${row}\n`))
  assert.ok(changed(''))
  // Of two equal rows, the lines are only right in the very document the note was written in.
  const twice = `title\n\n${row}\n${row}\n`
  const secondRow = { ...placed, lines: '4', version: documentVersion(twice) }
  assert.equal(relocateNote(secondRow, twice), secondRow)
  assert.equal(relocateNote(secondRow, `new\n${twice}`).changed, true)
  assert.equal(relocateNote(secondRow, `${twice}more\n`).changed, true)
  // The stored note isn't touched, so an older or restored version still places it.
  assert.deepEqual([placed.lines, placed.changed], ['3', undefined])
  const image = note({ lines: undefined, source: undefined, quote: '', region: '1,2' })
  assert.equal(relocateNote(image, 'anything'), image)
})

test('lines sent without looking at the document say so; a changed place has none', () => {
  const [text] = [serializeNotes([note(), note({ lines: undefined, region: '1,2', quote: '' }), relocateNote(note(), 'gone')], true)]
  assert.deepEqual([...text.matchAll(/<quote ([^>]*)>/g)].map(match => match[1]), ['file="/w/a.md" node="box" lines="3" state="unchecked"', 'file="/w/a.md" node="box" region="1,2"', 'file="/w/a.md" node="box" state="changed"'])
  assert.deepEqual(parseUserTextSegments(text).find(segment => segment.kind === 'quote').document, { file: '/w/a.md', node: 'box', lines: '3', unchecked: true })
})

test('what is typed is sent as it is, a cancelled edit keeps the note, and one without words is dropped', () => {
  putNote('drafts', note({ draft: 'say how, please ' }))
  assert.match(serializeNotes(readNotes('drafts')), /say how, please$/)
  putNote('drafts', note())
  assert.match(serializeNotes(readNotes('drafts')), /say how$/)
  putNote('drafts', note({ id: 'new', comment: '', draft: 'half' }))
  assert.equal(readNotes('drafts').length, 2)
  putNote('drafts', note({ id: 'new', comment: '' }))
  assert.equal(readNotes('drafts').length, 1)
  const [before] = readNotes('drafts')
  putNote('drafts', note({ id: 'later' }))
  assert.equal(notesUnchanged('drafts', [before]), true)
  putNote('drafts', note({ comment: 'other words' }))
  assert.equal(notesUnchanged('drafts', [before]), false)
  assert.equal(notesUnchanged('elsewhere', [before]), false)
})

test('a box writes only over what it last saw, so a note changed, sent or deleted elsewhere stays that way', () => {
  putNote('boxes', note())
  const open = () => editNote(readNotes('boxes')[0])
  const [mine, other] = [open(), open()]
  assert.equal(other.put('boxes', note({ draft: 'typing' })), 'kept')
  assert.equal(other.put('boxes', note({ comment: 'theirs' })), 'kept')
  for (const next of [note({ draft: 'mine' }), note({ comment: 'mine' }), note()]) assert.equal(mine.put('boxes', next), 'stale')
  assert.equal(readNotes('boxes')[0].comment, 'theirs')
  const late = open()
  removeNotes('boxes', new Set(['n']))
  assert.equal(late.put('boxes', note()), 'stale')
  assert.equal(readNotes('boxes').length, 0)
  // A new comment can be emptied and begun again in its own box, but not once it was sent.
  const fresh = editNote(note({ comment: '' }), true)
  assert.deepEqual(['a', '', 'b'].map(draft => fresh.put('boxes', note({ comment: '', draft }))), ['kept', 'kept', 'kept'])
  removeNotes('boxes', new Set(['n']))
  assert.equal(fresh.put('boxes', note({ comment: '', draft: 'bc' })), 'stale')
})

test('notes belong to a Session, can move to another, and a full store keeps what it had', () => {
  const add = (session, id) => putNote(session, note({ id }))
  assert.ok(add('', 'first') && add('', 'second'))
  assert.equal(moveNotes('', 'main/a', new Set(['first'])), true)
  assert.deepEqual([readNotes('').map(item => item.id), readNotes('main/a').map(item => item.id)], [['second'], ['first']])
  globalThis.full = true
  assert.equal(add('main/a', 'x'), false)
  assert.equal(moveNotes('', 'main/a', new Set(['second'])), false)
  globalThis.full = false
  assert.deepEqual([readNotes('').length, readNotes('main/a').length], [1, 1])
  for (let index = readNotes('main/a').length; index < MAX_NOTES; index++) add('main/a', `n${index}`)
  assert.equal(add('main/a', 'over'), false)
  removeNotes('main/a', new Set(readNotes('main/a').map(item => item.id)))
  assert.equal([...saved.keys()].filter(key => key.endsWith(':main/a')).length, 0)
})

test('each verified login has its own notes, and none are read before it is known', () => {
  putNote('shared', note())
  setPendingOwner({ identityId: 'guest-1' })
  assert.equal(readNotes('shared').length, 0)
  putNote('shared', note({ comment: 'mine' }))
  setPendingOwner({ accountId: 'guest-1' })
  assert.equal(readNotes('shared').length, 0)
  setPendingOwner({})
  assert.equal(readNotes('shared')[0].comment, 'say how')
})
