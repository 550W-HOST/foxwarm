import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const sourcePath = new URL('../src/nodeLaunch.ts', import.meta.url).pathname
const bundle = await build({ entryPoints: [sourcePath], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { nodeLaunchDefaultPath, orderNodeLaunchTargets, filterNodeLaunchTargets, nodeLaunchTitle, navLabelsFit } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
)

const node = (id, extra = {}) => ({ id, displayName: id, online: true, services: { 'vscode-fs': 1, 'vscode-pty': 1 }, ...extra })

test('a launch opens at the Session cwd on its own Node and at / elsewhere', () => {
  assert.equal(nodeLaunchDefaultPath('gpu', { nodeId: 'gpu', cwd: '/work/repo' }), '/work/repo')
  assert.equal(nodeLaunchDefaultPath('master', { nodeId: 'gpu', cwd: '/work/repo' }), '/')
  assert.equal(nodeLaunchDefaultPath('master', { cwd: '/srv' }), '/srv', 'no Node means master')
  assert.equal(nodeLaunchDefaultPath('master', { nodeId: 'master', cwd: '  ' }), '/')
  assert.equal(nodeLaunchDefaultPath('master', null), '/')
})

test('the current Session Node comes first and stays listed when missing from the directory', () => {
  const nodes = [node('master'), node('alpha'), node('gpu')]
  assert.deepEqual(orderNodeLaunchTargets(nodes, 'gpu').map(item => item.id), ['gpu', 'master', 'alpha'])
  assert.deepEqual(orderNodeLaunchTargets(nodes, null).map(item => item.id), ['master', 'alpha', 'gpu'])
  assert.deepEqual(orderNodeLaunchTargets([node('gpu')], null).map(item => item.id), ['gpu'])
  const missing = orderNodeLaunchTargets(nodes, 'gone')
  assert.equal(missing[0].id, 'gone')
  assert.equal(missing[0].unavailable, true)
  assert.equal(missing.length, 4)
})

test('before the first directory load settles, a missing current Node is loading rather than unavailable', () => {
  const [pending] = orderNodeLaunchTargets([node('master')], 'gpu', false)
  assert.deepEqual([pending.id, pending.pending, pending.unavailable], ['gpu', true, undefined])
  assert.equal(nodeLaunchTitle(pending, 'terminal', '/'), 'New terminal in / — Loading…')
  assert.equal(nodeLaunchTitle(pending, 'code', '/'), 'Open Code in / — Loading…')
  assert.equal(orderNodeLaunchTargets([node('master'), node('gpu')], 'gpu', false)[0].pending, undefined, 'a listed Node keeps its own data')
  assert.equal(orderNodeLaunchTargets([node('master')], 'gpu', true)[0].unavailable, true)
})

test('the filter matches Node IDs and display names without case', () => {
  const nodes = [node('master'), node('gpu-1', { displayName: 'Training box' })]
  assert.deepEqual(filterNodeLaunchTargets(nodes, 'TRAIN').map(item => item.id), ['gpu-1'])
  assert.deepEqual(filterNodeLaunchTargets(nodes, 'gpu').map(item => item.id), ['gpu-1'])
  assert.deepEqual(filterNodeLaunchTargets(nodes, '  ').map(item => item.id), ['master', 'gpu-1'])
})

test('launch tooltips name the path and add the reason when unavailable', () => {
  assert.equal(nodeLaunchTitle(node('master'), 'code', '/srv'), 'Open Code in /srv')
  assert.equal(nodeLaunchTitle(node('master'), 'terminal', '/srv'), 'New terminal in /srv')
  assert.equal(nodeLaunchTitle(node('far', { online: false }), 'terminal', '/'), 'New terminal in / — offline')
})

test('navigation labels show only when every button fits', () => {
  assert.equal(navLabelsFit(400, [80, 70, 75, 75], 4), true)
  assert.equal(navLabelsFit(311, [80, 70, 75, 75], 4), false, 'one pixel short hides every label')
  assert.equal(navLabelsFit(312, [80, 70, 75, 75], 4), true)
  assert.equal(navLabelsFit(400, [80.2, 70, 75, 75], 4), true, 'fractional widths round up')
  assert.equal(navLabelsFit(0, [10], 4), false, 'an unmeasured row shows icons')
  assert.equal(navLabelsFit(400, [80, 0], 4), false, 'an unmeasured button shows icons')
  assert.equal(navLabelsFit(400, [], 4), false)
})
