import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({
    entryPoints: [new URL(relativePath, import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
  })
  const source = result.outputFiles[0].text
  return import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
}

globalThis.window = { location: { pathname: "/" } }

const { defaultNodeTarget, parseWebUiNodeTargets } = await loadTypeScriptModule('../src/nodeTargets.ts')

test('a runtime without a master Node does not get a legacy local target', () => {
  assert.deepEqual(parseWebUiNodeTargets({ masterNode: false, nodes: [] }), [])
})

test('launchers start from the Session Node, then master, then the first Node offering the service', () => {
  const node = (id, services) => ({ id, type: 'fixture', displayName: id, online: true, availability: 'ready', services })
  const nodes = [node('fs/only', { 'vscode-fs': 1 }), node('sandbox/svc', { 'vscode-fs': 1, 'vscode-pty': 1 })]
  assert.equal(defaultNodeTarget(nodes, 'chosen', 'vscode-pty'), 'chosen')
  assert.equal(defaultNodeTarget([node('master', { 'vscode-pty': 1 }), ...nodes], null, 'vscode-pty'), 'master')
  assert.equal(defaultNodeTarget(nodes, null, 'vscode-pty'), 'sandbox/svc')
})

test('without master and without a Node that can host a terminal there is no default, never master', async () => {
  const { nodeMayOffer } = await loadTypeScriptModule('../src/nodeTargets.ts')
  const node = (id, services, online = true) => ({ id, type: 'fixture', displayName: id, online, availability: online ? 'ready' : 'offline', services })
  assert.equal(defaultNodeTarget([], null, 'vscode-pty'), null)
  assert.equal(defaultNodeTarget([node('fs/only', { 'vscode-fs': 1 })], null, 'vscode-pty'), null)
  // An offline Node is still the default: its own offline status explains why it can't open yet.
  assert.equal(defaultNodeTarget([node('fs/only', { 'vscode-fs': 1 }), node('sandbox/down', {}, false)], null, 'vscode-pty'), 'sandbox/down')
  assert.equal(nodeMayOffer(node('sandbox/down', {}, false), 'vscode-pty'), true)
  assert.equal(nodeMayOffer(node('fs/only', { 'vscode-fs': 1 }), 'vscode-pty'), false)
  assert.equal(nodeMayOffer({ id: 'x', displayName: 'x', online: false, services: {}, pending: true }, 'vscode-pty'), false)
})

test('master comes from the directory capability and stays unknown until it answers', async () => {
  const { directoryOffersMaster, masterNodeOffered, nodeTargetAllowed, recordDirectoryMasterNode, setMasterNodeOffered } = await loadTypeScriptModule('../src/masterNode.ts')
  assert.equal(directoryOffersMaster({ masterNode: false, nodes: [] }), false)
  assert.equal(directoryOffersMaster({ masterNode: true, nodes: [] }), true)
  // Directories that predate the field come from runtimes with master.
  assert.equal(directoryOffersMaster({ nodes: [] }), true)
  setMasterNodeOffered(null)
  // Unknown never allows master, but allows every Node.
  assert.equal(nodeTargetAllowed('master'), false)
  assert.equal(nodeTargetAllowed('sandbox/svc'), true)
  recordDirectoryMasterNode({ masterNode: true })
  assert.equal(masterNodeOffered(), true)
  assert.equal(nodeTargetAllowed('master'), true)
  assert.equal(nodeTargetAllowed('master', false), false)
})

test('a recorded placement without a Node leaves later reply links plain', async () => {
  const { computeLinkBases, linkBaseAfter } = await loadTypeScriptModule('../src/codeFileLinks.ts')
  const response = meta => ({ tool_use_id: 'x', name: 'x', response: {}, __meta: meta })
  assert.equal(linkBaseAfter(response({ placementAfter: {} })), null)
  assert.deepEqual(linkBaseAfter(response({ target: { source: 'node', node: 'n1' }, placementAfter: {} })), { nodeId: 'n1' })
  const call = meta => ({ role: 'tool', parts: [{ functionResponse: response(meta) }] })
  const reply = { role: 'model', parts: [{ text: '[a](/a.txt)' }] }
  const bases = computeLinkBases([call({ placementAfter: { node: 'n1', cwd: '/w' } }), call({ placementAfter: {} }), reply])
  assert.equal(bases.get(reply), '')
})

test('reply links on master stay plain unless master is known to be offered', async () => {
  const { resolveFileLink } = await loadTypeScriptModule('../src/codeFileLinks.ts')
  const base = { nodeId: 'master', cwd: '/w' }
  assert.equal(resolveFileLink('/notes.txt', base, false), null)
  assert.equal(resolveFileLink('/notes.txt', base, null), null)
  assert.equal(resolveFileLink('/notes.txt', base, true)?.nodeId, 'master')
  assert.equal(resolveFileLink('/notes.txt', { nodeId: 'sandbox/svc' }, false)?.nodeId, 'sandbox/svc')
  // Not a file link at all: ordinary rendering.
  assert.equal(resolveFileLink('https://example.com/', base, false), undefined)
})

test('Agent paths are not served by a synthetic Code Node', async () => {
  const { linkBaseAfter } = await loadTypeScriptModule('../src/codeFileLinks.ts')
  const response = meta => ({ tool_use_id: 'x', name: 'x', response: {}, __meta: meta })
  assert.equal(linkBaseAfter(response({ resolvedPaths: [{ raw: 'docs/a.md', resolved: '$fw_agentdir/docs/a.md', nodeId: '@agent' }] })), undefined)
  assert.deepEqual(linkBaseAfter(response({ target: { source: 'node', node: '@agent' }, placementAfter: { node: 'n1', cwd: '/w' } })), { nodeId: 'n1', cwd: '/w' })
  assert.equal(linkBaseAfter(response({ target: { source: 'node', node: '@agent' } })), undefined)
})

test('a Session without a Node only offers directory launch targets', async () => {
  const { orderNodeLaunchTargets } = await loadTypeScriptModule('../src/nodeLaunch.ts')
  assert.deepEqual(orderNodeLaunchTargets([{ id: 'gpu', displayName: 'gpu', online: true, services: {} }], null).map(item => item.id), ['gpu'])
})

test('the Sessions view places a Session without a Node on no Node only when master is absent', async () => {
  const { filterArchitectureSessions, getArchitectureSessionNodeId } = await loadTypeScriptModule('../src/architectureOperations.ts')
  const unset = { id: 'main', currentNode: null }
  assert.equal(getArchitectureSessionNodeId(unset, false), null)
  // File mode, and a runtime whose capability isn't known yet: the absent Node is master.
  assert.equal(getArchitectureSessionNodeId(unset, true), 'master')
  assert.equal(getArchitectureSessionNodeId(unset, null), 'master')
  assert.equal(getArchitectureSessionNodeId({ id: 'w', currentNode: 'box' }, false), 'box')
  assert.equal(getArchitectureSessionNodeId({ id: 'w', currentNode: null, runtimeState: { tool: { executionNode: 'gpu' } } }, false), 'gpu')
  const sessions = [unset, { id: 'w', currentNode: 'box' }]
  assert.deepEqual(filterArchitectureSessions(sessions, 'all', 'master', { masterOffered: false }).map(item => item.id), [])
  assert.deepEqual(filterArchitectureSessions(sessions, 'all', 'master', { masterOffered: true }).map(item => item.id), ['main'])
  assert.deepEqual(filterArchitectureSessions(sessions, 'all', '', { nodeId: 'master' }).map(item => item.id), ['main'])
})

test('a new Session the runtime starts without a Node shows no start Node', async () => {
  const { agentStartLocation } = await loadTypeScriptModule('../src/agentCreation.ts')
  assert.deepEqual(agentStartLocation({ id: 'a', defaultCwd: '/w', startingNode: null }), { node: null, cwd: null })
  assert.deepEqual(agentStartLocation({ id: 'a', defaultNode: 'gone', startingNode: null }), { node: null, cwd: null })
  assert.deepEqual(agentStartLocation({ id: 'a', defaultNode: 'box', defaultCwd: '/w', startingNode: 'box' }), { node: 'box', cwd: '/w' })
  // File mode: no default Node starts on master.
  assert.deepEqual(agentStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'master' }), { node: 'master', cwd: '/w' })
  assert.equal(agentStartLocation({ id: 'a', startingNode: null }), null)
})
