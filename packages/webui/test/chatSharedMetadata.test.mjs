import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-chat-shared-test-'))
const bundledPath = path.join(tempDir, 'chatShared.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/components/chatShared.tsx')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const {
  formatStructuredSystemText,
  isHeavySystemTextLine,
  isCollapsibleSystemText,
  isLightweightStructuredSystem,
  isSystemLikeText,
  getSystemMessagePreviewDescriptor,
} = await import(pathToFileURL(bundledPath).href)

test('new and persisted external-input headers are heavy system cards, not direct-user metadata', () => {
  for (const header of ['<foxwarm-system kind="external-input">', '<foxwarm-system kind="external-input" />']) {
    assert.equal(isLightweightStructuredSystem(header), false)
    assert.equal(isHeavySystemTextLine(header), true)
    assert.equal(isCollapsibleSystemText(header), true)
    assert.deepEqual(getSystemMessagePreviewDescriptor({ role: 'user', parts: [{ system: header }, { text: 'external body' }] }), {
      kind: 'external-input', source: 'foxwarm-system', previewPrefix: '',
    })
  }
  const webhook = (header) => getSystemMessagePreviewDescriptor({ role: 'user', parts: [{ system: header }, { text: '{}' }, { system: '</foxwarm-system>' }] })
  assert.equal(webhook('<foxwarm-system kind="external-input" webhook="github-ci" event="workflow_run" deliveryId="d-1">').previewPrefix, 'github-ci · workflow_run: ')
  assert.equal(webhook('<foxwarm-system kind="external-input" webhook="alerts">').previewPrefix, 'alerts: ')
  assert.equal(webhook('<foxwarm-system kind="external-input" webhook=" " event="push">').previewPrefix, '')
  assert.equal(webhook('<foxwarm-system kind="external-input" externalId="peer" contextId="c">').previewPrefix, '')
  for (const kind of ['time', 'session', 'channel-mode', 'question-answer']) {
    assert.equal(isLightweightStructuredSystem(`<foxwarm-system kind="${kind}" />`), true)
  }
})

test('legacy system prefixes remain supported', () => {
  assert.equal(isSystemLikeText('[SYSTEM: current time = now]'), true)
  assert.equal(isSystemLikeText('[FROM: telegram:chat]'), true)
  assert.equal(isHeavySystemTextLine('[SYSTEM: snapshot]'), true)
  assert.equal(isCollapsibleSystemText('[SYSTEM: snapshot]\nfull system prompt body'), true)
  assert.equal(formatStructuredSystemText('current session ID = demo'), '[SYSTEM: current session ID = demo]')
})
