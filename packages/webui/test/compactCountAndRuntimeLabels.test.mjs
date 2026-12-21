// Token counts share one short form (K/M) on every page and in every language,
// and the Session inspector names runtime states and phases in the UI language.
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const webuiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outdir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-compact-count-test-'))
const source = file => JSON.stringify(path.join(webuiRoot, 'src', file))
await esbuild.build({
  stdin: {
    contents: [
      `export { setLocalePreference } from ${source('i18n/core.ts')}`,
      `export { formatCompactCount } from ${source('i18n/format.ts')}`,
      `export { formatTokenCount } from ${source('setupModels.ts')}`,
      `export { getRuntimePhaseLabel, getRuntimeStateLabel } from ${source('sessionRuntimeState.ts')}`,
    ].join('\n'),
    resolveDir: webuiRoot,
    loader: 'ts',
  },
  outfile: path.join(outdir, 'bundle.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  // setupModels.ts brings in yaml, whose CommonJS build requires Node built-ins.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'silent',
})
const i18n = await import(pathToFileURL(path.join(outdir, 'bundle.mjs')).href)

test('token counts use K/M in every language', async () => {
  await i18n.setLocalePreference('en')
  assert.deepEqual([950, 12_345, 132_000, 1_234_567].map(i18n.formatCompactCount), ['950', '12.3K', '132K', '1.2M'])
  // Model capacities use the same form; an unset value keeps its dash.
  assert.equal(i18n.formatTokenCount(200_000), '200K')
  assert.equal(i18n.formatTokenCount(0), '—')

  await i18n.setLocalePreference('zh-CN')
  assert.deepEqual([950, 9_500, 33_000, 1_234_567].map(i18n.formatCompactCount), ['950', '9.5K', '33K', '1.2M'])
  assert.equal(i18n.formatTokenCount(200_000), '200K')
})

test('the Session inspector names runtime states and phases, and shows unknown values as received', async () => {
  await i18n.setLocalePreference('en')
  assert.equal(i18n.getRuntimeStateLabel('idle'), 'Idle')
  assert.equal(i18n.getRuntimeStateLabel('llm-failed'), 'Model request failed')
  assert.deepEqual(['external-runtime', 'unknown'].map(i18n.getRuntimePhaseLabel), ['External runtime', 'Unknown'])

  await i18n.setLocalePreference('zh-CN')
  assert.deepEqual(
    ['requesting-model', 'running-tool', 'waiting', 'idle', 'llm-failed'].map(i18n.getRuntimeStateLabel),
    ['正在请求模型', '正在运行工具', '等待中', '空闲', '模型请求失败'],
  )
  assert.deepEqual(['normal-turn', 'compaction', 'external-runtime', 'unknown'].map(i18n.getRuntimePhaseLabel), ['对话轮次', '上下文压缩', '外部运行时', '未知'])
  assert.equal(i18n.getRuntimeStateLabel('some-new-state'), 'some-new-state')
  assert.equal(i18n.getRuntimePhaseLabel('managed-step'), 'managed-step')
})
