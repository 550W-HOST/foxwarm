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

test('Code roots without master folders mark a runtime whose Code serves only Nodes', async () => {
  const { codeRootsHaveMaster } = await loadTypeScriptModule('../src/vscodeWeb.ts')
  assert.equal(codeRootsHaveMaster({ version: 1, roots: {}, configFiles: null }), false)
  assert.equal(codeRootsHaveMaster({ version: 1, roots: { app: { nodeId: 'master', path: '/app' }, data: { nodeId: 'master', path: '/data' } }, configFiles: null }), true)
  assert.equal(codeRootsHaveMaster({}), true)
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
