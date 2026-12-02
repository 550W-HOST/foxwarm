import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

// The download URLs are deployment-relative: a page under /bot/ gives /bot/api and /bot/download.
globalThis.window = { location: { pathname: '/bot/', origin: 'http://host.test', href: 'http://host.test/bot/' } }
const bundle = await build({ entryPoints: [new URL('../src/components/sendFileDownload.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
const { getSendFileDownload } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const call = args => ({ id: 'c', name: 'send_file', args })
const result = response => ({ name: 'send_file', tool_use_id: 'c', response })
const path = value => `/bot/download?${new URLSearchParams({ path: value })}`

test('a hosted send without a location has no download action', () => {
  // External channels without master: delivery outcomes, no receipt and no fullPath.
  for (const filePath of ['export.png', '/work/export.png'])
    assert.equal(getSendFileDownload(call({ filePath, channelTargetId: 'fixture:room' }), result({ delivered: ['fixture:room'] })), null)
  assert.equal(getSendFileDownload(call({ filePath: '/work/a.txt' }), result({ delivered: ['telegram:1'], skipped: [{ channelTargetId: 'webui:x', reason: 'send-only' }] })), null)
})

test('a receipt or fullPath names the location', () => {
  const location = { kind: 'agent', agent: 'main', path: '.temp/sent-files/webui/report.pdf' }
  const stored = { version: 2, deliveryId: 'd', targetKind: 'session', targetId: 's', fileName: 'report.pdf', mimeType: 'application/pdf', sizeBytes: 3, location, sourceNodeId: 'fixture/target' }
  assert.deepEqual(getSendFileDownload(call({ filePath: 'report.pdf' }), result({ fileDelivery: stored, delivered: ['webui:s'] })),
    { url: `/bot/api/agents/main/files?${new URLSearchParams({ path: location.path, filename: 'report.pdf' })}`, fileName: 'report.pdf', agentFile: true })
  // Structured file-mode result (2026-11-20 on).
  assert.deepEqual(getSendFileDownload(call({ filePath: 'a.txt' }), result({ fullPath: '/data/agents/main/a.txt', delivered: ['webui:s'] })), { url: path('/data/agents/main/a.txt'), fileName: 'a.txt' })
  // Text result with fullPath (2026-04-17 to 2026-11-20), including a remote Node's Main cache.
  assert.deepEqual(getSendFileDownload(call({ filePath: 'b.txt', node: 'two' }), result({ output: 'Delivered: 1', fullPath: '/cache/b.txt' })), { url: path('/cache/b.txt'), fileName: 'b.txt' })
})

test('old records still download the Main file they name', () => {
  // Before fullPath: a WebUI target's link.
  assert.deepEqual(getSendFileDownload(call({ filePath: 'notes.md', channelTargetId: 'webui:s' }), result({ output: 'File `notes.md` is ready to download for WebUI target `webui:s`.', webuiDownload: { url: 'download?path=%2Fhome%2Fbot%2Fagents%2Fmain%2Fnotes.md', fileName: 'notes.md' } })),
    { url: path('/home/bot/agents/main/notes.md'), fileName: 'notes.md' })
  // Before fullPath: a text result whose call named an absolute Main path.
  for (const node of [undefined, 'master'])
    assert.deepEqual(getSendFileDownload(call({ filePath: '/srv/report.pdf', node }), result('File `report.pdf` sent to channel target `telegram:1`')), { url: path('/srv/report.pdf'), fileName: 'report.pdf' })
  assert.deepEqual(getSendFileDownload(call({ filePath: 'C:\\work\\a.txt' }), result({ output: 'Delivered: 1' })), { url: path('C:\\work\\a.txt'), fileName: 'a.txt' })
})

test('old records that never named a servable file, and failures, have no action', () => {
  // A relative path, or a path on another Node, isn't a Main file the path route can serve.
  assert.equal(getSendFileDownload(call({ filePath: 'report.pdf' }), result({ output: 'Delivered: 1' })), null)
  assert.equal(getSendFileDownload(call({ filePath: '/work/report.pdf', node: 'two' }), result({ output: 'Delivered: 1' })), null)
  assert.equal(getSendFileDownload(call({ filePath: '/srv/report.pdf' }), result({ error: 'Session `s` has no attached channels.' })), null)
  assert.equal(getSendFileDownload(call({ filePath: '/srv/report.pdf' }), { name: 'read', tool_use_id: 'c', response: { fullPath: '/srv/report.pdf' } }), null)
})
