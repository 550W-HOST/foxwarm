import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const { diffLines, diffRuns, splitRows, changedParts, wrapRows, lineCount } = await (async () => {
  const contents = "export * from './src/components/diffRows'; export * from './src/components/outputWindow'"
  const result = await build({ stdin: { contents, resolveDir: new URL('..', import.meta.url).pathname }, bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
})()
const shape = runs => runs.map(({ kind, text }) => [kind, text])
const sides = rows => rows.map(({ left, right }) => [left, right].map(side => side ? `${side.kind[0]} ${side.text}` : side))

test('the unified view is one text whose runs know their place', () => {
  const runs = diffRuns({ oldText: 'a\nb\nc', newText: 'a\nB\nc' })
  assert.deepEqual(shape(runs), [['same', 'a\n'], ['removed', 'b\n'], ['added', 'B\n'], ['same', 'c\n']])
  const text = runs.map(run => run.text).join('')
  for (const run of runs) assert.equal(text.slice(run.start, run.end), run.text)
  assert.equal(wrapRows(text, 80).length, 4)
})

test('the split view pairs the lines of a change and fills the shorter side', () => {
  assert.deepEqual(sides(splitRows(diffRuns({ oldText: 'a\nb\n', newText: 'a\nB\nextra\n' }))), [['s a', 's a'], ['r b', 'a B'], [null, 'a extra']])
  assert.deepEqual(sides(splitRows(diffRuns({ oldText: 'from', oldTextEnd: 'to', newText: 'one' }))), [['r from', 'a one'], ['s ', undefined], ['r to', undefined]])
})

test('a part of a changed run marks the same words as the whole', () => {
  const [removed, added] = diffRuns({ oldText: 'return one\nkeep old\n', newText: 'return two\nkeep new\n' })
  assert.deepEqual(changedParts(removed).filter(part => part.changed).map(part => part.text.trim()), ['one', 'old'])
  assert.deepEqual(changedParts(added, 11, 19), [{ text: 'keep ', changed: false }, { text: 'new', changed: true }])
  const [short] = diffRuns({ oldText: 'one two', newText: 'one three' })
  assert.deepEqual([short.text, short.textEnd], ['one two\n', 7])
  for (const run of [removed, added]) assert.equal(changedParts(run).map(part => part.text).join(''), run.text)
})

test('each side keeps its own spaces and is sliced in its own text', () => {
  const lines = (count, indent) => Array.from({ length: count }, (_, index) => `${indent}codeRow${index + 1}();`).join('\n')
  const [removed, added] = diffRuns({ oldText: lines(180, '    '), newText: lines(180, '') })
  // The last line has no newline of its own.
  for (const run of [removed, added]) assert.ok(changedParts(run).map(part => part.text).join('') === run.text.slice(0, run.textEnd - run.start))
  const at = removed.text.indexOf('codeRow120')
  assert.equal(changedParts(removed, at, at + 10).map(part => part.text).join(''), 'codeRow120')
  const [tabs, spaces] = diffRuns({ oldText: '\tif (a)  b\n', newText: '  if (a) c\n' })
  assert.deepEqual(changedParts(tabs), [{ text: '\tif (a)  ', changed: false }, { text: 'b\n', changed: true }])
  assert.deepEqual(changedParts(spaces), [{ text: '  if (a) ', changed: false }, { text: 'c\n', changed: true }])
})

test('the words of a replacement are compared once, and not at all when everything changed', () => {
  const runs = diffRuns({ oldText: 'same\none old\n', newText: 'same\none new\n' })
  assert.ok(runs[1].pair && runs[1].pair === runs[2].pair)
  const rows = word => Array.from({ length: 2000 }, (_, index) => `row${index + 1} ${word}`).join('\n')
  for (const run of diffRuns({ oldText: rows('old'), newText: rows('new') })) assert.deepEqual(changedParts(run).map(part => [part.text.length, part.changed]), [[run.textEnd - run.start, false]])
})

test('texts without a common line, or changed almost throughout, are one replacement', () => {
  const rows = (count, line) => Array.from({ length: count }, (_, index) => line(index)).join('\n')
  const kinds = changes => changes.map(change => [change.removed ? 'removed' : change.added ? 'added' : 'same', change.count])
  assert.deepEqual(kinds(diffLines(rows(3, n => `a${n}`), rows(2, n => `b${n}`))), [['removed', 3], ['added', 2]])
  assert.deepEqual(kinds(diffLines(rows(4000, n => n % 2 ? `s${n}` : `a${n}`), rows(4000, n => n % 2 ? `s${n}` : `b${n}`))), [['removed', 4000], ['added', 4000]])
  assert.deepEqual(kinds(diffLines('a\nb\n', 'a\nc\n')), [['same', 1], ['removed', 1], ['added', 1]])
  assert.deepEqual(kinds(diffLines('', 'a\n')), [['added', 1]])
})

test('only the first rows are wrapped when no more are needed', () => {
  const text = Array.from({ length: 5000 }, (_, index) => `line ${index}`).join('\n')
  const rows = wrapRows(text, 80, 40)
  assert.equal(rows.length, 41)
  assert.deepEqual(rows, wrapRows(text, 80).slice(0, 41))
  assert.ok(wrapRows('x'.repeat(1e6), 80, 40).length <= 42)
  assert.equal(lineCount(text), 5000)
  assert.equal(lineCount('a\n'), 1)
})
