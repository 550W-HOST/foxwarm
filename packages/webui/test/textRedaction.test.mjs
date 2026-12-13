import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const sourcePath = new URL('../src/textRedaction.ts', import.meta.url).pathname
const bundle = await build({ entryPoints: [sourcePath], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent', define: { 'window.location.pathname': '"/"' } })
const {
  isSentVersion, sentVersionSegments, sentVersionSlotLabel,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

test('sent-version ranges split the text without guessing at invalid ranges', () => {
  const text = 'Call Alice at 138'
  const ranges = [
    { start: 14, length: 3, label: 'private_phone', source: 'detected' },
    { start: 5, length: 5, label: 'private_person', source: 'literal' },
    { start: 6, length: 2, label: 'overlap', source: 'detected' },
    { start: 16, length: 5, label: 'outside', source: 'detected' },
  ]
  assert.deepEqual(sentVersionSegments(text, ranges).map(segment => [segment.text, segment.range?.label]), [
    ['Call ', undefined], ['Alice', 'private_person'], [' at ', undefined], ['138', 'private_phone'],
  ])
  assert.deepEqual(sentVersionSegments('', []), [{ text: '' }])
  assert.equal(sentVersionSlotLabel({ kind: 'argument', path: 'command', name: 'exec' }), 'exec · command')
  assert.equal(sentVersionSlotLabel({ kind: 'output', name: 'exec' }), 'exec · result')
  assert.equal(sentVersionSlotLabel({ kind: 'text' }), 'Text')
})

test('sent-version responses are validated', () => {
  assert.equal(isSentVersion({ enabled: false, seq: 1 }), true)
  assert.equal(isSentVersion({ enabled: true, seq: 1, state: 'unavailable', slots: [{ kind: 'text', part: 0, text: 'x', available: false }] }), true)
  assert.equal(isSentVersion({ enabled: true, seq: 1, state: 'available', slots: [{ kind: 'text', part: 0, text: 'x', available: true, ranges: [{ start: 0, length: 1, label: 'a', source: 'guess' }] }] }), false)
  assert.equal(isSentVersion({ enabled: true, seq: 1, state: 'other', slots: [] }), false)
})
