import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await mkdtemp(path.join(tmpdir(), 'foxwarm-setup-models-'))
const bundle = path.join(temp, 'setupModels.cjs')
await esbuild.build({ entryPoints: [path.join(root, 'src/setupModels.ts')], outfile: bundle, bundle: true, format: 'cjs', platform: 'node', target: 'node20', logLevel: 'silent' })
const { formFromPreset, defaultModelsYaml, readModelSetupForm } = await import(pathToFileURL(bundle).href)
test.after(() => rm(temp, { recursive: true, force: true }))

test('first-run YAML reads back with the preset’s first model as default', () => {
  const preset = formFromPreset('openai')
  assert.ok(preset.models.length > 0)
  const reading = readModelSetupForm(defaultModelsYaml())
  assert.equal(reading.ok, true)
  assert.equal(reading.form.defaultModel, preset.models[0].id)
})
