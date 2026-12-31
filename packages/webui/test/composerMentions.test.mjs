import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from './src/messageReference.ts'
      export * from './src/messageQuote.ts'
      export * from './src/composerMentions.ts'
      export { readRecentMentions, recentFirst, recordRecentMention } from './src/globalSearch.ts'
      export * from './src/composerDraft.ts'
      export * from './src/composerEditorModel.ts'
      export { Transaction } from '@codemirror/state'
      export { undo, redo, history } from '@codemirror/commands'`,
    resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic', logLevel: 'silent',
})
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }
const m = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)

const REFERENCES = [
  [{ kind: 'session', session: 'tidepool/release', name: 'Release notes' }, '<ref session="tidepool/release">Release notes</ref>', 'Release notes'],
  [{ kind: 'session', session: 'tidepool/release', name: 'Release notes', notify: true }, '<ref session="tidepool/release" notify="true">Release notes</ref>', 'Release notes'],
  [{ kind: 'session', session: 'a/b', name: 'x < "y" & </ref> <quote msg="1">' }, '<ref session="a/b">x &lt; &quot;y&quot; &amp; &lt;/ref&gt; &lt;quote msg=&quot;1&quot;&gt;</ref>', 'x < "y" & </ref> <quote msg="1">'],
  [{ kind: 'session', session: 'a/b', name: '' }, '<ref session="a/b"></ref>', 'a/b'],
  [{ kind: 'node', node: 'laptop' }, '<ref node="laptop"/>', 'laptop'],
  [{ kind: 'path', node: 'laptop', path: '/home/ada/app/' }, '<ref node="laptop" path="/home/ada/app/"/>', 'laptop:/home/ada/app'],
  [{ kind: 'path', node: 'laptop', path: '/' }, '<ref node="laptop" path="/"/>', 'laptop:/'],
  [{ kind: 'path', node: 'pc', path: 'C:\\Users\\ada\\' }, '<ref node="pc" path="C:\\Users\\ada\\"/>', 'pc:C:\\Users\\ada'],
  [{ kind: 'path', node: 'pc', path: 'C:\\' }, '<ref node="pc" path="C:\\"/>', 'pc:C:\\'],
  [{ kind: 'path', node: 'laptop', path: '/a&b/"c" <d>.md' }, '<ref node="laptop" path="/a&amp;b/&quot;c&quot; &lt;d&gt;.md"/>', 'laptop:/a&b/"c" <d>.md'],
  [{ kind: 'model', model: 'local/large' }, '<ref model="local/large"/>', 'local/large'],
]

test('each reference has one wire form that reads back, and a name', () => {
  for (const [reference, raw, name] of REFERENCES) {
    assert.equal(m.serializeReference(reference), raw)
    assert.deepEqual(m.parseUserTextSegments(`in ${raw}, do`), [
      { kind: 'text', text: 'in ' }, { kind: 'reference', reference, raw }, { kind: 'text', text: ', do' },
    ])
    assert.equal(m.referenceName(reference), name)
    assert.deepEqual(m.parseStoredReference(JSON.parse(JSON.stringify(reference))), reference)
  }
  assert.equal(m.serializeReference({ kind: 'session', session: 'a/b', name: ' two\n lines ' }), '<ref session="a/b">two lines</ref>')
})

test('anything else that looks like a reference stays text', () => {
  for (const text of [
    '<ref>x</ref>', '<ref session="">x</ref>', '<ref session="a/b">never closed', '<ref session="a/b">x <b>y</b></ref>', '<ref session="a/b" notify="false">x</ref>',
    '<ref node="a">', '<ref path="/x"/>', '<ref path="/x" node="a"/>', '<ref model="a" node="b"/>', "<ref model='a'/>", '<refs model="a"/>', '&lt;ref model="a"/>',
  ]) assert.deepEqual(m.parseUserTextSegments(text), [{ kind: 'text', text }], text)
  for (const value of [null, {}, { kind: 'node' }, { kind: 'node', node: '' }, { kind: 'other', node: 'a' }, { kind: 'session', session: 'a' }]) assert.equal(m.parseStoredReference(value), null)
})

test('references, quotes and pasted blocks keep to their own places', () => {
  const kinds = text => m.parseUserTextSegments(text).map(segment => segment.kind)
  assert.deepEqual(kinds('<ref model="a"/><quote msg="2">see <ref model="b"/></quote><pasted-text><ref model="c"/></pasted-text><ref node="d"/>'), ['reference', 'quote', 'pasted-text', 'reference'])
  assert.deepEqual(kinds('<pasted-text>open <ref model="a"/>'), ['text', 'reference'])
  assert.equal(m.withoutQuotes('<quote msg="2">earlier</quote>Ask <ref session="t/r">Release &amp; notes</ref> to use <ref model="opus"/> in <ref node="laptop" path="/srv/app/"/>'), ' Ask Release & notes to use opus in laptop:/srv/app')
  assert.equal(m.withoutQuotes('<quote msg="2">earlier</quote><ref model="opus"/>').trim(), 'opus')
  assert.equal(m.withoutQuotes('<pasted-text><ref model="c"/></pasted-text> <ref model="a"/>'), '<pasted-text><ref model="c"/></pasted-text> a')
})

test('an @ starts a mention only where a word could', () => {
  const query = text => m.findMentionTrigger(text)?.query ?? null
  for (const [text, expected] of [
    ['@', ''], ['@rel', 'rel'], ['ask @rel', 'rel'], ['让@发布', '发布'], ['你好，@发', '发'], ['（@a', 'a'], ['かな@a', 'a'], ['한글@a', 'a'], ['(@a', 'a'], ['“@a', 'a'],
    ['npm i @scope/pkg', 'scope/pkg'], ['@/srv/My Files/a', '/srv/My Files/a'], ['@laptop:~/My Files/', 'laptop:~/My Files/'], ['@./node_modules/@types/n', './node_modules/@types/n'], ['@one @two', 'two'],
    ['@Test su', 'Test su'], ['@rel ', 'rel '],
  ]) assert.equal(query(text), expected, text)
  for (const text of ['', 'ada@example', 'v1.@a', 'https://example.com/@ada', 'a_@b', 'x-@b', '9@b', '@ ', '@ two', 'plain']) assert.equal(query(text), null, text)
  assert.deepEqual(m.findMentionTrigger('ask @re', 10), { from: 14, to: 17, query: 're' })
})

test('a query is a search or a path, on the Session’s Node or a named one', () => {
  const parse = query => m.parseMentionQuery(query, id => ['laptop', 'cloud/box', 'C'].includes(id))
  assert.deepEqual(parse('rel'), { mode: 'search', text: 'rel' })
  assert.deepEqual(parse('scope/pkg'), { mode: 'search', text: 'scope/pkg' })
  assert.deepEqual(parse('other:/srv'), { mode: 'search', text: 'other:/srv' })
  assert.deepEqual(parse('/sr'), { mode: 'path', node: null, prefix: '', directory: '/', filter: 'sr' })
  assert.deepEqual(parse('~'), { mode: 'path', node: null, prefix: '', directory: '~/', filter: '' })
  assert.deepEqual(parse('./src/a'), { mode: 'path', node: null, prefix: '', directory: './src/', filter: 'a' })
  assert.deepEqual(parse('../'), { mode: 'path', node: null, prefix: '', directory: '../', filter: '' })
  assert.deepEqual(parse('laptop:'), { mode: 'path', node: 'laptop', prefix: 'laptop:', directory: '~/', filter: '' })
  assert.deepEqual(parse('cloud/box:~/pro'), { mode: 'path', node: 'cloud/box', prefix: 'cloud/box:', directory: '~/', filter: 'pro' })
  assert.deepEqual(parse('laptop:C:\\Users\\a'), { mode: 'path', node: 'laptop', prefix: 'laptop:', directory: 'C:\\Users\\', filter: 'a' })
  assert.deepEqual(parse('D:/work/a'), { mode: 'path', node: null, prefix: '', directory: 'D:/work/', filter: 'a' })
  assert.deepEqual(parse('laptop:D:/work/'), { mode: 'path', node: 'laptop', prefix: 'laptop:', directory: 'D:/work/', filter: '' })
  // A Node may be called C.
  assert.deepEqual(parse('C:/work/'), { mode: 'path', node: 'C', prefix: 'C:', directory: '/work/', filter: '' })
  assert.deepEqual(parse('D:\\'), { mode: 'path', node: null, prefix: '', directory: 'D:\\', filter: '' })
})

test('after a space a name must hold the whole text from the start of a word', () => {
  for (const [name, text] of [['Test suite', 'Test su'], ['Test suite', 'test '], ['The Test suite', 'test s'], ['fix-Test suite', 'Test s'], ['切换 运行 方式', '运行 方'], ['快速切换 运行', '切换 运']]) assert.equal(m.holdsWords(name, text), true, `${name} / ${text}`)
  for (const [name, text] of [['Test suite', 'Test suite '], ['Test suite', 'Test please'], ['Test suite', 't s'], ['Test suite', 'suite Test'], ['发布说明', '发布说明 看看']]) assert.equal(m.holdsWords(name, text), false, `${name} / ${text}`)
  for (const text of ['checklist', 'zz/pkg', '检查清单', 'a.md']) assert.equal(m.mayBeName(text), true, text)
  for (const text of ['two words', '你看一下，', '帮我看一下这个问题', 'x'.repeat(33)]) assert.equal(m.mayBeName(text), false, text)
  assert.equal(m.caretKeepsMention('Test please', 'Test'), false)
  assert.equal(m.caretKeepsMention('Test', 'Te'), true)
  assert.equal(m.caretKeepsMention('./My Files/a', './My Files/'), true)
})

test('a path may start with a folder of the working directory', () => {
  const entries = [{ name: 'docs', directory: true }, { name: 'My Files', directory: true }, { name: 'notes', directory: false }]
  assert.deepEqual(m.relativeMentionPath('docs/', entries), { directory: './docs/', filter: '' })
  assert.deepEqual(m.relativeMentionPath('docs/a/che', entries), { directory: './docs/a/', filter: 'che' })
  assert.deepEqual(m.relativeMentionPath('docs\\a\\che', entries), { directory: './docs\\a\\', filter: 'che' })
  assert.deepEqual(m.relativeMentionPath('My Files/b c', entries), { directory: './My Files/', filter: 'b c' })
  for (const text of ['docs', 'notes/', 'src/a', '/docs/', 'laptop:docs/', '']) assert.equal(m.relativeMentionPath(text, entries), null, text)
})

test('folders resolve from what is known and are never guessed', () => {
  assert.deepEqual(m.resolveMentionDirectory('~/a/', null, '/srv'), { needs: 'home' })
  assert.deepEqual(m.resolveMentionDirectory('~/a/../b/', '/home/ada', null), { path: '/home/ada/b' })
  assert.deepEqual(m.resolveMentionDirectory('~/', '/C:/Users/ada', null), { path: '/C:/Users/ada' })
  assert.deepEqual(m.resolveMentionDirectory('./', null, null), { needs: 'cwd' })
  assert.deepEqual(m.resolveMentionDirectory('../lib/', null, 'C:\\work\\app'), { path: '/C:/work/lib' })
  assert.deepEqual(m.resolveMentionDirectory('/', null, null), { path: '/' })
  assert.deepEqual(m.resolveMentionDirectory('C:\\work\\', null, null), { path: '/C:/work' })
  assert.equal(m.referencePath('/srv/app', true), '/srv/app/')
  assert.equal(m.referencePath('/', true), '/')
  assert.equal(m.referencePath('/C:/work', true), 'C:\\work\\')
  assert.equal(m.referencePath('/C:', true), 'C:\\')
  assert.equal(m.referencePath('/C:/work/a.md', false), 'C:\\work\\a.md')
  assert.equal(m.shownPath('/home/ada/app', '/home/ada'), '~/app')
  assert.equal(m.shownPath('/home/adam', '/home/ada'), '/home/adam')
  assert.equal(m.shownPath('/home/ada', '/home/ada'), '~')
  for (const [directory, parent] of [['~/a/b/', '~/a/'], ['~/a/', '~/'], ['~/', null], ['/a/', '/'], ['/', null], ['./', null], ['C:/a/', 'C:/']]) assert.equal(m.parentMentionDirectory(directory), parent, directory)
})

test('entries list folders first, hidden ones last, and names that start with the filter before others', () => {
  const entries = m.parseDirectoryEntries({ entries: [{ name: 'b.md', type: 1 }, { name: '.git', type: 2 }, { name: 'app', type: 2 }, { name: 'link', type: 66 }, { name: 'a10', type: 1 }, { name: 'a2', type: 1 }, { name: 3 }, null] })
  assert.deepEqual(m.filterEntries(entries, '').map(entry => entry.name), ['app', 'link', 'a2', 'a10', 'b.md', '.git'])
  assert.deepEqual(m.filterEntries(entries, 'I').map(entry => entry.name), ['link', '.git'])
  assert.deepEqual(m.filterEntries(entries, '.').map(entry => entry.name), ['.git', 'b.md'])
  assert.deepEqual(m.filterEntries([{ name: 'a b', directory: false }], ' '), [])
  assert.equal(m.isDriveList('/', [{ name: 'C:', directory: true }]), true)
  assert.equal(m.isDriveList('/', entries), false)
})

test('a large folder is sorted once, however often it is filtered', () => {
  let reads = 0
  const entries = Array.from({ length: 10_000 }, (_, index) => ({ directory: false, get name() { reads++; return `file${index * 3719 % 10_000}.log` } }))
  assert.equal(m.filterEntries(entries, 'f')[10].name, 'file10.log')
  reads = 0
  const found = m.filterEntries(entries, 'file99')
  assert.equal(found.length, 111)
  assert(reads <= 40_000, `${reads} reads: one pass, no sorting`)
  reads = 0
  assert.equal(m.filterEntries(entries, 'file99'), found)
  assert.equal(reads, 0)
})

test('Nodes and models picked from the menu come first, the others in their own order', () => {
  const values = new Map(), storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  m.recordRecentMention('nodes', 'c', storage); m.recordRecentMention('nodes', 'd', storage); m.recordRecentMention('models', 'x', storage)
  assert.deepEqual(m.readRecentMentions('models', storage), ['x'])
  assert.deepEqual(m.recentFirst(['a', 'b', 'c', 'd'], id => id, m.readRecentMentions('nodes', storage)), ['d', 'c', 'a', 'b'])
})

test('a draft’s own long copy keeps its chips; the text around them follows the size rule', () => {
  let id = 0
  const long = 'a\n'.repeat(12), tag = '<ref session="t/r" notify="true">Release</ref>'
  const kinds = text => m.pastedDraftSegments(text, () => `n${id++}`, true).map(segment => segment.type)
  assert.deepEqual(kinds(`${'a\n'.repeat(8)}${tag}`), ['text', 'reference'])
  assert.deepEqual(kinds(`${long}${tag} end`), ['pasted-text', 'reference', 'text'])
  assert.equal(m.pastedDraftSegments(tag, () => 'n', true)[0].reference.notify, undefined)
})

test('a long path keeps the Node and its last two names in a sent chip', () => {
  const short = path => m.shortenReferencePath({ kind: 'path', node: 'pc', path })
  assert.deepEqual(short('/home/ada/proj/app/'), ['pc:', '/home/ada', '/proj/app'])
  assert.deepEqual(short('C:\\Users\\ada\\a.md'), ['pc:', 'C:\\Users', '\\ada\\a.md'])
  for (const path of ['/', '/srv/', '/srv/app/', 'C:\\']) assert.equal(short(path), null, path)
})

test('drafts keep references, their switch and their shown path through storage, removal and undo', () => {
  const reference = { type: 'reference', id: 'r1', reference: { kind: 'path', node: 'laptop', path: '/home/ada/app/' }, shown: 'laptop:~/app' }
  const session = { type: 'reference', id: 'r2', reference: { kind: 'session', session: 't/r', name: 'Release', notify: true } }
  const draft = m.makeComposerDraft([{ type: 'text', text: 'in ' }, reference, { type: 'text', text: ' ask ' }, session])
  assert.equal(m.serializeComposerDraft(draft), 'in <ref node="laptop" path="/home/ada/app/"/> ask <ref session="t/r" notify="true">Release</ref>')
  assert.equal(m.composerDraftPreview(draft), 'in laptop:~/app ask Release')
  assert.deepEqual(m.parseStoredComposerDraft(JSON.parse(JSON.stringify(draft))), draft)
  assert.equal(m.parseStoredComposerDraft({ version: 1, segments: [{ type: 'reference', id: 'x', reference: { kind: 'node', node: '' } }] }), null)
  let state = m.createComposerState(draft, [m.composerChipExtensions, m.history()])
  assert.deepEqual(m.documentToDraft(state), draft)
  assert.deepEqual(m.textBeforeCaret(state), { from: state.doc.length, text: '' })
  // Deleting the last character takes the whole chip; undo brings its details back.
  state = state.update({ changes: { from: state.doc.length - 1, to: state.doc.length }, userEvent: 'delete.backward' }).state
  assert.equal(m.serializeComposerDraft(m.documentToDraft(state)), 'in <ref node="laptop" path="/home/ada/app/"/> ask ')
  m.undo({ state, dispatch: tr => { state = tr.state } })
  assert.deepEqual(m.documentToDraft(state), draft)
  // Mixed text and references go in together.
  const mixed = m.createComposerState(m.makePlainComposerDraft('ab'), m.composerChipExtensions)
  const inserted = mixed.update(m.insertChipsSpec(mixed, [{ type: 'text', text: 'x ' }, session, { type: 'text', text: ' y' }], 1, 1)).state
  assert.deepEqual(m.documentToDraft(inserted).segments, [{ type: 'text', text: 'ax ' }, session, { type: 'text', text: ' yb' }])
  assert.equal(m.removeSubmittedDraft(m.makeComposerDraft([...draft.segments, { type: 'text', text: ' more' }]), draft)?.segments[0].text, 'more')
  assert.equal(m.removeSubmittedDraft(m.makeComposerDraft([{ type: 'text', text: 'in ' }, { ...reference, reference: { kind: 'node', node: 'x' } }]), draft), null)
})
