import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
const bundle = await build({ entryPoints: [new URL('../src/jsonFormat.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
const { formatJson, formatBudget } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

test('formatting keeps every number, string and literal as written', () => {
  const source = '{"id":9007199254740993,"n":1e400,"z":-0,"f":1.50,"s":"a\\u00e9\\"b","e":[],"o":{},"l":[true,null,{"x":0.1E-2}]}'
  const formatted = formatJson(source)
  assert.equal(formatted, [
    '{',
    '  "id": 9007199254740993,',
    '  "n": 1e400,',
    '  "z": -0,',
    '  "f": 1.50,',
    '  "s": "a\\u00e9\\"b",',
    '  "e": [],',
    '  "o": {},',
    '  "l": [',
    '    true,',
    '    null,',
    '    {',
    '      "x": 0.1E-2',
    '    }',
    '  ]',
    '}',
  ].join('\n'))
  // Only whitespace changed.
  assert.equal(formatted.replace(/\s+(?=(?:[^"\\]|\\.|"(?:[^"\\]|\\.)*")*$)/g, ''), source)
  assert.equal(formatJson(formatted), formatted)
})

test('formatting handles scalars, whitespace inside strings and invalid text', () => {
  assert.equal(formatJson(' 12345678901234567890 '), '12345678901234567890')
  assert.equal(formatJson('"a, b: {c}"'), '"a, b: {c}"')
  assert.equal(formatJson('[ "x y" , 1 ]'), '[\n  "x y",\n  1\n]')
  assert.equal(formatJson('{"a":1,}'), null)
  assert.equal(formatJson('not json'), null)
  assert.equal(formatJson(''), null)
})

test('formatting stops at its output budget instead of growing with the square of the depth', () => {
  const deep = '['.repeat(3000) + ']'.repeat(3000)
  assert.equal(formatJson(deep), null)
  // Shallow documents stay well inside the default budget.
  const wide = JSON.stringify(Array.from({ length: 20000 }, (_, index) => ({ id: index, name: 'item ' + index })))
  const formatted = formatJson(wide)
  assert.ok(formatted && formatted.length < formatBudget(wide.length))
  assert.equal(formatJson('[[1]]', 2, 8), null)
  assert.equal(formatJson('[[1]]', 2, 100), '[\n  [\n    1\n  ]\n]')
})

