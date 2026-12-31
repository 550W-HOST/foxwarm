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

const ONE = 'baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [m]'

test('a key goes only where the saved file uses it or the user agreed', () => {
  const addresses = keys.keyAddresses(provider(ONE))
  const stays = (body, known = addresses) => keys.keysStay(connection(body), known)
  assert.equal(stays('baseUrl: http://one.test/v1/\napiKey: ${secret:a}\nmodels: [m, n]'), true)
  assert.equal(stays('baseUrl: http://two.test/v1\napiKey: ${secret:a}\nmodels: [m]'), false)
  assert.equal(stays('service: kimi\napiKey: ${secret:a}\nmodels: [m]'), false)
  assert.equal(stays('baseUrl: http://two.test/v1\nextraHeaders: {Authorization: "Bearer ${secret:a}"}\nmodels: [m]'), false)
  assert.equal(stays('baseUrl: http://two.test/v1\nmodels: [m]'), true)
  assert.equal(stays('baseUrl: http://two.test/v1\napiKey: ${secret:b}\nmodels: [m]'), true, 'a key just written beside its address')
  const moved = connection('baseUrl: http://two.test/v1\napiKey: ${secret:a}\nmodels: [m]')
  const agreed = keys.keyAddresses(provider(ONE), [moved])
  assert.equal(keys.keysStay(moved, agreed), true)
  assert.equal(stays('baseUrl: http://three.test/v1\napiKey: ${secret:a}\nmodels: [m]', agreed), false)
})

test('copies and models that inherit again are judged by the key, not by their name', () => {
  const saved = provider('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [{id: m, baseUrl: "http://first.test/v1", apiKey: "${secret:b}"}]')
  const addresses = keys.keyAddresses(saved)
  const copy = outline(saved.replace('relay:', 'copy:').replace('one.test', 'two.test'))
  assert.equal(keys.keysStay(keys.targetConnection(copy, { providerKey: 'copy' }), addresses), false)
  const inherits = outline(provider('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [{id: m, baseUrl: "http://second.test/v1"}]'))
  assert.equal(keys.keysStay(keys.targetConnection(inherits, { providerKey: 'relay', modelId: 'm' }), addresses), false)
  assert.equal(keys.keysStay(keys.targetConnection(outline(saved), { providerKey: 'relay', modelId: 'm' }), addresses), true)
  const legacy = keys.keyAddresses('models:\n  relay: {baseUrl: "http://one.test/v1", model: [{id: m, apiKey: "${secret:c}"}]}\n')
  assert.equal(keys.keysStay({ baseUrl: 'http://two.test/v1', apiKey: '${secret:c}' }, legacy), false, 'the older field names')
  const merged = keys.keyAddresses('base: &base {baseUrl: "http://one.test/v1", apiKey: "${secret:m}"}\nproviders:\n  relay: {<<: *base, models: [m]}\n')
  assert.equal(keys.keysStay({ baseUrl: 'http://two.test/v1', apiKey: '${secret:m}' }, merged), false, 'a key the saved file merges in')
})

test('a header with any name counts as a key unless it is known to be harmless', () => {
  const headers = (list, host = 'one') => `baseUrl: http://${host}.test/v1\nextraHeaders: ${JSON.stringify(list)}\nmodels: [m]`
  const stays = (list) => keys.keysStay(connection(headers(list, 'two')), keys.keyAddresses(provider(headers(list))))
  assert.equal(stays({ 'X-Credential': 'plain-value' }), false)
  assert.equal(stays({ 'User-Agent': 'client', 'content-type': 'application/json', 'X-Title': 'Fox' }), true)
  assert.equal(stays({ 'User-Agent': '${secret:a}' }), false)
  assert.equal(keys.keysStay({ baseUrl: 'http://two.test/v1', apiKey: 'sk-1' }, keys.keyAddresses(provider(headers({ Authorization: 'Bearer sk-1' })))), false)
})

test('a secret the saved address still needs is never overwritten from a changed draft', () => {
  const plan = (body, saved = connection(ONE)) => keys.keyReplacementPlan(connection(body), saved, keys.keyAddresses(provider(ONE)))
  assert.deepEqual(plan(ONE), { draftOnly: false, inPlace: true })
  assert.deepEqual(plan('baseUrl: http://two.test/v1\napiKey: ${secret:a}\nmodels: [m]'), { draftOnly: true, inPlace: false })
  assert.deepEqual(plan('baseUrl: http://two.test/v1\napiKey: ${secret:a}\nmodels: [m]', null), { draftOnly: false, inPlace: false }, 'a copy that is not saved yet')
  assert.deepEqual(plan('baseUrl: http://two.test/v1\napiKey: ${secret:b}\nmodels: [m]'), { draftOnly: true, inPlace: true })
  assert.deepEqual(plan('baseUrl: http://one.test/v1\napiKey: sk-plain\nmodels: [m]'), { draftOnly: false, inPlace: false })
})

test('the check carries the new key wherever the replaced secret is used', () => {
  assert.deepEqual(keys.headersWithKey({ Authorization: 'Bearer ${secret:a}', 'X-Other': '${secret:b}', 'X-Retry': 2 }, 'a', 'sk-$&new'),
    { Authorization: 'Bearer sk-$&new', 'X-Other': '${secret:b}', 'X-Retry': 2 })
})

test('a new key avoids every name the configuration or a draft refers to', async () => {
  const stored = []
  globalThis.fetch = async (url, init) => {
    if (init?.method !== 'PUT') return { ok: true, status: 200, json: async () => ({ secrets: [{ name: 'relay-key', usages: [] }], missing: [{ name: 'relay-key-2', usages: [{ kind: 'channel', id: 'telegram' }] }] }) }
    stored.push(decodeURIComponent(url.split('/').at(-1)))
    return { ok: true, status: 200, json: async () => ({}) }
  }
  const created = await keys.createKeySecret('relay-key', 'value', [null, 'apiKey: ${secret:relay-key}', 'x: "Bearer ${secret:relay-key-3}"'])
  assert.equal(created.reference, '${secret:relay-key-4}')
  assert.deepEqual(stored, ['relay-key-4'])
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) })
  assert.equal((await keys.createKeySecret('relay-key', 'value', [])).ok, false)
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
  const answer = (body, ok = true) => { globalThis.fetch = async () => ({ ok, status: ok ? 200 : 503, json: async () => body }) }
  answer({ secrets: [{ name: 'a', usages, owner: { kind: 'agent', agent: 'helper' } }], missing: [] })
  const places = await keys.fetchSecretPlaces('a')
  const others = (target) => keys.otherSecretPlaces(places, target).map((place) => `${place.kind} ${place.id} ${place.field ?? ''}`.trim())
  assert.deepEqual(others({ providerKey: 'relay' }), ['model relay/fast apiKey', 'provider relay extraHeaders', 'channel telegram', 'agent helper'])
  assert.deepEqual(others({ providerKey: 'relay', modelId: 'fast' }), ['provider relay apiKey', 'provider relay extraHeaders', 'channel telegram', 'agent helper'])

  answer({ secrets: [], missing: [{ name: 'a', usages: [{ kind: 'provider', id: 'two', at: [{ field: 'apiKey' }] }] }] })
  assert.deepEqual(await keys.fetchSecretPlaces('a'), [{ kind: 'provider', id: 'two', field: 'apiKey' }], 'a name nobody stored yet')
  answer({ error: 'no' }, false)
  assert.equal(await keys.fetchSecretPlaces('a'), null)

  const draft = provider('baseUrl: http://one.test/v1\napiKey: ${secret:a}\ntextRedaction: {enabled: true, apiKey: "${secret:a}"}\nmodels: [{id: fast, apiKey: "${secret:a}"}]')
    + 'defaults: {textRedaction: {enabled: true, apiKey: "${secret:a}"}}\nlive: {apiKey: "${secret:a}"}\n'
  assert.deepEqual(keys.draftSecretPlaces(draft, 'a'), [
    { kind: 'provider', id: 'relay', field: 'apiKey' },
    { kind: 'provider', id: 'relay', field: 'textRedaction' },
    { kind: 'model', id: 'relay/fast', field: 'apiKey' },
    { kind: 'setting', id: 'models.defaults.textRedaction.apiKey' },
    { kind: 'setting', id: 'models.live' },
  ])
  assert.deepEqual(keys.otherKeys(outline(draft), 'relay'), [{ apiKey: '${secret:a}', extraHeaders: undefined }])
})

test('a key that shared YAML locks cannot be stored apart', () => {
  const yaml = 'providers:\n  one:\n    baseUrl: http://one.test/v1\n    apiKey: &shared ${secret:a}\n    models: [m]\n  two:\n    baseUrl: http://one.test/v1\n    apiKey: *shared\n    models: [m]\n'
  assert.equal(keys.canWriteKeyInYaml(yaml, { providerKey: 'one' }), false)
  assert.equal(keys.canWriteKeyInYaml(yaml, { providerKey: 'two' }), false)
  assert.equal(keys.canWriteKeyInYaml(provider('baseUrl: http://one.test/v1\napiKey: ${secret:a}\nmodels: [m]'), { providerKey: 'relay', modelId: 'm' }), true)
})
