import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout,
  clearTimeout,
  addEventListener() {},
  removeEventListener() {},
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-usage-model-test-'))
const bundledPath = path.join(tempDir, 'timelineRows.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/components/timelineRows.ts')],
  outfile: bundledPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const { formatUsageModel, formatUsageModels } = await import(pathToFileURL(bundledPath).href)
test.after(() => rm(tempDir, { recursive: true, force: true }))

const response = meta => ({ role: 'model', parts: [{ text: 'reply' }], __meta: meta })

test('a response shows its recorded effort after the model', () => {
  assert.equal(formatUsageModel(response({ modelId: 'provider/model-a', effort: 'high' })), 'provider/model-a (high)')
})

test('a response without a recorded effort shows only the model', () => {
  assert.equal(formatUsageModel(response({ modelId: 'provider/model-a' })), 'provider/model-a')
  assert.equal(formatUsageModel(response({ modelId: 'provider/model-a', effort: '  ' })), 'provider/model-a')
  assert.equal(formatUsageModel(response({ effort: 'high' })), 'unavailable')
})

test('a virtual model key keeps the effort on the concrete model', () => {
  assert.equal(
    formatUsageModel(response({ virtualModelKey: 'fast', modelId: 'provider/model-b', effort: 'xhigh' })),
    'fast → provider/model-b (xhigh)',
  )
  assert.equal(formatUsageModel(response({ virtualModelKey: 'fast', modelId: 'provider/model-b' })), 'fast → provider/model-b')
})

test('a mixed group lists each distinct model and effort once', () => {
  const models = [
    response({ modelId: 'provider/model-a', effort: 'high' }),
    response({ modelId: 'provider/model-a', effort: 'high' }),
    response({ modelId: 'provider/model-a', effort: 'low' }),
    response({ modelId: 'provider/model-a' }),
    response({ virtualModelKey: 'fast', modelId: 'provider/model-b', effort: 'low' }),
  ].map(formatUsageModel)
  assert.equal(
    formatUsageModels(models),
    'provider/model-a (high) • provider/model-a (low) • provider/model-a • fast → provider/model-b (low)',
  )
})
