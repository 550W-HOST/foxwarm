import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

// Streaming tool-call arguments are read as far as they go for display, and argument YAML is
// highlighted lexically.
const load = async path => {
  const bundle = await build({ entryPoints: [new URL(path, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
}
const { readPartialJson } = await load('../src/partialJson.ts')
const { parseStreamingToolArguments } = await load('../src/streamingAssistantDraft.ts')
const { tokenizeYaml } = await load('../src/components/yamlTokens.ts')
const { ctlConcrete } = await load('../src/ctlCall.ts')
const { dumpToolYaml } = await load('../../shared/src/toolResponseYaml.ts')

test('a partial argument prefix keeps received string text and leaves out what may still grow', () => {
  const script = '{"summary":"Count rows","code":"import json\\nfor row in rows:\\n    pri'
  assert.deepEqual(parseStreamingToolArguments(script), { summary: 'Count rows', code: 'import json\nfor row in rows:\n    pri' })
  // An unfinished key, number or literal is not shown as a value it may not have.
  assert.deepEqual(parseStreamingToolArguments('{"command":"ls","timeout":12'), { command: 'ls' })
  assert.deepEqual(parseStreamingToolArguments('{"command":"ls","background":tr'), { command: 'ls' })
  assert.deepEqual(parseStreamingToolArguments('{"command":"ls","time'), { command: 'ls' })
  assert.deepEqual(parseStreamingToolArguments('{"command":"ls","timeout":12}'), { command: 'ls', timeout: 12 })
  // Nested values close where they stop.
  assert.deepEqual(parseStreamingToolArguments('{"code":"x","args":{"items":[{"id":1},{"name":"tw'), { code: 'x', args: { items: [{ id: 1 }, { name: 'tw' }] } })
  // A half-received escape is held back rather than shown as text.
  assert.deepEqual(parseStreamingToolArguments('{"code":"a\\'), { code: 'a' })
  assert.deepEqual(parseStreamingToolArguments('{"code":"a\\u00'), { code: 'a' })
  // An escaped backslash followed by a literal `u00` is ordinary text.
  assert.deepEqual(parseStreamingToolArguments('{"code":"a\\\\u00'), { code: 'a\\u00' })
  assert.deepEqual(parseStreamingToolArguments('{"code":"\\u0041\\u00e'), { code: 'A' })
  assert.deepEqual(parseStreamingToolArguments(''), {})
  assert.deepEqual(parseStreamingToolArguments('{'), {})
})

test('text that stops reading as JSON stays raw', () => {
  // A malformed value followed by a long tail would otherwise hide everything after it.
  const malformed = `{"summary":"x","code":"ok" ${'y'.repeat(400)}`
  assert.equal(parseStreamingToolArguments(malformed), malformed)
  assert.equal(parseStreamingToolArguments('not json at all'), 'not json at all')
  assert.equal(parseStreamingToolArguments('"just a string"'), '"just a string"')
  // A short unreadable tail leaves the readable prefix.
  assert.deepEqual(parseStreamingToolArguments('{"summary":"x","code":"ok" zz'), { summary: 'x', code: 'ok' })
  assert.deepEqual(readPartialJson('{"a":"b","c'), { value: { a: 'b' }, covered: 8 })
  // Nesting deeper than Main parses stays raw, complete or not.
  const deep = `{"action":"inspect","args":${'['.repeat(4500)}`
  assert.equal(parseStreamingToolArguments(deep), deep)
  assert.equal(parseStreamingToolArguments(`{"a":${'['.repeat(70)}${']'.repeat(70)}}`), `{"a":${'['.repeat(70)}${']'.repeat(70)}}`)
  assert.deepEqual(parseStreamingToolArguments(`{"a":${'['.repeat(10)}`), { a: [[[[[[[[[[]]]]]]]]]] })
})

const kinds = text => tokenizeYaml(text).filter(token => token.kind).map(token => `${token.kind}:${token.text}`)

test('YAML tokens cover the text exactly and follow keys, scalars and flow collections', () => {
  const text = dumpToolYaml({ args: { node: 'dev', limit: 20, deep: { list: [1, 'two', true, null], 'odd key': 'a: b' } }, empty: '' }, -1)
  assert.equal(tokenizeYaml(text).map(token => token.text).join(''), text)
  const found = kinds(text)
  for (const expected of ['property:args', 'property:node', 'string:dev', 'number:20', 'property:deep', 'number:1', 'string:two', 'literal:true', 'literal:null', 'property:odd key', "string:'a: b'", "string:''"]) {
    assert.ok(found.includes(expected), `${expected} in ${JSON.stringify(found)}`)
  }
  const flow = dumpToolYaml({ timeout: 10, secretEnv: { TOKEN: 'gh' }, list: [{ a: 1 }, 'x y'] }, 1)
  assert.deepEqual(kinds(flow), ['property:timeout', 'number:10', 'property:secretEnv', 'property:TOKEN', 'string:gh', 'property:list', 'property:a', 'number:1', 'string:x y'])
})

test('a streaming ctl call reads its prefix, and text that stays raw is not read as a command', () => {
  const prefix = ctlConcrete({ name: 'ctl', args: '{"command":"session list","summary":"rev' })
  assert.notEqual(prefix.name, 'ctl')
  const malformed = `{"command":"session list","summary":"review" ${'z'.repeat(350)}`
  assert.deepEqual(ctlConcrete({ name: 'ctl', args: malformed }), { name: 'ctl', args: malformed })
})

test('block scalar lines are string text, not keys or comments', () => {
  const code = 'import os\n# not a comment\nkey: not a key\n\n  indented: still code'
  const text = dumpToolYaml({ args: { code, after: 1 } }, -1)
  assert.equal(tokenizeYaml(text).map(token => token.text).join(''), text)
  const tokens = tokenizeYaml(text)
  const inBlock = tokens.filter(token => token.kind === 'string').map(token => token.text).join('')
  for (const line of code.split('\n').filter(Boolean)) assert.ok(inBlock.includes(line), line)
  // The sibling key after the block is a key again.
  assert.ok(kinds(text).includes('property:after'), JSON.stringify(kinds(text)))
  assert.ok(!kinds(text).some(kind => kind.startsWith('comment:')))
  // A block in a sequence item ends at the item's next key.
  const sequence = '- run: |-\n    echo a\n    # b\n  name: build\n'
  assert.deepEqual(kinds(sequence), ['property:run', 'keyword:|-', 'string:    echo a\n    # b\n', 'property:name', 'string:build'])
  assert.deepEqual(kinds('a: 1 # note\n# whole line\n'), ['property:a', 'number:1', 'comment:# note', 'comment:# whole line'])
  // A long run of spaces without a separating colon is a plain scalar, not a key.
  const spaced = dumpToolYaml(['x' + ' '.repeat(2000) + 'y'], -1)
  assert.equal(tokenizeYaml(spaced).map(token => token.text).join(''), spaced)
  assert.ok(!kinds(spaced).some(kind => kind.startsWith('property:')))
  assert.deepEqual(kinds('key   : value'), ['property:key', 'string:value'])
})

test('block and flow argument YAML tokenize to their exact text', () => {
  const value = { rows: [{ id: 1, name: 'first row', tags: ['a', 'b'], note: 'multi\nline' }, { id: 2, name: "it's #2", tags: [], note: null }] }
  // Block YAML of the ToolScript input, and the flow line of an ordinary argument.
  for (const text of [dumpToolYaml({ args: value }, -1), dumpToolYaml({ action: 'import', ...value }, 'arguments')]) {
    assert.equal(tokenizeYaml(text).map(token => token.text).join(''), text)
  }
  assert.deepEqual(kinds(dumpToolYaml({ action: 'import', ...value }, 'arguments')).filter(kind => kind.startsWith('property:')),
    ['property:action', 'property:rows', 'property:id', 'property:name', 'property:tags', 'property:note', 'property:id', 'property:name', 'property:tags', 'property:note'])
})
