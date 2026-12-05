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
const sharedSchemas = await loadModule(path.resolve(webuiRoot, '../shared/src/configSchemas.ts'), 'shared-schemas.cjs')
const completions = await loadModule('src/modelsYamlCompletions.ts', 'completions.cjs')
const validateModelsSchema = new Ajv({ allErrors: true, strict: false }).compile(schemas.MODELS_CONFIG_SCHEMA)
const validateSharedModelsSchema = new Ajv({ allErrors: true, strict: false }).compile(sharedSchemas.MODELS_CONFIG_SCHEMA)
const validateAppConfigSchema = new Ajv({ allErrors: true, strict: false }).compile(schemas.APP_CONFIG_SCHEMA)

after(async () => {
  await rm(tempDir, { recursive: true, force: true })
})

test('static config schemas are distinct, permissive, and omit the removed models path field', () => {
  assert.notEqual(schemas.MODELS_YAML_MODEL_URI, schemas.APP_CONFIG_YAML_MODEL_URI)
  // Models, configuration, tool authorization and Agent rule layers.
  assert.equal(schemas.YAML_CONFIG_SCHEMAS.length, 4)
  assert.equal(new Set([schemas.MODELS_YAML_MODEL_URI, schemas.APP_CONFIG_YAML_MODEL_URI, schemas.TOOL_AUTHORIZATION_YAML_MODEL_URI]).size, 3)
  assert.equal(schemas.MODELS_CONFIG_SCHEMA.additionalProperties, true)
  assert.equal(schemas.APP_CONFIG_SCHEMA.additionalProperties, true)
  const providerObject = schemas.MODELS_CONFIG_SCHEMA.properties.providers.additionalProperties.oneOf.find((entry) => entry.type === 'object')
  assert.equal(providerObject.additionalProperties, true)
  assert.deepEqual(providerObject.properties.historyReasoningField.enum, ['reasoning_content', 'reasoning'])
  assert.equal(providerObject.properties.keepReasoningOnError.type, 'boolean')
  assert.equal(providerObject.properties.keepReasoningOnError.default, false)
  assert.equal(providerObject.properties.models.items.anyOf[1].properties.keepReasoningOnError.type, 'boolean')
  assert.equal(providerObject.properties.models.items.anyOf[1].properties.keepReasoningOnError.default, undefined,
    'an omitted model override must inherit the provider default')
  for (const field of ['asyncCompact', 'disallowEmptyResponse']) {
    assert.equal(providerObject.properties[field].type, 'boolean')
    assert.equal(providerObject.properties.models.items.anyOf[1].properties[field].type, 'boolean')
    assert.equal(providerObject.properties.models.items.anyOf[1].properties[field].default, undefined)
  }
  assert.equal(providerObject.properties.models.items.anyOf[1].properties.upstreamModelId.type, 'string')
  assert.equal(Object.hasOwn(providerObject.properties, 'upstreamModelId'), false)
  assert.equal(schemas.APP_CONFIG_SCHEMA.properties.channels.additionalProperties.additionalProperties, true)
  assert.equal(Object.hasOwn(schemas.APP_CONFIG_SCHEMA.properties.paths.properties, 'modelsConfigPath'), false)
  assert.equal(Object.hasOwn(schemas.APP_CONFIG_SCHEMA.properties.llm.properties, 'thinkingBudget'), false)
  assert.equal(schemas.APP_CONFIG_SCHEMA.properties.llm.properties.maxOutput.default, 32768)
  assert.equal(schemas.APP_CONFIG_SCHEMA.properties.llm.properties.compactKeepPercent.default, 0.3)
  assert.equal(schemas.APP_CONFIG_SCHEMA.properties.llm.properties.compactThresholdPercent.default, 0.85)
  assert.equal(schemas.APP_CONFIG_SCHEMA.properties.llm.properties.memoryWarningThresholdPercent.default, 0.15)
  // The removed handoff review key is no longer offered; existing configs that keep it still validate.
  assert.equal(Object.hasOwn(schemas.APP_CONFIG_SCHEMA.properties, 'handoffConfirmation'), false)
  assert.equal(validateAppConfigSchema({ handoffConfirmation: true }), true)
  assert.equal(Object.hasOwn(schemas.APP_CONFIG_SCHEMA.properties.llm.properties, 'compactPercent'), false)
  assert.equal(schemas.MODELS_CONFIG_SCHEMA.required?.includes('default') || false, false)
})

test('idle compaction schema validates models defaults and concrete overrides', () => {
  assert.equal(Object.hasOwn(schemas.APP_CONFIG_SCHEMA.properties.llm.properties, 'idleCompactMinutes'), false)
  assert.equal(Object.hasOwn(schemas.APP_CONFIG_SCHEMA.properties.llm.properties, 'idleCompactMinContextPercent'), false)
  const options = { idleCompactMinutes: 55, idleCompactMinContextPercent: 0.5 }
  assert.equal(validateModelsSchema({ defaults: options, providers: { p: { ...options, models: ['inherited', { id: 'off', idleCompactMinutes: 0 }] } } }), true)
  for (const [field, value] of [['idleCompactMinutes', -1], ['idleCompactMinutes', '55'], ['idleCompactMinContextPercent', 0], ['idleCompactMinContextPercent', 1.1]]) {
    assert.equal(validateModelsSchema({ defaults: { [field]: value }, providers: { p: {} } }), false)
    assert.equal(validateModelsSchema({ providers: { p: { [field]: value } } }), false)
    assert.equal(validateModelsSchema({ providers: { p: { models: [{ id: 'wire', [field]: value }] } } }), false)
  }
  for (const field of Object.keys(options)) {
    assert.equal(validateModelsSchema({ providers: { leaf: {}, route: { providerType: 'session-hash', targets: ['leaf'], [field]: options[field] } } }), false)
  }
})

test('WebSocket settings validate in defaults and only on openai-ws providers and models', () => {
  const settings = { wsSteering: true, wsKeepAliveMs: 0, wsIdleTimeoutMs: 10, wsMaxAgeMs: 100, wsMaxIdleConnections: 0 }
  assert.equal(validateModelsSchema({ defaults: settings, providers: { p: {}, ws: { providerType: 'openai-ws', ...settings, models: [{ id: 'm', ...settings }] } } }), true)
  for (const [field, value] of Object.entries(settings)) {
    for (const provider of [
      { [field]: value },
      { providerType: 'openai-responses', models: [{ id: 'm', [field]: value }] },
      { provider: 'anthropic', model: [{ id: 'm', [field]: value }] },
      { providerType: 'session-hash', targets: ['leaf'], [field]: value },
    ]) assert.equal(validateModelsSchema({ providers: { leaf: {}, p: provider } }), false)
    assert.equal(validateModelsSchema({ defaults: { [field]: value === 0 ? -1 : 0 }, providers: { p: {} } }), false)
  }
})

test('text redaction schema supports inherited options and concrete disablement', () => {
  const config = {
    defaults: { textRedaction: { enabled: true, endpoint: 'https://detector.example/classify', threshold: 0.5, knownLabels: ['private_email'] } },
    providers: {
      p: { textRedaction: { timeoutMs: 1000, maxConcurrency: 4, batchBytes: 65536, keepValues: ['Foxwarm'], excludeLabels: [] }, models: ['inherited', { id: 'off', textRedaction: false }, { id: 'dates', textRedaction: { excludeLabels: ['private_url'] } }] },
    },
  }
  assert.equal(validateModelsSchema(config), true, JSON.stringify(validateModelsSchema.errors))
  for (const invalid of [null, { enabled: 'yes' }, { threshold: 1.1 }, { timeoutMs: 0 }, { maxConcurrency: 0 }, { maxConcurrency: 65 }, { maxConcurrency: 1.5 }, { batchBytes: -1 }, { batchBytes: 262145 }, { batchBytes: 0.5 }, { keepValues: 'Foxwarm' }, { keepValues: [''] }, { keepValues: [1] }, { endpoint: 'file:///invalid' }, { unknown: true }, { excludeLabels: 'private_url' }, { excludeLabels: [''] }, { excludeLabels: [' '] }, { excludeLabels: [1] }]) {
    assert.equal(validateModelsSchema({ defaults: { textRedaction: invalid }, providers: { p: {} } }), false)
  }
  for (const knownLabels of [[], ['private_email', ' PRIVATE_PHONE '], 'all']) {
    assert.equal(validateModelsSchema({ defaults: { textRedaction: { knownLabels } }, providers: { p: {} } }), true)
    assert.equal(validateModelsSchema({ providers: { p: { textRedaction: { knownLabels } } } }), false)
    assert.equal(validateModelsSchema({ providers: { p: { models: [{ id: 'm', textRedaction: { knownLabels } }] } } }), false)
  }
  for (const knownLabels of [null, true, 1, 'ALL', [''], [' '], [1], {}]) {
    assert.equal(validateModelsSchema({ defaults: { textRedaction: { knownLabels } }, providers: { p: {} } }), false)
  }
  assert.equal(validateModelsSchema({ providers: { p: {}, alias: { providerType: 'session-hash', targets: ['p'], textRedaction: false } } }), false)
})

test('app config schema validates the sessionAutoTitle boolean and the new-install template', async () => {
  const { parse } = await import('yaml')
  const template = parse(await readFile(new URL('../../../templates/config.example.yaml', import.meta.url), 'utf8'))
  assert.equal(template.sessionAutoTitle, true)
  assert.equal(validateAppConfigSchema(template), true, JSON.stringify(validateAppConfigSchema.errors))
  assert.equal(schemas.APP_CONFIG_SCHEMA.properties.sessionAutoTitle.default, false)
  assert.equal(validateAppConfigSchema({ sessionAutoTitle: false }), true)
  assert.equal(validateAppConfigSchema({ sessionAutoTitle: 'yes' }), false)
})

test('app config schema suggests all managed channel types and QQ credential keys while accepting custom types', () => {
  const channels = schemas.APP_CONFIG_SCHEMA.properties.channels
  const channel = channels.additionalProperties
  const channelBranch = (type) => channel.allOf.find((entry) => entry.if?.properties?.type?.pattern === `^\\s*${type}\\s*$`).then
  const qqbot = channelBranch('qqbot')
  assert.deepEqual(channel.properties.type.anyOf[0].enum, ['telegram', 'matrix', 'wework', 'weixin', 'qqbot'])
  assert.equal(qqbot.properties.appId.type, 'string')
  assert.equal(qqbot.properties.clientSecret.type, 'string')
  assert.equal(qqbot.properties.requireMention.type, 'boolean')
  assert.equal(qqbot.properties.groupContextLimit.minimum, 0)
  assert.equal(qqbot.properties.groupContextLimit.maximum, 50)
  assert.equal(qqbot.properties.groupBatchWindowMs.anyOf[0].const, 0)
  assert.equal(qqbot.properties.groupBatchWindowMs.anyOf[1].minimum, 250)
  assert.equal(qqbot.properties.groupBatchWindowMs.anyOf[1].maximum, 30000)
  assert.equal(qqbot.properties.media.properties.imageMaxBytes.maximum, 20971520)
  assert.equal(qqbot.properties.media.properties.fileMaxBytes.maximum, 209715200)
  assert.match(qqbot.properties.media.properties.fileMaxBytes.description, /100 MiB/)
  assert.equal(qqbot.properties.media.properties.maxTotalBytes.maximum, 209715200)
  assert.equal(qqbot.properties.media.properties.maxAttachments.maximum, 16)
  assert.equal(channel.properties.allowedUsers.items.type, 'string')
  assert.equal(qqbot.properties.allowAllUsers.type, 'boolean')
  assert.deepEqual(Object.keys(channels.patternProperties), ['^telegram$', '^matrix$', '^wework$', '^weixin$', '^qqbot$'])
  const telegramByKey = channels.patternProperties['^telegram$']
  const keyFallback = telegramByKey.allOf.at(-1)
  assert.equal(keyFallback.if.anyOf[0].not.required[0], 'type')
  assert.equal(keyFallback.if.anyOf[1].properties.type.pattern, '^\\s*$')
  assert.equal(keyFallback.then.properties.botToken.type, 'string')
  const vectorMaintenance = schemas.APP_CONFIG_SCHEMA.properties.vectorMaintenance
  assert.equal(vectorMaintenance.oneOf.some((entry) => entry.type === 'boolean'), true)
  assert.equal(vectorMaintenance.oneOf.find((entry) => entry.type === 'object').properties.retentionHours.minimum, 1)
  const vector = schemas.APP_CONFIG_SCHEMA.properties.vector
  assert.equal(vector.oneOf.some((entry) => entry.const === false), true)
  assert.equal(vector.oneOf.find((entry) => entry.type === 'object').properties.baseUrl.pattern, '^https?://')
  const executableNodeProvider = schemas.APP_CONFIG_SCHEMA.properties.nodeProviders.additionalProperties
  assert.equal(executableNodeProvider.properties.type.const, 'executable')

  assert.equal(executableNodeProvider.additionalProperties, false)
  assert.deepEqual(executableNodeProvider.required, ['type', 'command'])
  assert.deepEqual(executableNodeProvider.properties.command, {
    type: 'string', minLength: 1, maxLength: 4096, pattern: '^\\S(?:.*\\S)?$',
  })
  assert.equal(executableNodeProvider.properties.args.maxItems, 64)
  assert.equal(executableNodeProvider.properties.args.items.maxLength, 4096)
  assert.deepEqual(executableNodeProvider.properties.timeoutSeconds, {
    type: 'integer', minimum: 1, maximum: 300, default: 90,
  })

  assert.equal(validateAppConfigSchema({
    channels: {
      telegram: { type: 'telegram', botToken: 'token' },
      matrix: { type: 'matrix', homeserver: 'https://matrix.example' },
      wework: { type: 'wework' },
      weixin: { type: 'weixin' },
      qq: {
        type: 'qqbot',
        appId: 'app-id',
        clientSecret: 'secret',
        requireMention: false,
        groupContextLimit: 10,
        groupBatchWindowMs: 5000,
        allowedUsers: ['openid'],
        media: { imageMaxBytes: 20971520, fileMaxBytes: 52428800, maxTotalBytes: 209715200, maxAttachments: 8 },
      },
      custom: { type: 'company-channel', customField: true },
    },
  }), true)
  assert.equal(validateAppConfigSchema({ vectorMaintenance: true }), true)
  assert.equal(validateAppConfigSchema({ vectorMaintenance: false }), true)
  assert.equal(validateAppConfigSchema({ vectorMaintenance: { retentionHours: 48 } }), true)
  assert.equal(validateAppConfigSchema({ vector: false }), true)
  assert.equal(validateAppConfigSchema({ vector: { baseUrl: 'https://example.test/openai/v1' } }), true)
  const validNodeProviderFixtures = [
    { nodeProviders: { sandbox: { type: 'executable', command: '/opt/provider', args: ['serve', ''], timeoutSeconds: 300 } } },
  ]
  for (const fixture of validNodeProviderFixtures) assert.equal(validateAppConfigSchema(fixture), true)

  const invalidNodeProviderFixtures = [
    { nodeProviders: { sandbox: { type: 'executable', command: '/opt/provider', secret: true } } },
    { nodeProviders: { sandbox: { type: 'executable', command: '/opt/provider', timeoutSeconds: 301 } } },
  ]
  for (const fixture of invalidNodeProviderFixtures) assert.equal(validateAppConfigSchema(fixture), false)
  assert.equal(validateAppConfigSchema({ llm: { compactKeepPercent: 0.3, compactThresholdPercent: 0.85 } }), true)
  assert.equal(validateAppConfigSchema({ llm: { compactKeepPercent: 0 } }), false)
  assert.equal(validateAppConfigSchema({ llm: { compactThresholdPercent: 1.1 } }), false)
  assert.equal(validateAppConfigSchema({ llm: { memoryWarningThresholdPercent: 0.25 } }), true)
  for (const value of [0, 1.1, null, "0.15"]) assert.equal(validateAppConfigSchema({ llm: { memoryWarningThresholdPercent: value } }), false)
  assert.equal(validateAppConfigSchema({ vector: true }), false)
  assert.equal(validateAppConfigSchema({ channels: { qq: { type: 'qqbot', groupContextLimit: 51 } } }), false)
  assert.equal(validateAppConfigSchema({ channels: { qq: { type: 'qqbot', groupBatchWindowMs: 249 } } }), false)
  assert.equal(validateAppConfigSchema({ channels: { qq: { type: 'qqbot', groupBatchWindowMs: 0 } } }), true)
  assert.equal(validateAppConfigSchema({ channels: { qqbot: { groupContextLimit: 51 } } }), false)
  assert.equal(validateAppConfigSchema({ channels: { qqbot: { type: '', groupContextLimit: 51 } } }), false)
  assert.equal(validateAppConfigSchema({ channels: { qqbot: { type: ' matrix ', groupContextLimit: 51, homeserver: 'https://matrix.example' } } }), true)
  assert.equal(validateAppConfigSchema({ channels: { custom: { type: 'custom-platform', groupContextLimit: 51, extension: true } } }), true)
})

test('WebUI schema wrappers reuse the shared canonical schema objects without a duplicate copy', async () => {
  assert.deepEqual(schemas.MODELS_CONFIG_SCHEMA, sharedSchemas.MODELS_CONFIG_SCHEMA)
  assert.deepEqual(schemas.APP_CONFIG_SCHEMA, sharedSchemas.APP_CONFIG_SCHEMA)
  assert.deepEqual([...schemas.KNOWN_PROVIDER_TYPES], [...sharedSchemas.KNOWN_PROVIDER_TYPES])
  const wrapperSource = await readFile(path.join(webuiRoot, 'src/yamlConfigSchemas.ts'), 'utf8')
  assert.match(wrapperSource, /shared\/src\/configSchemas/)
  assert.doesNotMatch(wrapperSource, /Foxwarm models configuration|providerEntry|channelEntry/)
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
  assert.equal(schemas.agentRulesYamlModelUri('docs writer'), 'inmemory://foxwarm/system/agents/docs%20writer/foxwarm-agent-rules.yaml')
})

test('models schema accepts complete image pricing at provider and model level and rejects partial or extra rates', () => {
  const pricing = { input: 5, imageInput: 8, output: 30 }
  const provider = (imageGeneration, model = 'model-a') => ({ providers: { p: { providerType: 'openai-ws', models: [model], imageGeneration } } })
  const imageGeneration = { mode: 'separate', api: 'images', model: 'image-model', pricing }
  for (const document of [provider(imageGeneration), provider({ enabled: true }, { id: 'model-a', imageGeneration })]) {
    assert.equal(validateModelsSchema(document), true, JSON.stringify(validateModelsSchema.errors))
    assert.equal(validateSharedModelsSchema(document), true, JSON.stringify(validateSharedModelsSchema.errors))
  }
  for (const bad of [{ input: 5, output: 30 }, { ...pricing, cached: 1 }, { ...pricing, output: -1 }, { ...pricing, input: '5' }]) {
    const document = provider({ ...imageGeneration, pricing: bad })
    assert.equal(validateModelsSchema(document), false, JSON.stringify(bad))
    assert.equal(validateSharedModelsSchema(document), false, JSON.stringify(bad))
  }
})

test('models schema deliberately accepts current, legacy, custom, and backend-tolerant fixtures', () => {
  const fixtures = [
    {
      providers: {
        current: {
          providerType: 'openai-completions',
          models: [{ id: 'model-a', historyReasoningField: 'reasoning_content' }],
          historyReasoningField: 'reasoning',
          effort: { allowed: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'high' },
          webSearch: true,
          imageGeneration: { enabled: true, outputFormat: 'png' },
          extraHeaders: { nested: { supportedByLoader: true }, numeric: 42 },
          customExtension: { enabled: true },
        },
      },
    },
    {
      providers: {
        modelOverride: {
          providerType: 'openai-responses',
          asyncCompact: true,
          disallowEmptyResponse: false,
          sameProviderAs: 'primary',
          models: [{ id: 'model-a', upstreamModelId: 'external-model', sameModelAs: 'primary/model-a', webSearch: false, imageGeneration: true, asyncCompact: false, disallowEmptyResponse: true }],
        },
      },
    },
    {
      default: 'sticky',
      models: {
        legacy: { provider: 'anthropic', messageThreads: true, model: [{ id: 'model-a', messageThreads: false }] },
        sticky: { provider: 'session-hash', targets: ['legacy'] },
      },
    },
    {
      default: 'custom/model-a',
      providers: {
        custom: { providerType: 'anthropic', baseUrl: 'https://example.invalid', models: ['model-a'] },
      },
    },
    {
      providers: {
        precedence: { providerType: 'openai-completions', provider: 'failover', models: ['model-a'] },
      },
    },
    {
      default: 'fast',
      providers: {
        concrete: { providerType: 'openai-completions', models: ['model-a'] },
        fast: 'concrete/model-a',
      },
    },
  ]
  for (const fixture of fixtures) {
    assert.equal(validateModelsSchema(fixture), true, JSON.stringify(validateModelsSchema.errors))
    assert.equal(validateSharedModelsSchema(fixture), true, JSON.stringify(validateSharedModelsSchema.errors))
  }
  const invalidFixtures = [
    { providers: { empty: '   ' } },
    ...['', '   ', false, 123, null].flatMap(value => [
      { providers: { invalid: { models: [{ id: 'm', sameModelAs: value }] } } },
      { providers: { invalid: { sameProviderAs: value, models: ['m'] } } },
    ]),
    { providers: { invalid: { sameModelAs: 'other/m', models: ['m'] } } },
    { providers: { invalid: { models: [{ id: 'm', sameProviderAs: 'other' }] } } },
    { providers: { invalid: { providerType: 'session-hash', targets: ['leaf'], sameProviderAs: 'other' } } },
    ...['', '   ', false, 123, null].map(upstreamModelId => ({ providers: { invalid: { models: [{ id: 'model', upstreamModelId }] } } })),
    { providers: { invalid: { upstreamModelId: 'external', models: ['internal'] } } },
    { providers: { invalid: { providerType: 'session-hash', targets: ['leaf'], upstreamModelId: 'external' } } },
    ...['asyncCompact', 'disallowEmptyResponse'].map(field => ({ providers: { invalid: { models: [{ id: 'model', [field]: 'false' }] } } })),
    { providers: { invalid: { providerType: 'openai', models: ['model'], messageThreads: true } } },
    { providers: { invalid: { providerType: 'openai-responses', model: [{ id: 'model', messageThreads: false }] } } },
    { providers: { invalid: { providerType: 'anthropic', models: [{ id: 'model', messageThreads: 'true' }] } } },
    { providers: { invalid: { providerType: 'openai-completions', models: ['model'], historyReasoningField: 'other' } } },
    { providers: { invalid: { providerType: 'openai-responses', models: ['model'], historyReasoningField: 'reasoning' } } },
    { providers: { invalid: { providerType: 'openai-responses', models: [{ id: 'model', historyReasoningField: 'reasoning' }] } } },
    { providers: { invalid: { providerType: 'anthropic', model: [{ id: 'model', historyReasoningField: 'reasoning_content' }] } } },
    { providers: { invalid: { providerType: 'company-protocol', models: [{ id: 'model', historyReasoningField: 'reasoning' }] } } },
    { providers: { invalid: { providerType: 'company-protocol', baseUrl: 'https://example.invalid', models: ['model'] } } },
    { providers: { invalid: { provider: 'anthropic-compatible', baseUrl: 'https://example.invalid', models: ['model'] } } },
  ]
  for (const fixture of invalidFixtures) {
    assert.equal(validateModelsSchema(fixture), false)
    assert.equal(validateSharedModelsSchema(fixture), false)
  }
})

test('legacy virtual providers receive the same target and forbidden-field diagnostics', () => {
  const invalidFixtures = [
    { default: 'missing-providers' },
    { providers: { sticky: { provider: 'session-hash' } } },
    { providers: { route: { provider: 'failover', targets: ['one'] } } },
    { providers: { route: { provider: 'failover', targets: ['one', 'two'], baseUrl: 'https://forbidden.invalid' } } },
  ]
  for (const fixture of invalidFixtures) {
    assert.equal(validateModelsSchema(fixture), false)
  }
})

test('Monaco stays on the worker-compatible pinned release used by the real-worker E2E', async () => {
  // Compatibility probe: install monaco-editor@0.55.1, then run
  // `npm run test:setup-models-e2e`. The real marker test times out because
  // monaco-yaml@5.5.1 / monaco-worker-manager@2.0.1 falls back to the generic
  // editor worker, which reports a missing `doValidation` foreign method.
  const packageJson = JSON.parse(await readFile(path.join(webuiRoot, 'node_modules/monaco-editor/package.json'), 'utf8'))
  assert.equal(packageJson.version, '0.54.0')
})

test('models schema lists only known provider types and documents legacy readers', () => {
  const providerEntry = schemas.MODELS_CONFIG_SCHEMA.properties.providers.additionalProperties
  const provider = providerEntry.oneOf.find((entry) => entry.type === 'object')
  const alias = providerEntry.oneOf.find((entry) => entry.type === 'string')
  assert.equal(alias.pattern, '\\S')
  assert.deepEqual(provider.properties.providerType.anyOf[0].enum, [...schemas.KNOWN_PROVIDER_TYPES])
  assert.deepEqual(provider.properties.providerType.anyOf[1], { const: '' })
  assert.equal(provider.properties.provider.deprecated, true)
  assert.equal(provider.properties.model.deprecated, true)
  assert.equal(schemas.MODELS_CONFIG_SCHEMA.properties.models.deprecated, true)

  const sessionHashRule = provider.allOf[0].then
  const failoverRule = provider.allOf[1].then
  assert.equal(sessionHashRule.properties.targets.minItems, 1)
  assert.equal(failoverRule.properties.targets.minItems, 2)
  assert.equal(provider.properties.failureThreshold.minimum, 1)
  assert.equal(provider.properties.cooldownMs.minimum, 1)
  assert.equal(provider.properties.webSearch.oneOf.some((entry) => entry.type === 'boolean'), true)
  assert.deepEqual(provider.properties.effort.properties.allowed.items.enum, ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(provider.properties.effort.properties.default.enum, ['none', 'low', 'medium', 'high', 'xhigh', 'max'])
  const webSearchOptions = provider.properties.webSearch.oneOf.find((entry) => entry.type === 'object')
  assert.equal(webSearchOptions.properties.enabled.type, 'boolean')
  assert.deepEqual(webSearchOptions.properties.toolChoice.enum, ['auto', 'required'])
  assert.equal(provider.properties.imageGeneration.oneOf.some((entry) => entry.type === 'boolean'), true)
  const imageGenerationOptions = provider.properties.imageGeneration.oneOf.find((entry) => entry.type === 'object')
  assert.equal(imageGenerationOptions.properties.enabled.type, 'boolean')
  assert.deepEqual(imageGenerationOptions.properties.action.enum, ['auto', 'generate', 'edit'])
  assert.deepEqual(imageGenerationOptions.properties.quality.enum, ['auto', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(imageGenerationOptions.properties.background.enum, ['auto', 'opaque', 'transparent'])
  assert.deepEqual(imageGenerationOptions.properties.outputFormat.enum, ['png', 'jpeg', 'webp'])
  assert.equal(imageGenerationOptions.properties.outputCompression.minimum, 0)
  assert.equal(imageGenerationOptions.properties.outputCompression.maximum, 100)
  assert.equal(provider.allOf[0].then.not.anyOf.some((rule) => rule.required.includes('webSearch')), true)
  assert.equal(provider.allOf[0].then.not.anyOf.some((rule) => rule.required.includes('effort')), true)
  assert.equal(provider.allOf[0].then.not.anyOf.some((rule) => rule.required.includes('imageGeneration')), true)
  assert.equal(provider.allOf[0].then.not.anyOf.some((rule) => rule.required.includes('keepReasoningOnError')), true)
})

test('dynamic models suggestions use the current document; targets offer concrete keys and string aliases', () => {
  const parsed = completions.parseModelsYamlSuggestions(`
default: route
providers:
  one:
    providerType: openai-completions
    models: [model-a]
  many:
    providerType: anthropic
    models:
      - model-b
      - id: model-c
  custom:
    providerType: custom-protocol
  sticky:
    providerType: session-hash
    targets: [one]
  fast: one/model-a
  route:
    providerType: failover
    targets: [one, many/model-b]
`)
  // A single-model provider is offered by its qualified key; the bare provider key is only an alias.
  assert.deepEqual(parsed.concreteKeys, ['one/model-a', 'many/model-b', 'many/model-c', 'custom'])
  assert.deepEqual(parsed.targetKeys, ['one/model-a', 'many/model-b', 'many/model-c', 'custom', 'fast'])
  assert.deepEqual(parsed.modelKeys, ['one/model-a', 'many/model-b', 'many/model-c', 'custom', 'sticky', 'fast', 'route'])
  assert.deepEqual(parsed.historyModelKeys, ['one/model-a', 'many/model-b', 'many/model-c', 'custom'])
  assert.deepEqual(parsed.providerKeys, ['one', 'many', 'custom'])
})

test('invalid partial YAML returns null so the editor can retain its last valid suggestions', () => {
  assert.equal(completions.parseModelsYamlSuggestions('providers:\n  broken: [\n'), null)
  assert.equal(completions.parseModelsYamlSuggestions('providers:\n  one:\n    apiKey: *c\n'), null)
  assert.deepEqual(completions.getModelsCompletionKind(['default: rou'], 0), 'default')
  assert.deepEqual(completions.getModelsCompletionKind(['providers:', '  route:', '    targets:', '      - one'], 3), 'targets')
  assert.equal(completions.getModelsCompletionKind(['providers:', '  route:', '    providerType: failover'], 2), null)
})

test('YAML scalar completion words retain model punctuation', () => {
  assert.deepEqual(
    'default: gpt-5.6-sol/provider'.match(completions.YAML_SCALAR_WORD_PATTERN),
    ['default', 'gpt-5.6-sol/provider'],
  )
  assert.deepEqual(
    '    providerType: openai-completions # comment'.match(completions.YAML_SCALAR_WORD_PATTERN),
    ['providerType', 'openai-completions', 'comment'],
  )
})

test('provider model completion context uses only the current concrete provider and preserves scalar quotes', () => {
  const yaml = `providers:
  open:
    providerType: openai-completions
    baseUrl: https://open.test/v1
    apiKey: open-secret
    extraHeaders:
      X-Project: project-a
    models:
      - 'gpt-5.6/x'
  anthropic:
    providerType: anthropic
    apiKey: anthropic-secret
    models:
      - id: claude-
  route:
    providerType: failover
    targets: [open]
    models:
      - should-not-request
`
  const quotedStart = yaml.indexOf("'gpt-5.6/x'")
  const open = completions.getProviderModelCompletionContext(yaml, quotedStart + 5)
  assert.deepEqual(open, {
    providerKey: 'open',
    connection: {
      providerType: 'openai-completions',
      baseUrl: 'https://open.test/v1',
      apiKey: 'open-secret',
      extraHeaders: { 'X-Project': 'project-a' },
    },
    replaceStartOffset: quotedStart + 1,
    replaceEndOffset: quotedStart + "'gpt-5.6/x'".length - 1,
  })
  const anthropicOffset = yaml.indexOf('claude-') + 'claude-'.length
  assert.equal(completions.getProviderModelCompletionContext(yaml, anthropicOffset).providerKey, 'anthropic')
  assert.equal(completions.getProviderModelCompletionContext(yaml, yaml.indexOf('should-not-request') + 3), null)
  assert.equal(completions.getProviderModelCompletionContext(yaml, yaml.indexOf('targets:') + 2), null)
})

test('provider model completion context handles empty, partial, and legacy model values without stale fallback', () => {
  const current = `providers:
  partial:
    providerType: openai-responses
    models:
      - ft:gpt-5.6/
      - id:\x20
`
  const partialOffset = current.indexOf('ft:gpt-5.6/') + 'ft:gpt-5.6/'.length
  const partial = completions.getProviderModelCompletionContext(current, partialOffset)
  assert.equal(current.slice(partial.replaceStartOffset, partial.replaceEndOffset), 'ft:gpt-5.6/')
  const emptyOffset = current.indexOf('      - id: ') + '      - id: '.length
  const empty = completions.getProviderModelCompletionContext(current, emptyOffset)
  assert.equal(empty.providerKey, 'partial')
  assert.equal(empty.replaceStartOffset, empty.replaceEndOffset)

  const legacy = `models:
  old:
    provider: anthropic
    model:\x20
`
  const legacyOffset = legacy.indexOf('    model: ') + '    model: '.length
  assert.deepEqual(completions.getProviderModelCompletionContext(legacy, legacyOffset).connection, { providerType: 'anthropic' })
  assert.equal(completions.getProviderModelCompletionContext('providers:\n  broken: [\n', 20), null)

  const ambiguous = `providers:
  valid:
    providerType: openai
    apiKey: saved-looking-key
    models: [one]
  invalid:
    providerType: openai
    apiKey: [not, scalar]
    models: [two]
`
  assert.equal(completions.getProviderModelCompletionContext(ambiguous, ambiguous.indexOf('two') + 2), null)
  const duplicate = `providers:
  repeated:
    providerType: openai
    apiKey: first
    apiKey: second
    models: [three]
`
  assert.equal(completions.getProviderModelCompletionContext(duplicate, duplicate.indexOf('three') + 3), null)
})

test('provider model requests are completion-time only, cache successes and failures, and isolate connection changes', async () => {
  let provider
  const monaco = {
    languages: {
      CompletionItemKind: { Value: 12 },
      registerCompletionItemProvider(_language, value) {
        provider = value
        return { dispose() {} }
      },
    },
  }
  const calls = []
  let fail = false
  const support = completions.createModelsYamlCompletionProvider(monaco, async (connection) => {
    calls.push(connection)
    if (fail) throw new Error('unavailable')
    return ['gpt-5.6/x', 'gpt-5.6/x', 'ft:gpt-5.6']
  })
  assert.equal(calls.length, 0)

  const makeModel = (apiKey) => {
    const value = `providers:\n  open:\n    providerType: openai-completions\n    apiKey: ${apiKey}\n    models:\n      - gpt-5.\n`
    return {
      uri: { toString: () => schemas.MODELS_YAML_MODEL_URI },
      getLinesContent: () => value.split('\n'),
      getValue: () => value,
      getVersionId: () => 1,
      getOffsetAt: () => value.indexOf('gpt-5.') + 'gpt-5.'.length,
      getPositionAt(offset) {
        const before = value.slice(0, offset).split('\n')
        return { lineNumber: before.length, column: before.at(-1).length + 1 }
      },
    }
  }
  const position = { lineNumber: 6, column: 15 }
  const token = { isCancellationRequested: false }
  let result = await provider.provideCompletionItems(makeModel('first-secret'), position, { triggerKind: 0 }, token)
  assert.equal(calls.length, 1)
  assert.deepEqual(result.suggestions.map(item => item.label), ['gpt-5.6/x', 'ft:gpt-5.6'])
  assert.equal(result.suggestions[0].range.startColumn, 9)
  await provider.provideCompletionItems(makeModel('first-secret'), position, { triggerKind: 0 }, token)
  assert.equal(calls.length, 1)
  await provider.provideCompletionItems(makeModel('second-secret'), position, { triggerKind: 0 }, token)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].apiKey, 'second-secret')

  fail = true
  result = await provider.provideCompletionItems(makeModel('failure-secret'), position, { triggerKind: 0 }, token)
  assert.deepEqual(result.suggestions, [])
  await provider.provideCompletionItems(makeModel('failure-secret'), position, { triggerKind: 0 }, token)
  assert.equal(calls.length, 3)
  support.dispose()
})

test('provider model inflight requests merge and editor removal aborts late results', async () => {
  let provider
  const monaco = {
    languages: {
      CompletionItemKind: { Value: 12 },
      registerCompletionItemProvider(_language, value) {
        provider = value
        return { dispose() {} }
      },
    },
  }
  let calls = 0
  let release
  let aborted = false
  const support = completions.createModelsYamlCompletionProvider(monaco, (_connection, signal) => {
    calls += 1
    return new Promise((resolve, reject) => {
      release = resolve
      signal.addEventListener('abort', () => {
        aborted = true
        reject(new Error('aborted'))
      }, { once: true })
    })
  })
  const value = 'providers:\n  open:\n    providerType: openai\n    models:\n      - gpt\n'
  const model = {
    uri: { toString: () => schemas.MODELS_YAML_MODEL_URI },
    getLinesContent: () => value.split('\n'),
    getValue: () => value,
    getVersionId: () => 1,
    getOffsetAt: () => value.indexOf('gpt') + 3,
    getPositionAt: () => ({ lineNumber: 5, column: 9 }),
  }
  const token = { isCancellationRequested: false }
  const first = provider.provideCompletionItems(model, { lineNumber: 5, column: 12 }, { triggerKind: 0 }, token)
  const second = provider.provideCompletionItems(model, { lineNumber: 5, column: 12 }, { triggerKind: 0 }, token)
  assert.equal(calls, 1)
  release(['one'])
  assert.deepEqual((await first).suggestions.map(item => item.label), ['one'])
  assert.deepEqual((await second).suggestions.map(item => item.label), ['one'])

  const changedValue = value.replace('openai', 'openai-responses')
  const late = provider.provideCompletionItems({
    ...model,
    getValue: () => changedValue,
    getLinesContent: () => changedValue.split('\n'),
    getOffsetAt: () => changedValue.indexOf('gpt') + 3,
  }, { lineNumber: 5, column: 12 }, { triggerKind: 0 }, token)
  assert.equal(calls, 2)
  support.remove(schemas.MODELS_YAML_MODEL_URI)
  assert.equal(aborted, true)
  assert.deepEqual((await late).suggestions, [])
  support.dispose()
})


test('shared and editor schemas accept narrow model defaults and reject invalid settings at every scope', () => {
  const valid = {
    default: 'leaf/model',
    defaults: { contextLimit: 200000, maxOutput: 32768, providerImageOutputFormat: 'webp', imageInput: false },
    providers: { leaf: { imageInput: true, models: [{ id: 'model', maxOutput: 500, providerImageOutputFormat: 'jpeg', imageInput: false }] } },
  }
  for (const validate of [validateModelsSchema, validateSharedModelsSchema]) {
    assert.equal(validate(valid), true, JSON.stringify(validate.errors))
    for (const mutate of [
      raw => { raw.defaults = null },
      raw => { raw.defaults.apiKey = 'not-supported' },
      raw => { raw.defaults.contextLimit = 0 },
      raw => { raw.providers.leaf.contextLimit = false },
      raw => { raw.providers.leaf.maxOutput = 1.5 },
      raw => { raw.providers.leaf.models[0].maxOutput = null },
      raw => { raw.providers.leaf.models[0].contextLimit = '1000' },
      raw => { raw.providers.leaf.providerImageOutputFormat = 'png' },
      raw => { raw.providers.route = { providerType: 'session-hash', targets: ['leaf'], maxOutput: 500 } },
      raw => { raw.providers.route = { providerType: 'failover', targets: ['leaf', 'other'], providerImageOutputFormat: 'jpeg' } },
      raw => { raw.defaults.imageInput = 'false' },
      raw => { raw.providers.leaf.imageInput = 0 },
      raw => { raw.providers.leaf.models[0].imageInput = null },
      raw => { raw.providers.route = { providerType: 'session-hash', targets: ['leaf'], imageInput: false } },
      raw => { raw.providers.route = { providerType: 'failover', targets: ['leaf', 'other'], imageInput: true } },
    ]) {
      const candidate = structuredClone(valid); mutate(candidate)
      assert.equal(validate(candidate), false, JSON.stringify(candidate))
    }
  }
})


test('model pricing requires complete nonnegative rates at concrete leaves', () => {
  const rates = { cached: 0, input: 0.25, output: 1.5 }
  const leaf = pricing => ({ providers: { p: { models: [{ id: 'wire', pricing }] } } })
  assert.equal(validateModelsSchema(leaf(rates)), true)
  assert.equal(validateModelsSchema({ providers: { p: { pricing: rates } } }), true)
  for (const invalid of [null, {}, { input: 1 }, { ...rates, output: -1 }, { ...rates, output: '1' }, { ...rates, output: null }, { ...rates, fee: 1 }]) {
    assert.equal(validateModelsSchema(leaf(invalid)), false, JSON.stringify(invalid))
  }
  assert.equal(validateModelsSchema({ providers: { p: { models: ['wire'], pricing: rates } } }), false)
  assert.equal(validateModelsSchema({ providers: { p: { models: [] }, route: { providerType: 'session-hash', targets: ['p'], pricing: rates } } }), false)
  assert.equal(validateModelsSchema({ defaults: { pricing: rates }, providers: { p: {} } }), false)
})


test('history compatibility completions suggest whole configured concrete keys without provider requests', async () => {
  let provider
  const monaco = { languages: {
    CompletionItemKind: { Value: 12 },
    registerCompletionItemProvider(_language, value) { provider = value; return { dispose() {} } },
  } }
  const support = completions.createModelsYamlCompletionProvider(monaco, () => { throw new Error('must stay local') })
  for (const [field, expected] of [
    ['sameModelAs', ['primary/vendor/family/model', 'secondary/m']],
    ['sameProviderAs', ['primary', 'secondary']],
  ]) {
    const value = `providers:
  primary:
    models: [vendor/family/model]
  secondary:
    models:
      - id: m
        ${field}: pri
  virtual: primary/vendor/family/model
`
    const lines = value.split('\n')
    const index = lines.findIndex(line => line.includes(`${field}:`))
    const model = {
      uri: { toString: () => schemas.MODELS_YAML_MODEL_URI },
      getValue: () => value,
      getLinesContent: () => lines,
      getWordUntilPosition: () => ({ startColumn: lines[index].indexOf('pri') + 1, endColumn: lines[index].length + 1 }),
    }
    const result = await provider.provideCompletionItems(model, { lineNumber: index + 1, column: lines[index].length + 1 })
    assert.deepEqual(result.suggestions.map(item => item.insertText), expected)
    assert.equal(result.suggestions[0].range.startColumn, lines[index].indexOf('pri') + 1)
  }
  support.dispose()
})


test('models schema validates retry interval arrays at defaults, provider, model and virtual scopes', () => {
  const documents = (value) => [
    { defaults: { retryIntervalsMs: value }, providers: { p: {} } },
    { providers: { p: { retryIntervalsMs: value, models: ['m'] } } },
    { providers: { p: { models: [{ id: 'm', retryIntervalsMs: value }] } } },
    { providers: { route: { providerType: 'failover', targets: ['a', 'b'], retryIntervalsMs: value } } },
    { providers: { route: { providerType: 'session-hash', targets: ['a'], retryIntervalsMs: value } } },
  ]
  for (const value of [[0], [17000, 25000], [2147483647]]) {
    for (const document of documents(value)) assert.equal(validateModelsSchema(document), true)
  }
  for (const value of [null, 1000, '1000', true, [], {}, [null], [-1], [0.5], [2147483648], ['1000'], [true]]) {
    for (const document of documents(value)) assert.equal(validateModelsSchema(document), false)
  }
})
