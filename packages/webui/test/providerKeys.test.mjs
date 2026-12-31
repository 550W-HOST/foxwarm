// Which address a key belongs to, who else uses its secret, and how a new one may be stored.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await mkdtemp(path.join(tmpdir(), 'foxwarm-provider-keys-'))
const bundle = path.join(temp, 'providerKeys.cjs')
await esbuild.build({
  stdin: { contents: "export * from './src/providerKeys'; export { inspectModelsYaml } from './src/setupModels'", resolveDir: root, loader: 'ts' },
  outfile: bundle,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})
globalThis.window = { location: { pathname: '/', origin: 'http://localhost' } }
const keys = await import(pathToFileURL(bundle).href)
test.after(() => rm(temp, { recursive: true, force: true }))

const outline = (yaml) => {
  const result = keys.inspectModelsYaml(yaml)
  assert.ok(result.ok, result.error)
  return result
}
const provider = (body) => `providers:\n  relay:\n    providerType: openai-completions\n${body.split('\n').map((line) => `    ${line}`).join('\n')}\n`
const connection = (body, target = { providerKey: 'relay' }) => keys.targetConnection(outline(provider(body)), target)

test('a key moves only when the same credential would reach another address', () => {
  const saved = connection('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [m]')
  const moved = (body) => keys.credentialsMoved(connection(body), saved)
  assert.equal(moved('baseUrl: http://two.test/v1\napiKey: ${secret:a}\nmodels: [m]'), true)
  assert.equal(moved('service: kimi\napiKey: ${secret:a}\nmodels: [m]'), true)
  assert.equal(moved('baseUrl: http://two.test/v1\nextraHeaders: {Authorization: "Bearer ${secret:a}"}\nmodels: [m]'), true)
  assert.equal(moved('baseUrl: http://two.test/v1\napiKey: ${secret:b}\nmodels: [m]'), false)
  assert.equal(moved('baseUrl: http://two.test/v1\nmodels: [m]'), false)
  assert.equal(moved('baseUrl: http://one.test/v1/\napiKey: ${secret:a}\nmodels: [m, n]'), false)
  assert.equal(keys.credentialsMoved(saved, null), false, 'a provider the file does not have yet')
})

test('a secret the saved address still needs is never overwritten from a changed draft', () => {
  const saved = connection('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [m]')
  const plan = (body) => keys.keyReplacementPlan(connection(body), saved)
  assert.deepEqual(plan('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [m]'), { draftOnly: false, inPlace: true })
  assert.deepEqual(plan('baseUrl: http://two.test/v1\napiKey: ${secret:a}\nmodels: [m]'), { draftOnly: true, inPlace: false })
  assert.deepEqual(plan('baseUrl: http://two.test/v1\napiKey: ${secret:b}\nmodels: [m]'), { draftOnly: true, inPlace: true })
  assert.deepEqual(plan('baseUrl: http://one.test/v1\napiKey: sk-plain\nmodels: [m]'), { draftOnly: false, inPlace: false })
})

test('the check names the declared service, and is skipped when the address is unknown', () => {
  const target = { providerKey: 'relay' }
  const request = (body, resolved = null) => keys.keyCheckRequest({ target, connection: connection(body), resolved, apiKey: 'sk-new' })
  assert.deepEqual(request('service: kimi\napiKey: ${secret:a}\nmodels: [m]'), { providerKey: 'relay', service: 'kimi', providerType: 'openai-completions', apiKey: 'sk-new' })
  assert.equal(request('apiKey: ${secret:a}\nmodels: [m]'), null)
  assert.equal(request('apiKey: ${secret:a}\nmodels: [m]', { baseUrl: 'http://resolved.test/v1' }).baseUrl, 'http://resolved.test/v1')
})

test('only the exact field being replaced is left out of the other uses', async () => {
  const usages = [
    { kind: 'provider', id: 'relay', at: [{ field: 'apiKey' }, { field: 'apiKey', model: 'fast' }, { field: 'extraHeaders' }] },
    { kind: 'channel', id: 'telegram' },
  ]
  const answer = (body, ok = true) => { globalThis.fetch = async () => ({ ok, json: async () => body }) }
  answer({ secrets: [{ name: 'a', usages, owner: { kind: 'agent', agent: 'helper' } }], missing: [] })
  const places = await keys.fetchSecretPlaces('a')
  const others = (target) => keys.otherSecretPlaces(places, target).map((place) => `${place.kind} ${place.id} ${place.field ?? ''}`.trim())
  assert.deepEqual(others({ providerKey: 'relay' }), ['model relay/fast apiKey', 'provider relay extraHeaders', 'channel telegram', 'agent helper'])
  assert.deepEqual(others({ providerKey: 'relay', modelId: 'fast' }), ['provider relay apiKey', 'provider relay extraHeaders', 'channel telegram', 'agent helper'])

  answer({ secrets: [], missing: [{ name: 'a', usages: [{ kind: 'provider', id: 'two', at: [{ field: 'apiKey' }] }] }] })
  assert.deepEqual(await keys.fetchSecretPlaces('a'), [{ kind: 'provider', id: 'two', field: 'apiKey' }], 'a name nobody stored yet')
  answer({ error: 'no' }, false)
  assert.equal(await keys.fetchSecretPlaces('a'), null)

  const draft = outline(provider('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [{id: fast, apiKey: "${secret:a}"}]'))
  assert.deepEqual(keys.draftSecretPlaces(draft, 'a'), [{ kind: 'provider', id: 'relay', field: 'apiKey' }, { kind: 'model', id: 'relay/fast', field: 'apiKey' }])
  assert.equal(keys.carriesOtherKeys(draft, 'relay'), true)
})

test('a key that shared YAML locks cannot be stored apart', () => {
  const yaml = 'providers:\n  one:\n    baseUrl: http://one.test/v1\n    apiKey: &shared ${secret:a}\n    models: [m]\n  two:\n    baseUrl: http://one.test/v1\n    apiKey: *shared\n    models: [m]\n'
  assert.equal(keys.canWriteKeyInYaml(yaml, { providerKey: 'one' }), false)
  assert.equal(keys.canWriteKeyInYaml(yaml, { providerKey: 'two' }), false)
  assert.equal(keys.canWriteKeyInYaml(provider('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [m]'), { providerKey: 'relay', modelId: 'm' }), true)
})
