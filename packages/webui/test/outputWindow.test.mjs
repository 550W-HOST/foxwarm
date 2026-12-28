import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const { wrapRows, outputLimits, outputSegments, gapLineCount, rowRange, segmentText, shownOrdinal, ansiText } = await (async () => {
  const result = await build({ entryPoints: [new URL('../src/components/outputWindow.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
})()

const lines = count => Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')
const result = outputLimits({ phone: false, end: true }), start = outputLimits({ phone: false, end: false })
const shape = segments => segments.map(({ kind, from, to }) => `${kind} ${from}-${to}`)
const occurrences = query => text => [...text.matchAll(new RegExp(query, 'g'))].map(match => ({ offset: match.index }))

test('text wraps into rows by display width', () => {
  assert.deepEqual(wrapRows('abcdef\n\nxy\n', 4), [{ start: 0, end: 4, line: 0 }, { start: 4, end: 6, line: 0 }, { start: 7, end: 7, line: 1 }, { start: 8, end: 10, line: 2 }])
  assert.deepEqual(wrapRows('退款流水', 4).map(row => [row.start, row.end]), [[0, 2], [2, 4]])
  assert.deepEqual(wrapRows('a\tb', 8).map(row => [row.start, row.end]), [[0, 2], [2, 3]])
  assert.deepEqual(wrapRows('😀😀', 2).map(row => [row.start, row.end]), [[0, 2], [2, 4]])
  assert.equal(wrapRows('', 80).length, 1)
})

test('forty rows show whole; one more keeps the start and the end, or only the start', () => {
  assert.deepEqual(shape(outputSegments(wrapRows(lines(40), 80), result)), ['rows 0-40'])
  const rows = wrapRows(lines(41), 80)
  assert.deepEqual(shape(outputSegments(rows, result)), ['rows 0-8', 'gap 8-25', 'rows 25-41'])
  assert.deepEqual(shape(outputSegments(rows, start)), ['rows 0-24', 'gap 24-41'])
  assert.deepEqual(shape(outputSegments(rows, outputLimits({ phone: true, end: true }))), ['rows 0-6', 'gap 6-29', 'rows 29-41'])
})

test('one very long line is limited too', () => {
  const text = 'x'.repeat(8000), rows = wrapRows(text, 80), segments = outputSegments(rows, result)
  assert.deepEqual(shape(segments), ['rows 0-8', 'gap 8-84', 'rows 84-100'])
  assert.equal(gapLineCount(rows, segments[1]), 1)
  assert.equal(segmentText(text, rows, segments[0]).length, 640)
})

test('a match in the gap shows with three rows on each side and joins a neighbor it reaches', () => {
  const text = lines(200), rows = wrapRows(text, 80)
  const at = line => rowRange(rows, text.indexOf(`line ${line}\n`), 6)
  assert.deepEqual(at(100), { from: 99, to: 100 })
  const segments = outputSegments(rows, result, at(100))
  assert.deepEqual(shape(segments), ['rows 0-8', 'gap 8-96', 'rows 96-103', 'gap 103-184', 'rows 184-200'])
  assert.equal(gapLineCount(rows, segments[1]), 88)
  assert.deepEqual(shape(outputSegments(rows, result, at(10))), ['rows 0-13', 'gap 13-184', 'rows 184-200'])
  assert.deepEqual(shape(outputSegments(rows, result, at(13))), ['rows 0-16', 'gap 16-184', 'rows 184-200'], 'a one-row gap is shown')
  assert.deepEqual(shape(outputSegments(rows, result, at(183))), ['rows 0-8', 'gap 8-179', 'rows 179-200'])
  assert.deepEqual(shape(outputSegments(rows, start, at(199))), ['rows 0-24', 'gap 24-195', 'rows 195-200'])
  for (const line of [1, 8, 185, 199]) assert.deepEqual(outputSegments(rows, result, at(line)), outputSegments(rows, result), 'a match already shown changes nothing')
})

test('a match across wrapped rows shows whole', () => {
  const text = 'a'.repeat(3995) + 'needle' + 'b'.repeat(4000), rows = wrapRows(text, 80)
  assert.deepEqual(rowRange(rows, 3995, 6), { from: 49, to: 51 })
  assert.deepEqual(shape(outputSegments(rows, result, rowRange(rows, 3995, 6))).slice(1, 3), ['gap 8-46', 'rows 46-54'])
})

test('a match keeps its place among the shown ones', () => {
  const text = lines(200), rows = wrapRows(text, 80), find = occurrences('line')
  for (const [ordinal, shown] of [[0, 0], [7, 7], [99, 11], [199, 23]]) {
    const { offset } = find(text)[ordinal]
    assert.equal(shownOrdinal(text, rows, outputSegments(rows, result, rowRange(rows, offset, 4)), offset, find), shown)
  }
  assert.equal(shownOrdinal(text, rows, outputSegments(rows, result), find(text)[99].offset, find), -1)
})

test('while output grows, the shown rows stay as many', () => {
  const shown = count => outputSegments(wrapRows(lines(count), 80), result).filter(segment => segment.kind === 'rows').reduce((sum, { from, to }) => sum + to - from, 0)
  for (const count of [41, 42, 100, 5000]) assert.equal(shown(count), 24)
})

test('a part of styled output keeps the style that applies there', () => {
  const { text, styled } = ansiText('ok \x1b[31mred one\nred two\x1b[0m plain')
  assert.equal(text, 'ok red one\nred two plain')
  assert.equal(styled(0, 6), 'ok \x1b[31mred')
  assert.equal(styled(11, 18), '\x1b[31mred two')
  assert.equal(styled(19, 24), '\x1b[0mplain')
  assert.equal(ansiText('none').styled(1, 3), 'on')
})
