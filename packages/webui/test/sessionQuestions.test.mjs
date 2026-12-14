import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' } }
globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} }

const result = await build({ entryPoints: [new URL('../src/sessionQuestions.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { normalizeQuestionContext } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

// The same cases as AskUserTests' context normalization, so a card that falls back to its call's
// argument after the record is evicted shows the Markdown the Session stored.
test('an ask context read from the call matches the stored context', () => {
  assert.equal(normalizeQuestionContext('\n \t\n    *literal*\n\nnext  \n\n '), '    *literal*\n\nnext')
  assert.equal(normalizeQuestionContext('\r\n  - item\r\n'), '  - item')
  assert.equal(normalizeQuestionContext('**Plan:** move'), '**Plan:** move')
  assert.equal(normalizeQuestionContext(' \n\t \n'), undefined)
  assert.equal(normalizeQuestionContext(''), undefined)
  assert.equal(normalizeQuestionContext(42), undefined)
  assert.equal(normalizeQuestionContext(undefined), undefined)
})
