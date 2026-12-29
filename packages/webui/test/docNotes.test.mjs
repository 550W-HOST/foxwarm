import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

const saved = new Map()
globalThis.localStorage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => { if (globalThis.full) throw new Error('quota'); saved.set(key, value) }, removeItem: key => saved.delete(key) }
globalThis.window = { location: { pathname: '/', origin: 'https://example.test' }, addEventListener() {} }
globalThis.location = globalThis.window.location
const result = await build({
  stdin: { contents: "export * from './src/docNotes.ts'; export * from './src/messageQuote.ts'", resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts' },
  bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent', external: ['react'],
})
const module = { exports: {} }
const { createRequire } = await import('node:module')
new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, createRequire(import.meta.url))
const { addNote, moveNotes, readNotes, relocateNote, removeNotes, serializeNotes, parseUserTextSegments, serializeDocumentQuote, withoutQuotes, MAX_NOTES } = module.exports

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

test('a note follows its text into a new version, or is marked changed', () => {
  const document = 'title\n\n2. stop the job, wait\n3. deploy\n'
  const placed = note()
  assert.equal(relocateNote(placed, document), placed)
  assert.equal(relocateNote(placed, 'new line\r\n' + document.replaceAll('\n', '\r\n')).lines, '4')
  // The line was edited around the quoted words, or the words now span two lines.
  assert.equal(relocateNote(placed, document.replace('wait', 'then wait')).lines, '3')
  assert.equal(relocateNote(placed, document.replace('stop the', 'stop\nthe')).lines, '3-4')
  const gone = relocateNote(placed, 'title\n\n2. pause the job\n')
  assert.equal(gone.changed, true)
  assert.equal(relocateNote(gone, 'title\n'), gone)
  // Back again, or found twice.
  const back = relocateNote(gone, document)
  assert.deepEqual([back.changed, back.lines], [undefined, '3'])
  assert.equal(relocateNote(placed, 'x\nstop the job\ny\nstop the job\n').changed, true)
  const image = note({ lines: undefined, quote: '', region: '1,2' })
  assert.equal(relocateNote(image, 'anything'), image)
})

test('notes belong to a Session, can move to another, and a full store keeps what it had', () => {
  const { id: _, ...draft } = note()
  assert.equal(addNote('', draft), true)
  assert.equal(addNote('', { ...draft, comment: 'second' }), true)
  const [first, second] = readNotes('')
  assert.equal(moveNotes('', 'main/a', new Set([first.id])), true)
  assert.deepEqual([readNotes('').map(item => item.id), readNotes('main/a').map(item => item.id)], [[second.id], [first.id]])
  globalThis.full = true
  assert.equal(addNote('main/a', draft), false)
  assert.equal(moveNotes('', 'main/a', new Set([second.id])), false)
  globalThis.full = false
  assert.deepEqual([readNotes('').length, readNotes('main/a').length], [1, 1])
  while (readNotes('main/a').length < MAX_NOTES) addNote('main/a', draft)
  assert.equal(addNote('main/a', draft), false)
  removeNotes('main/a', new Set(readNotes('main/a').map(item => item.id)))
  assert.equal([...saved.keys()].filter(key => key.endsWith(':main/a')).length, 0)
})
