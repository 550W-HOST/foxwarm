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
  const sessions = [unset, { id: 'w', currentNode: 'box' }]
  assert.deepEqual(filterArchitectureSessions(sessions, 'all', 'master', { masterOffered: false }).map(item => item.id), [])
  assert.deepEqual(filterArchitectureSessions(sessions, 'all', 'master', { masterOffered: true }).map(item => item.id), ['main'])
  assert.deepEqual(filterArchitectureSessions(sessions, 'all', '', { nodeId: 'master' }).map(item => item.id), ['main'])
})

test('a running tool places a Session only on a real Node', async () => {
  const { getSessionPlacementNodeId, getToolPlacementNodeId } = await loadTypeScriptModule('../src/sessionNode.ts')
  const running = (currentNode, executionNode) => ({ currentNode, runtimeState: { tool: { name: 'tool', executionNode } } })
  // Without master: an inline builtin or MCP call reports master, an Agent-folder read @agent.
  assert.equal(getSessionPlacementNodeId(running(null, 'master'), false), null)
  assert.equal(getSessionPlacementNodeId(running('box', 'master'), false), 'box')
  assert.equal(getSessionPlacementNodeId(running(null, '@agent'), false), null)
  assert.equal(getSessionPlacementNodeId(running('box', '@agent'), false), 'box')
  assert.equal(getToolPlacementNodeId(running(null, 'master'), false), null)
  // A real remote tool still wins over the Session's own Node.
  assert.equal(getSessionPlacementNodeId(running('box', 'gpu'), false), 'gpu')
  assert.equal(getToolPlacementNodeId(running('box', 'gpu'), false), 'gpu')
  // File mode and an unknown capability: a master tool is on master, as before.
  assert.equal(getSessionPlacementNodeId(running('box', 'master'), true), 'master')
  assert.equal(getSessionPlacementNodeId(running('box', 'master'), null), 'master')
  assert.equal(getSessionPlacementNodeId(running(null, '@agent'), true), 'master')
  const { filterArchitectureSessions } = await loadTypeScriptModule('../src/architectureOperations.ts')
  assert.deepEqual(filterArchitectureSessions([{ id: 'w', ...running('box', 'master') }], 'all', '', { nodeId: 'box', masterOffered: false }).map(item => item.id), ['w'])
})

test('New session starts on the Agent default, then the read installation default, then the resolved Node', async () => {
  const { agentStartLocation } = await loadTypeScriptModule('../src/agentCreation.ts')
  // Before the directory answers, the registry's resolved Node stands in for the installation default.
  assert.deepEqual(agentStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'box' }, undefined, false), { node: 'box', cwd: '/w' })
  assert.deepEqual(agentStartLocation({ id: 'a', startingNode: 'box' }, undefined, false), { node: 'box', cwd: null })
  // Once read, the live installation default decides, even against an older registry row.
  assert.deepEqual(agentStartLocation({ id: 'a', defaultCwd: '/w', startingNode: null }, 'box', false), { node: 'box', cwd: '/w' })
  assert.deepEqual(agentStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'box' }, null, false), { node: null, cwd: null })
  assert.equal(agentStartLocation({ id: 'a', startingNode: 'box' }, null, false), null)
  // The Agent's own default comes first.
  assert.deepEqual(agentStartLocation({ id: 'a', defaultNode: 'gpu', startingNode: 'box' }, 'box', false), { node: 'gpu', cwd: null })
  // Master is no Node only when master is confirmed absent; file mode and unknown keep master.
  assert.deepEqual(agentStartLocation({ id: 'a', defaultNode: 'master', defaultCwd: '/w', startingNode: null }, undefined, false), { node: null, cwd: null })
  assert.deepEqual(agentStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'master' }, null, true), { node: 'master', cwd: '/w' })
  assert.deepEqual(agentStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'master' }, undefined, null), { node: 'master', cwd: '/w' })
  assert.equal(agentStartLocation({ id: 'a', startingNode: null }, undefined, false), null)
})

test("A child in its parent's Agent starts on the parent's Node, with the Agent directory only on its default Node", async () => {
  const { childStartLocation } = await loadTypeScriptModule('../src/agentCreation.ts')
  // The parent moved off the Agent's default Node: the Agent directory doesn't apply there.
  assert.deepEqual(childStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'master' }, 'fixture/svc', null, true), { node: 'fixture/svc', cwd: null })
  assert.deepEqual(childStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'master' }, 'master', null, true), { node: 'master', cwd: '/w' })
  // A parent without a Node is on master where there is one.
  assert.deepEqual(childStartLocation({ id: 'a', defaultCwd: '/w', startingNode: 'master' }, null, null, true), { node: 'master', cwd: '/w' })
  assert.deepEqual(childStartLocation({ id: 'a', defaultNode: 'gpu', defaultCwd: '/w', startingNode: 'gpu' }, 'gpu', null, false), { node: 'gpu', cwd: '/w' })
  // Hosted: a remote parent Node keeps the field available even without an Agent default.
  assert.deepEqual(childStartLocation({ id: 'a', startingNode: null }, 'box', null, false), { node: 'box', cwd: null })
  // A hosted parent without a Node (internal master) passes that on, even when the Agent has since
  // got a default Node and directory: the child starts without a Node and gets no directory.
  assert.deepEqual(childStartLocation({ id: 'a', defaultNode: 'sandbox/svc', defaultCwd: '/srv/project', startingNode: 'sandbox/svc' }, null, 'sandbox/svc', false), { node: null, cwd: null })
  assert.deepEqual(childStartLocation({ id: 'a', startingNode: null }, null, null, false), { node: null, cwd: null })
})
