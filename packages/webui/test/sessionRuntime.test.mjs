import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { buildSessionCreationBody, externalContextUsage, externalCostEstimate, externalRuntimeLabel, isExternalRuntime, runtimeChoices } = await loadTypeScriptModule('../src/agentCreation.ts')

test('runtime choices list Claude Code, then configured ACP runtimes by name', () => {
  assert.deepEqual(runtimeChoices({
    claudeCode: { available: false, reason: 'missing' },
    acpRuntimes: [
      { name: 'agy', label: 'Antigravity', available: true, reason: null },
      { name: 'other', available: false, reason: 'missing launcher' },
      { label: 'nameless' },
    ],
  }), [
    { value: 'claude-code', label: 'Claude Code', available: false },
    { value: 'agy', label: 'Antigravity', available: true },
    { value: 'other', label: 'other', available: false },
  ])
  assert.deepEqual(runtimeChoices({ claudeCode: null, acpRuntimes: [] }), [])
  assert.deepEqual(runtimeChoices(null), [])
})

test('external Sessions are labelled by runtime and ACP runtime name', () => {
  assert.equal(externalRuntimeLabel({ runtime: 'acp', runtimeName: 'claude-code' }), 'Claude Code')
  assert.equal(externalRuntimeLabel({ runtime: 'acp', runtimeName: 'agy' }), 'agy')
  assert.equal(externalRuntimeLabel({ runtime: 'foxwarm' }), null)
  assert.equal(externalRuntimeLabel(undefined), null)
  assert.equal(isExternalRuntime('acp'), true)
  assert.equal(isExternalRuntime('foxwarm'), false)
})

test('the cost estimate reads the agent cost, or the cost of a run before the ACP runtime', () => {
  for (const currency of ['USD', 'EUR', 'credits']) {
    const cost = { amount: 0.25, currency }
    assert.deepEqual(externalCostEstimate({ cost }), cost)
  }
  assert.deepEqual(externalCostEstimate({ total_cost_usd: 1.25 }), { amount: 1.25, currency: 'USD' })
  assert.equal(externalCostEstimate({ cost: { amount: 3 } }), undefined)
  assert.equal(externalCostEstimate(undefined), undefined)
})

test('only a reported context pair contributes occupancy, including zero', () => {
  assert.equal(externalContextUsage({ usage: { totalTokens: 12 }, contextSize: 50 }), null)
  assert.equal(externalContextUsage({ contextUsed: 30, contextSize: 0 }), null)
  assert.equal(externalContextUsage({ contextUsed: 0, contextSize: 50 }).freeTokens, 50)
  assert.equal(externalContextUsage({ contextUsed: 60, contextSize: 50 }).freeTokens, 0)
})

test('creation sends an ACP runtime name as the runtime selection', () => {
  assert.deepEqual(buildSessionCreationBody('main', ' s ', 'agy'), { agentId: 'main', runtime: 'agy', sessionId: 's' })
  assert.deepEqual(buildSessionCreationBody('main', ''), { agentId: 'main' })
  // A working directory is sent trimmed, and only when there is one.
  assert.deepEqual(buildSessionCreationBody('main', '', 'foxwarm', undefined, ' /srv/app '), { agentId: 'main', cwd: '/srv/app' })
  assert.deepEqual(buildSessionCreationBody('main', '', 'foxwarm', undefined, '  '), { agentId: 'main' })
})
