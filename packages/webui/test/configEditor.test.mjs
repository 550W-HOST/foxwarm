import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import Ajv from 'ajv'

const webuiRoot = path.resolve(new URL('..', import.meta.url).pathname)
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'foxwarm-config-editor-test-'))

async function loadModule(entry, outfile) {
  const output = path.join(tempDir, outfile)
  await build({
    entryPoints: [path.isAbsolute(entry) ? entry : path.join(webuiRoot, entry)],
    outfile: output,
    bundle: true,
    platform: 'node',
    format: 'cjs',
  })
  return import(`${pathToFileURL(output).href}?${Date.now()}`)
}

const schemas = await loadModule('src/yamlConfigSchemas.ts', 'schemas.cjs')
const documentUris = await loadModule('src/yamlDocumentUris.ts', 'document-uris.cjs')
const sharedSchemas = await loadModule(path.resolve(webuiRoot, '../shared/src/configSchemas.ts'), 'shared-schemas.cjs')

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

test('hosted application YAML has no local runtime completions and rejects their configuration', () => {
  const { schema } = schemas.YAML_CONFIG_SCHEMAS.find(entry => entry.fileMatch.includes('**/foxwarm-hosted-config.yaml'))
  const validate = new Ajv({ strict: false }).compile(schema)
  assert(validate({ sessionAutoTitle: false }))
  for (const key of ['acpRuntimes', 'claudeCode', 'previewDomain']) {
    assert.equal(schema.properties[key], undefined)
    assert.equal(validate({ [key]: {} }), false)
  }
})

test('app YAML accepts a preview DNS suffix and rejects a wildcard, URL or oversized label', () => {
  const validate = new Ajv({ strict: false }).compile(schemas.APP_CONFIG_SCHEMA)
  assert(validate({ previewDomain: 'app-previews.example.test' }))
  for (const previewDomain of ['*.example.test', 'https://example.test', `${'x'.repeat(64)}.test`]) {
    assert.equal(validate({ previewDomain }), false)
  }
})

test('tool authorization schema agrees with the Main server parser on its corpus', async () => {
  const { parse } = await import('yaml')
  const corpus = JSON.parse(await readFile(path.resolve(webuiRoot, '../shared/src/toolAuthorizationPolicySchema.fixtures.json'), 'utf8'))
  assert.deepEqual(schemas.TOOL_AUTHORIZATION_POLICY_SCHEMA, sharedSchemas.TOOL_AUTHORIZATION_POLICY_SCHEMA)
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schemas.TOOL_AUTHORIZATION_POLICY_SCHEMA)
  let checked = 0
  for (const entry of corpus.cases) {
    if (entry.schema === 'yaml-syntax') {
      assert.throws(() => parse(entry.yaml), entry.name)
      continue
    }
    const document = parse(entry.yaml)
    const expected = entry.valid || entry.schema === 'server-only'
    assert.equal(validate(document), expected, `${entry.name}: ${JSON.stringify(validate.errors)}`)
    checked += 1
  }
  assert(checked > 30)
  const schema = schemas.TOOL_AUTHORIZATION_POLICY_SCHEMA
  assert.deepEqual(schema.required, ['version'])
  assert.equal(schema.additionalProperties, false)
  assert(schema.properties.rules.items.then.properties.op.anyOf[0].enum.includes('env.*'))
  assert(schema.properties.rules.items.then.properties.op.anyOf[0].enum.includes('secret.use'))
})

test('Agent rule layer schema accepts policy rules without caller selectors', () => {
  assert.deepEqual(schemas.AGENT_RULES_SCHEMA, sharedSchemas.AGENT_RULES_SCHEMA)
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schemas.AGENT_RULES_SCHEMA)
  const valid = [
    [],
    [{ id: 'no-exec', tool: 'exec', action: 'deny', reason: 'No commands.' }],
    [{ id: 'build', tool: ['exec', 'write'], node: ['build-linux'], action: 'allow' }, { id: 'rest', action: 'deny' }],
    { script: 'return [{"id": "deny-all", "action": "deny"}]' },
    { data: { ops: ['env.read'] }, script: 'return [{"id": o, "op": o, "action": "allow"} for o in data["ops"]]' },
  ]
  for (const document of valid) assert.equal(validate(document), true, `${JSON.stringify(document)}: ${JSON.stringify(validate.errors)}`)
  const invalid = [
    { rules: [] },
    { data: { a: 1 } },
    { script: '   ' },
    { script: 'return []', extra: true },
    [{ id: 'x', tool: 'exec', action: 'maybe' }],
    [{ id: 'x', agent: 'main', action: 'deny' }],
    [{ id: 'x', session: 'main/main', action: 'deny' }],
    [{ id: 'x', tool: 'exec', match: { sessionPattern: 'main/*' }, action: 'deny' }],
  ]
  for (const document of invalid) assert.equal(validate(document), false, JSON.stringify(document))
  assert.equal(documentUris.agentRulesYamlModelUri('docs writer'), 'inmemory://foxwarm/system/agents/docs%20writer/foxwarm-agent-rules.yaml')
})

test('platform models allow an empty tenant catalog with positive context sizes', () => {
  const { schema } = schemas.YAML_CONFIG_SCHEMAS.find(entry => entry.fileMatch.includes('**/foxwarm-hosted-models.yaml'))
  const validate = new Ajv({ strict: false }).compile(schema)
  const document = limit => ({ providers: {}, platformContextLimits: { 'shared/chat': limit } })
  assert.ok(validate(document(180000)))
  assert.equal(validate(document(1.5)), false)
  assert.equal(validate(document(0)), false)
  assert.equal(new Ajv({ strict: false }).compile(schemas.MODELS_CONFIG_SCHEMA)(document(180000)), false)
})

test('leaf settings validate at each declared YAML scope and stay off virtual routes', async () => {
  const table = JSON.parse(await readFile(path.resolve(webuiRoot, '../shared/src/modelFields.json'), 'utf8'))
  const validate = new Ajv({ strict: false }).compile(sharedSchemas.MODELS_CONFIG_SCHEMA)
  for (const [key, field] of Object.entries({ ...table.inputs, ...table.behavior })) {
    const settings = { [key]: field.standard }
    const providers = { p: { ...settings, models: [{ id: 'm', ...settings }] } }
    assert.equal(validate({ providers }), true, key)
    assert.equal(validate({ providers, defaults: settings }), field.scope !== 'provider', key)
    // Unknown keys are tolerated, so a valid sample alone cannot detect missing suggestions.
    assert.equal(validate({ providers: { p: { [key]: null } } }), false, key)
    assert.equal(validate({ providers: { p: { models: [{ id: 'm', [key]: null }] } } }), false, key)
    const route = { providerType: 'session-hash', targets: ['p/m'], ...settings }
    assert.equal(validate({ providers: { ...providers, route } }), false, key)
  }
})

test('models config schema validates service shorthand, knownAs, listPrices and longContext pricing', () => {
  assert.deepEqual(schemas.MODELS_CONFIG_SCHEMA, sharedSchemas.MODELS_CONFIG_SCHEMA)
  const validate = new Ajv({ allErrors: true, strict: false }).compile(schemas.MODELS_CONFIG_SCHEMA)
  const valid = [
    {
      defaults: { idleCompactSessions: ['*/main', 'team/*', 'team/Project One', 'notes'] },
      providers: { a: { idleCompactSessions: [], models: [{ id: 'm', idleCompactSessions: ['*'] }] } },
    },
    {
      providers: {
        a: {
          compactPrewarm: 'busy',
          models: ['m', { id: 'n', compactPrewarm: 'always' }, { id: 'o', compactPrewarm: 'off' }],
        },
      },
    },
    {
      providers: {
        main: { service: 'openai', apiKey: 'k', models: ['m-a'] },
        mainWs: { service: 'openai', providerType: 'openai-ws', apiKey: 'k', models: ['m-a'] },
        claude: { service: 'anthropic', apiKey: 'k', messageThreads: true, models: ['m-b'] },
        ds: { service: 'deepseek', apiKey: 'k', historyReasoningField: 'reasoning', models: ['m-c'] },
        dsAnt: { service: 'deepseek', providerType: 'anthropic', apiKey: 'k', models: ['m-c'] },
        xaiComp: { service: 'xai', providerType: 'openai-completions', apiKey: 'k', models: ['m-x'] },
        relay: {
          providerType: 'openai-ws',
          baseUrl: 'https://relay.example/v1',
          listPrices: { scale: 0.5, longContext: false },
          models: [
            { id: 'custom', knownAs: 'ref-model', pricing: { input: 2, cached: 0.1, output: 10, longContext: { above: 272000, input: 4, cached: 0.2, output: 15 } } },
          ],
        },
        unpriced: { providerType: 'openai-completions', baseUrl: 'https://x.example/v1', listPrices: false, models: ['m-d'] },
      },
    },
  ]
  for (const doc of valid) assert.equal(validate(doc), true, `${JSON.stringify(doc)}: ${JSON.stringify(validate.errors)}`)
  const invalid = [
    { defaults: { idleCompactSessions: ['*/other'] }, providers: { a: { models: ['m'] } } },
    { defaults: { maxRequestImageBytes: 0 }, providers: { a: { models: ['m'] } } },
    { providers: { a: { models: [{ id: 'm', maxRequestImages: 2.5 }] } } },
    { providers: { a: { providerType: 'failover', targets: ['x/a', 'x/b'], maxRequestImages: 100 } } },
    { providers: { a: { idleCompactSessions: ['a/test*'], models: ['m'] } } },
    { providers: { a: { models: [{ id: 'm', idleCompactSessions: '*' }] } } },
    { providers: { a: { providerType: 'session-hash', targets: ['x/a'], idleCompactSessions: [] } } },
    { providers: { a: { providerType: 'failover', targets: ['x/a', 'x/b'], idleCompactSessions: [] } } },
    { providers: { a: { service: 'openai', baseUrl: 'https://api.openai.com/v1', models: ['m'] } } },
    { providers: { a: { service: 'unknown-svc', models: ['m'] } } },
    { providers: { a: { service: 'anthropic', providerType: 'openai-ws', models: ['m'] } } },
    { providers: { a: { service: 'google', providerType: 'anthropic', models: ['m'] } } },
    { providers: { a: { service: 'deepseek', providerType: 'openai-ws', models: ['m'] } } },
    { providers: { a: { knownAs: 'ref', models: ['m'] } } },
    { providers: { a: { providerType: 'failover', service: 'openai', targets: ['x/a', 'x/b'] } } },
    { providers: { a: { listPrices: { unknown: true }, models: ['m'] } } },
    { providers: { a: { models: [{ id: 'm', service: 'openai' }] } } },
    { providers: { a: { models: [{ id: 'm', listPrices: false }] } } },
    { providers: { a: { models: [{ id: 'm', pricing: { input: 1, cached: 0.1, output: 2, longContext: { above: 0, input: 2, cached: 0.2, output: 4 } } }] } } },
    { defaults: { compactPrewarm: 'busy' }, providers: { a: { models: ['m'] } } },
    { providers: { a: { compactPrewarm: 'sometimes', models: ['m'] } } },
    { providers: { a: { models: [{ id: 'm', compactPrewarm: 'later' }] } } },
    { providers: { a: { providerType: 'session-hash', targets: ['x/a'], compactPrewarm: 'busy' } } },
    { providers: { a: { providerType: 'failover', targets: ['x/a', 'x/b'], compactPrewarm: 'always' } } },
  ]
  for (const doc of invalid) assert.equal(validate(doc), false, JSON.stringify(doc))
})
