import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const { diffRuns, splitRows, changedParts, wrapRows, lineCount } = await (async () => {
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

test('only the first rows are wrapped when no more are needed', () => {
  const text = Array.from({ length: 5000 }, (_, index) => `line ${index}`).join('\n')
  const rows = wrapRows(text, 80, 40)
  assert.equal(rows.length, 41)
  assert.deepEqual(rows, wrapRows(text, 80).slice(0, 41))
  assert.ok(wrapRows('x'.repeat(1e6), 80, 40).length <= 42)
  assert.equal(lineCount(text), 5000)
  assert.equal(lineCount('a\n'), 1)
})
