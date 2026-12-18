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
    assert.equal(line, yaml.dump(value, { flowLevel: 1, lineWidth: -1, noRefs: true, sortKeys: false }).slice(0, -1), name)
    assert.equal(line.split('\n').length, Object.keys(value).length, name)
  }
})
