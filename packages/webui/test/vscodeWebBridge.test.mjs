import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-vscode-bridge-test-'))
const bundledPath = path.join(tempDir, 'vscodeWeb.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/vscodeWeb.ts')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const {
  makeVscodeWebUrl,
  normalizeCodePath,
  resolveToolCodeFileTarget,
  resolveSessionCodeTarget,

} = await import(pathToFileURL(bundledPath).href)

test('new-tab file targets are encoded as startup URL parameters', () => {
  const request = resolveToolCodeFileTarget('/app/src/index.ts', 'master', '/app', { startLine: 7 })
  assert.ok(request)
  const url = makeVscodeWebUrl('/api', 'https://example.test', { nodeId: 'master', path: '/app' }, { openFile: request })
  assert.equal(url.searchParams.get('initialFolderUri'), 'foxwarm://node+master/app')
  assert.equal(url.searchParams.has('embedded'), false)
  assert.equal(url.searchParams.get('openFilePath'), '/app/src/index.ts')
  assert.equal(url.searchParams.get('openFileNodeId'), 'master')
  assert.equal(url.searchParams.get('startLine'), '7')
})

test('Windows drive paths use the same Code URI while preserving relative resolution and drive roots', () => {
  const root = resolveSessionCodeTarget('master', 'W:\\')
  assert.deepEqual(root, { nodeId: 'master', path: '/W:' })
  assert.equal(makeVscodeWebUrl('/api', 'https://example.test', root).searchParams.get('initialFolderUri'), 'foxwarm://node+master/W%3A')
  assert.equal(normalizeCodePath('/W:/'), '/W:')
  assert.deepEqual(resolveToolCodeFileTarget('sub\\file.txt', 'master', 'W:\\'), {
    kind: 'openFile', nodeId: 'master', path: '/W:/sub/file.txt',
  })
  assert.equal(normalizeCodePath('w:\\work space\\file.txt'), '/W:/work space/file.txt')
  assert.equal(normalizeCodePath('W:/../file.txt'), '/W:/file.txt')
  assert.equal(normalizeCodePath('W:relative'), null)
  assert.equal(normalizeCodePath('\\\\server\\share'), null)
  assert.deepEqual(resolveToolCodeFileTarget('sub\\file.txt', 'master', 'w:\\work'), {
    kind: 'openFile', nodeId: 'master', path: '/W:/work/sub/file.txt',
  })
  assert.deepEqual(resolveToolCodeFileTarget('w:\\file.txt', 'master', '/elsewhere'), {
    kind: 'openFile', nodeId: 'master', path: '/W:/file.txt',
  })
})

test('Provider-qualified workspace and tool targets retain their Node through encoded Code URLs', () => {
  const target = { nodeId: 'development/worker:one', path: '/workspace' }
  const url = makeVscodeWebUrl('/proxy/api', 'https://example.test', target)
  assert.equal(url.searchParams.get('initialFolderUri'), 'foxwarm://node+development%2Fworker%3Aone/workspace')
  assert.deepEqual(resolveToolCodeFileTarget('/workspace/file.ts', target.nodeId), {
    kind: 'openFile', nodeId: target.nodeId, path: '/workspace/file.ts',
  })
})

test('per-Node bridge queues initial requests and only accepts its own exact-origin frame', async () => {
  const bridgePath = path.join(tempDir, 'frame.mjs')
  await esbuild.build({ entryPoints: [path.join(webuiRoot, 'src/components/VscodeWebFrameHost.tsx')], outfile: bridgePath, bundle: true, format: 'esm', platform: 'node', target: 'node20', logLevel: 'silent' })
  const { createCodeFrame } = await import(pathToFileURL(bridgePath).href)
  globalThis.window = { location: { origin: 'https://example.test' }, setTimeout, clearTimeout }
  const frames = [createCodeFrame('/master'), createCodeFrame('/remote')]
  const sent = [[], []]
  frames.forEach((frame, index) => { frame.iframeRef.current = { contentWindow: { postMessage: (...args) => sent[index].push(args) } } })
  const pending = frames.map((frame, index) => frame.request({ kind: 'addFolder', nodeId: index ? 'remote' : 'master', path: '/project' }))
  const ready = { channel: 'foxwarm-code-bridge', version: 1, type: 'ready' }
  frames[0].receive({ origin: 'https://other.test', source: frames[0].iframeRef.current.contentWindow, data: ready }, () => {})
  frames[0].receive({ origin: window.location.origin, source: frames[1].iframeRef.current.contentWindow, data: ready }, () => {})
  assert.deepEqual(sent, [[], []])
  frames.forEach((frame, index) => {
    frame.receive({ origin: window.location.origin, source: frame.iframeRef.current.contentWindow, data: ready }, () => {})
    assert.equal(sent[index][0][0].request.nodeId, index ? 'remote' : 'master')
  })
  const cancelled = assert.rejects(pending[0], /closed/)
  frames[0].dispose()
  frames[1].receive({ origin: window.location.origin, source: frames[1].iframeRef.current.contentWindow, data: { ...ready, type: 'response', requestId: sent[1][0][0].requestId, ok: true, result: 'remote opened' } }, () => {})
  assert.equal(await pending[1], 'remote opened')
  await cancelled
  frames[1].dispose()
  const timers = new Map()
  window.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn }
  window.clearTimeout = id => timers.delete(id)
  const cold = createCodeFrame('/cold')
  const posted = []
  const source = Object.assign(new EventTarget(), { postMessage: message => posted.push(message) })
  cold.iframeRef.current = { contentWindow: source }
  const announce = () => cold.receive({ origin: window.location.origin, source, data: ready }, () => {})
  const file = { kind: 'openFile', nodeId: 'master', path: '/project/file' }
  const first = cold.request(file)
  assert.equal(timers.size, 0, 'slow module loading consumes no acknowledgement time')
  cold.onLoad()
  announce()
  announce()
  assert.deepEqual(posted.map(message => message.request), [file])
  assert.deepEqual([...timers.values()], [30_000])
  source.dispatchEvent(new Event('pagehide'))
  await assert.rejects(first, /reloaded/)
  const second = cold.request(file)
  assert.equal(posted.length, 1, 'during reload the new document has no listener yet')
  assert.equal(timers.size, 0)
  cold.onLoad()
  assert.equal(posted.length, 1, 'load still waits for the bridge')
  announce()
  assert.equal(posted.length, 2, 'only the queued request survives reload')
  assert.notEqual(posted[0].requestId, posted[1].requestId)
  for (const expire of [...timers.keys()]) expire()
  await assert.rejects(second, /did not respond/)
  timers.clear()
  cold.onLoad()
  const third = cold.request(file)
  for (const expire of [...timers.keys()]) expire()
  await assert.rejects(third, /failed to load/)
  await assert.rejects(cold.request(file), /failed to load/)
  cold.dispose()
  delete globalThis.window
})
