import test from 'node:test'
import assert from 'node:assert/strict'
import yaml from 'js-yaml'
import { formatToolArguments, formatToolResponsePayload, formatToolScriptExecutionResponse } from './toolResponseFormatting'
import fixtures from './toolResponseFormatting.fixtures.json'

// The same golden file runs against the C# formatter (ToolResponseFormattingParityTests).
test('golden tool response texts', () => {
  for (const { name, value, text } of fixtures.payload) {
    assert.equal(formatToolResponsePayload(value), text, name)
  }
  for (const { name, value, text } of fixtures.toolScript) {
    const native = JSON.stringify(value)
    assert.equal(formatToolScriptExecutionResponse(value), text, name)
    assert.equal(JSON.stringify(value), native, `${name} (value unchanged)`)
  }
})

test('golden tool argument texts', () => {
  for (const { name, value, text, line } of fixtures.arguments) {
    assert.equal(formatToolArguments(value), text, name)
    assert.equal(formatToolArguments(value, { singleLine: true }), line, `${name} (one line)`)
  }
})

test('one-line argument text is js-yaml flowLevel 1 and breaks lines only between arguments', () => {
  for (const { name, value } of [...fixtures.payload, ...fixtures.arguments]) {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length < 2) continue
    const line = formatToolArguments(value, { singleLine: true })
    // js-yaml 4.3 dropped YAML 1.1 underscore integers from its resolver and no longer quotes
    // values such as "1_000"; the formatter pins the js-yaml 4.1.1 scalar styles checked by the
    // golden fixtures. This assertion checks only js-yaml's flowLevel 1 layout.
    const layoutOnly = (text: string) => text.replace(/'([^']*)'/g, '$1')
    assert.equal(layoutOnly(line), layoutOnly(yaml.dump(value, { flowLevel: 1, lineWidth: -1, noRefs: true, sortKeys: false }).slice(0, -1)), name)
    assert.equal(line.split('\n').length, Object.keys(value).length, name)
  }
})
