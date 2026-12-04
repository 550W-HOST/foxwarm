import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const sourcePath = new URL('../src/nodeTargets.ts', import.meta.url).pathname
const bundle = await build({ entryPoints: [sourcePath], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { defaultNodeTarget, parseWebUiNodeTargets, parseAgentDefaultNode, getNodeTargetAvailability, formatNodeTargetLabel, describeExecutionNodeProblem } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
)

test('connected protocol-incompatible Nodes remain visible but unavailable to launch surfaces', () => {
  const nodes = parseWebUiNodeTargets({ nodes: [{
    id: 'old-node', type: 'cli-node', displayName: 'Old Node', online: true,
    services: { 'vscode-fs': 1, 'vscode-pty': 1 },
    protocolCompatibility: {
      status: 'upgrade-required', client: { min: 3, max: 3 }, master: { min: 1, max: 2 }, legacyClient: false,
    },
  }] })
  const oldNode = nodes.find(node => node.id === 'old-node')
  assert.ok(oldNode)
  assert.equal(oldNode.online, true)
  assert.equal(oldNode.protocolStatus, 'upgrade-required')
  assert.deepEqual(getNodeTargetAvailability(oldNode, 'vscode-fs'), { available: false, reason: 'upgrade required' })
  assert.match(formatNodeTargetLabel(oldNode, 'vscode-pty'), /Old Node \(old-node\) · upgrade required/)
})

test('negotiated legacy v1 remains a ready launch target', () => {
  const node = parseWebUiNodeTargets({ nodes: [{
    id: 'legacy-ready', online: true, services: { 'vscode-fs': 1, 'vscode-pty': 1 },
    protocolCompatibility: {
      status: 'compatible', client: { min: 1, max: 1 }, master: { min: 1, max: 2 }, legacyClient: true, negotiated: 1,
    },
  }] }).find(item => item.id === 'legacy-ready')
  assert.ok(node)
  assert.equal(node.protocolStatus, 'compatible')
  assert.deepEqual(getNodeTargetAvailability(node, 'vscode-fs'), { available: true })
  assert.match(formatNodeTargetLabel(node, 'vscode-pty'), /legacy-ready · online/)
})

test('offline incompatible status remains distinct from connected quarantine', () => {
  const node = parseWebUiNodeTargets({ nodes: [{
    id: 'offline-old', online: false, services: {},
    protocolCompatibility: { status: 'upgrade-required', client: { min: 3, max: 3 }, master: { min: 1, max: 2 } },
  }] }).find(item => item.id === 'offline-old')
  assert.ok(node)
  assert.deepEqual(getNodeTargetAvailability(node, 'vscode-fs'), { available: false, reason: 'offline · upgrade required' })
})
test('an explicit Main descriptor preserves implemented services without inventing PTY', () => {
  const master = parseWebUiNodeTargets({ nodes: [{ id: 'master', type: 'master', displayName: 'master', online: true, services: { 'vscode-fs': 1, 'vscode-git': 2 } }] })[0]
  assert.deepEqual(getNodeTargetAvailability(master, 'vscode-fs'), { available: true })
  assert.deepEqual(getNodeTargetAvailability(master, 'vscode-pty'), { available: false, reason: 'terminal unavailable' })
  assert.match(formatNodeTargetLabel(master, 'vscode-pty'), /terminal unavailable/)
})

test('legacy Source responses without a master descriptor retain their existing local services', () => {
  const master = parseWebUiNodeTargets({ nodes: [] })[0]
  assert.equal(master.id, 'master')
  assert.deepEqual(getNodeTargetAvailability(master, 'vscode-fs'), { available: true })
  assert.deepEqual(getNodeTargetAvailability(master, 'vscode-pty'), { available: true })
})

test('a runtime without a master Node does not get a legacy local target', () => {
  assert.deepEqual(parseWebUiNodeTargets({ masterNode: false, nodes: [] }), [])
})

test('generic provider Nodes retain canonical IDs and status without inventing Code or terminal support', () => {
  const node = parseWebUiNodeTargets({ nodes: [{ id: 'external:linux', displayName: 'Build machine', online: true, availability: 'ready', services: {} }] }).find(item => item.id === 'external:linux')
  assert.ok(node)
  assert.equal(node.availability, 'ready')
  assert.deepEqual(getNodeTargetAvailability(node, 'vscode-fs'), { available: false, reason: 'filesystem unavailable' })
  assert.deepEqual(getNodeTargetAvailability(node, 'vscode-pty'), { available: false, reason: 'terminal unavailable' })
})

test('qualified executable identities survive the real directory parser at the Core bound', () => {
  const maximum = 'p'.repeat(64) + '/' + 'n'.repeat(128)
  const nodes = parseWebUiNodeTargets({ nodes: [
    { id: 'external/target', online: true, availability: 'ready', services: {} },
    { id: maximum, online: false, availability: 'offline', services: {} },
    { id: maximum + 'n', online: true },
    { id: 'external/target/extra', online: true },
  ] })
  assert.deepEqual(nodes.map(node => node.id), ['master', 'external/target', maximum])
  assert.deepEqual(getNodeTargetAvailability(nodes[1], 'vscode-fs'), { available: false, reason: 'filesystem unavailable' })
  assert.deepEqual(getNodeTargetAvailability(nodes[1], 'vscode-pty'), { available: false, reason: 'terminal unavailable' })
  assert.equal(nodes[2].availability, 'offline')
})

test('the installation Agent default Node is read beside the directory', () => {
  assert.equal(parseAgentDefaultNode({ nodes: [], agentDefaultNode: 'example-node' }), 'example-node')
  assert.equal(parseAgentDefaultNode({ nodes: [] }), null)
  assert.equal(parseAgentDefaultNode({ agentDefaultNode: 'bad node' }), null)
})

test('execution Node status names offline, incompatible and missing placements', () => {
  const nodes = parseWebUiNodeTargets({ nodes: [
    { id: 'ready-node', online: true },
    { id: 'offline-node', online: false },
    { id: 'old-node', online: true, protocolCompatibility: { status: 'upgrade-required', client: {}, master: {} } },
    { id: 'provider/stopped', online: false, availability: 'offline' },
  ] })
  assert.equal(describeExecutionNodeProblem(nodes, 'master'), null)
  assert.equal(describeExecutionNodeProblem(nodes, 'ready-node'), null)
  assert.equal(describeExecutionNodeProblem(nodes, 'offline-node'), 'Offline')
  assert.equal(describeExecutionNodeProblem(nodes, 'provider/stopped'), 'Offline')
  assert.equal(describeExecutionNodeProblem(nodes, 'old-node'), 'Update required')
  assert.equal(describeExecutionNodeProblem(nodes, 'removed-node'), 'Unavailable')
})

test('launchers start from the Session Node, then master, then the first Node offering the service', () => {
  const node = (id, services) => ({ id, type: 'fixture', displayName: id, online: true, availability: 'ready', services })
  const nodes = [node('fs/only', { 'vscode-fs': 1 }), node('sandbox/svc', { 'vscode-fs': 1, 'vscode-pty': 1 })]
  assert.equal(defaultNodeTarget(nodes, 'chosen', 'vscode-pty'), 'chosen')
  assert.equal(defaultNodeTarget([node('master', { 'vscode-pty': 1 }), ...nodes], null, 'vscode-pty'), 'master')
  assert.equal(defaultNodeTarget(nodes, null, 'vscode-pty'), 'sandbox/svc')
})
