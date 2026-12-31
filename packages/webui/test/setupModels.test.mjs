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
await esbuild.build({
  entryPoints: [path.join(root, 'src/setupModels.ts')],
  outfile: bundle,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})
const mod = await import(pathToFileURL(bundle).href)
test.after(() => rm(temp, { recursive: true, force: true }))

// Mirrors real KnownServiceRow.ToJson() shape (`protocols`, `protocolBaseUrls`, `extraHosts`).
const SYNTH_SERVICES = [
  {
    id: 'openai',
    name: 'OpenAI',
    group: 'popular',
    providerType: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    protocols: ['openai-responses', 'openai-ws', 'openai-completions'],
    requiresKey: true,
    keyPrefix: ['sk-proj-', 'sk-'],
    listModels: true,
    supports: ['perMessageEffort'],
    recommendedModels: ['synth-pro'],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    group: 'popular',
    providerType: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    protocols: ['anthropic'],
    requiresKey: true,
    keyPrefix: ['sk-ant-'],
    listModels: true,
    supports: ['perMessageEffort'],
    recommendedModels: ['claude-sonnet-5'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    group: 'popular',
    providerType: 'openai-completions',
    baseUrl: 'https://api.deepseek.com',
    protocols: ['openai-completions', 'anthropic'],
    protocolBaseUrls: {
      'openai-completions': 'https://api.deepseek.com',
      anthropic: 'https://api.deepseek.com/anthropic',
    },
    requiresKey: true,
    keyPrefix: ['sk-'],
    listModels: true,
    supports: [],
    recommendedModels: ['deepseek-chat'],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    group: 'more',
    providerType: 'openai-completions',
    baseUrl: 'https://api.moonshot.ai/v1',
    protocols: ['openai-completions'],
    region: 'global',
    requiresKey: true,
    keyPrefix: ['sk-'],
    listModels: true,
    supports: [],
    recommendedModels: ['kimi-k2'],
  },
  {
    id: 'kimi-cn',
    name: 'Kimi',
    group: 'more',
    region: 'china',
    regionOf: 'kimi',
    providerType: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    protocols: ['openai-completions'],
    requiresKey: true,
    keyPrefix: [],
    listModels: true,
    supports: [],
    recommendedModels: ['kimi-k2'],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    group: 'local',
    providerType: 'openai-completions',
    baseUrl: 'http://localhost:11434/v1',
    protocols: ['openai-completions'],
    requiresKey: false,
    keyPrefix: [],
    listModels: true,
    supports: [],
    recommendedModels: [],
  },
]

function diffLineCount(before, after) {
  const a = before.split('\n')
  const b = after.split('\n')
  let changed = Math.abs(a.length - b.length)
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) changed++
  }
  return changed
}

test('Overview recognizes request image limits and still lists custom provider fields', () => {
  const raw = `providers:
  relay:
    providerType: openai-responses
    maxRequestImageBytes: 1048576
    maxRequestImages: 8
    customFlag: true
    models: [m]
`
  assert.deepEqual(mod.inspectModelsYaml(raw).otherEntries, [
    { kind: 'providerExtra', key: 'relay', detail: 'customFlag' },
  ])
})

test('compactPrewarm is a known provider field and model overrides round-trip through YAML edits', () => {
  const raw = `default: p/m
providers:
  p:
    providerType: openai-responses
    compactPrewarm: busy
    models:
      - m
`
  const info = mod.inspectModelsYaml(raw)
  assert.equal(info.ok, true)
  assert.equal(info.providers.p.compactPrewarm, 'busy')
  assert.deepEqual(info.otherEntries, [])
  const updated = mod.updateProviderSettingsInYaml(raw, 'p', { compactPrewarm: 'always' })
  assert.match(updated, /compactPrewarm: always/)
  assert.equal(mod.inspectModelsYaml(updated).providers.p.compactPrewarm, 'always')
  assert.equal(mod.updateProviderSettingsInYaml(updated, 'p', { compactPrewarm: null }), raw.replace('    compactPrewarm: busy\n', ''))
  const withModel = mod.setModelFieldInYaml(raw, 'p', 'm', 'compactPrewarm', 'always')
  assert.match(withModel, /compactPrewarm: always/)
  assert.equal(mod.removeModelFieldInYaml(withModel, 'p', 'm', 'compactPrewarm'), raw)
})

test('provider idle Session lists preserve the distinction between inherited and empty', () => {
  const raw = `defaults:
  idleCompactSessions: &sessions ["*/main", "team/*"]
providers:
  a:
    idleCompactSessions: *sessions
    models: [m]
  b:
    models: [m]
`
  const info = mod.inspectModelsYaml(raw)
  assert.deepEqual(info.providers.a.idleCompactSessions, ['*/main', 'team/*'])
  assert.equal(info.providers.b.idleCompactSessions, undefined)
  const edited = mod.updateProviderSettingsInYaml(raw, 'b', { idleCompactSessions: [] })
  assert.deepEqual(mod.inspectModelsYaml(edited).providers.b.idleCompactSessions, [])
  assert.equal(mod.updateProviderSettingsInYaml(edited, 'b', { idleCompactSessions: null }), raw)
})

test('minimal one-line diff preserves comments, quotes, anchors and flow sequences verbatim', () => {
  const original = `# Top file comment
default: "relay/alpha-pro" # default comment
defaults:
  idleCompactMinutes: 55
providers:
  # Primary relay comment
  relay:
    baseUrl: https://relay.example/v1
    apiKey: \${secret:relay-key}
    extraFlags: [yes,no]
    models:
      - &shared
        id: shared-model
        contextLimit: 200000
      - id: "quoted-model" # inline model comment
        contextLimit: 200000 # keep trailing comment
        xCustomFlag: keep-me
  other:
    providerType: openai-responses
    baseUrl: https://other.example/v1
    apiKey: \${secret:other-key}
    models:
      - *shared
`
  // 1. Editing one scalar produces a 1-line diff, keeps trailing comment, keeps [yes,no] byte-identical.
  const edited = mod.setModelFieldInYaml(original, 'relay', 'quoted-model', 'contextLimit', 340000)
  assert.equal(diffLineCount(original, edited), 1, 'single scalar edit must produce a one-line diff')
  assert.match(edited, /contextLimit: 340000 # keep trailing comment/)
  assert.match(edited, /extraFlags: \[yes,no\]/)
  assert.match(edited, /default: "relay\/alpha-pro" # default comment/)
  assert.match(edited, /&shared/)
  assert.match(edited, /\*shared/)

  // 2. Updating default keeps double quotes and inline comment in a 1-line diff.
  const defEdited = mod.setSessionDefaultInYaml(edited, 'default', 'other/shared-model')
  assert.equal(diffLineCount(edited, defEdited), 1)
  assert.match(defEdited, /default: "other\/shared-model" # default comment/)
  assert.match(defEdited, /extraFlags: \[yes,no\]/)

  // 3. Removing a field from a 1-extra-key model collapses back while preserving quotes & inline comment.
  const twoKey = `providers:\n  p:\n    service: openai\n    models:\n      - id: "quoted-id" # keep me\n        contextLimit: 200000\n`
  const collapsed = mod.removeModelFieldInYaml(twoKey, 'p', 'quoted-id', 'contextLimit')
  assert.match(collapsed, /- "quoted-id" # keep me/)
  assert.doesNotMatch(collapsed, /contextLimit:/)
})

test('singular member sequences preserve their paths, quoting, and unrelated providers across edits and cleanup', () => {
  const yaml = `default: use
models:
  use: a/demo
  a:
    provider: 'openai-ws' # protocol
    model:
      - "quoted" # keep
      - id: demo
        contextLimit: 330000
        effort: {allowed: [low, high], default: high}
        extra: [a,b]
  b:
    models: [demo]
`
  const info = mod.inspectModelsYaml(yaml)
  assert.deepEqual(info.providers.a.modelIds, ['quoted', 'demo'])
  assert.equal(info.modelEditability['a/demo'].editable, true)
  const updated = mod.updateProviderSettingsInYaml(yaml, 'a', { providerType: 'openai-responses' })
  assert.equal(updated, yaml.replace('openai-ws', 'openai-responses'))
  const service = mod.updateProviderSettingsInYaml(updated, 'a', { service: 'openai', providerType: null })
  assert.doesNotMatch(service, /provider(Type)?:/)
  const promoted = mod.setModelFieldInYaml(yaml, 'a', 'quoted', 'maxOutput', 5000)
  assert.match(promoted, /- id: "quoted" # keep\n        maxOutput: 5000/)
  assert.equal(mod.removeModelFieldInYaml(promoted, 'a', 'quoted', 'maxOutput'), yaml)
  const edited = mod.setModelFieldInYaml(yaml, 'a', 'demo', 'contextLimit', 350000)
  assert.equal(edited, yaml.replace('330000', '350000'))
  const appended = mod.addModelsToProviderInYaml(edited, 'a', ['demo', 'new'])
  assert.equal(appended, edited.replace('  b:', '      - new\n  b:'))
  assert.equal(mod.removeModelFromProviderInYaml(appended, 'a', 'new'), edited)
  const cleaned = mod.applyRedundantCleanupInYaml(edited, [
    { scope: 'model', providerKey: 'a', modelId: 'demo', field: 'effort' },
  ])
  assert.equal(cleaned, edited.replace(/^ +effort: .*\n/m, ''))
})

test('singular lists honor shared nodes, plural precedence and scalar compatibility', () => {
  const yaml = `providers:
  a:
    provider: &proto openai-ws
    model: &rows [{id: shared, contextLimit: 1234}]
  b:
    provider: *proto
    model: *rows
  c:
    models: [active]
    model: [ignored]
  d:
    model: legacy
`
  const info = mod.inspectModelsYaml(yaml)
  for (const key of ['a', 'b']) {
    assert.equal(info.modelEditability[`${key}/shared`].editable, false)
    assert.equal(mod.updateProviderSettingsInYaml(yaml, key, { providerType: 'anthropic' }), yaml)
    assert.equal(mod.setModelFieldInYaml(yaml, key, 'shared', 'contextLimit', 5000), yaml)
    assert.equal(mod.removeModelFieldInYaml(yaml, key, 'shared', 'contextLimit'), yaml)
    assert.equal(mod.removeModelFromProviderInYaml(yaml, key, 'shared'), yaml)
    assert.equal(mod.addModelsToProviderInYaml(yaml, key, ['new']), yaml)
  }
  assert.deepEqual(info.providers.c.modelIds, ['active'])
  assert.equal(mod.setModelFieldInYaml(yaml, 'c', 'ignored', 'contextLimit', 5000), yaml)
  assert.equal(info.modelEditability['d/legacy'].editable, false)
  assert.equal(mod.setModelFieldInYaml(yaml, 'd', 'legacy', 'contextLimit', 5000), yaml)
})

test('anchored rows, aliases, models:*rows, scalar models and model: compat are never corrupted', () => {
  const yaml = `defaults:
  contextLimit: 200000
providers:
  a:
    providerType: openai-responses
    baseUrl: https://a.example/v1
    apiKey: k1
    models:
      - &shared
        id: demo
        contextLimit: 200000
        xKeep: 1
  b:
    providerType: openai-responses
    baseUrl: https://b.example/v1
    apiKey: k2
    contextLimit: 300000
    models:
      - *shared
      - other
  c:
    providerType: openai-completions
    baseUrl: https://c.example/v1
    apiKey: k3
    models: legacy-single
  d:
    providerType: openai-completions
    baseUrl: https://d.example/v1
    apiKey: k4
    model: compat-single
`
  const outline = mod.inspectModelsYaml(yaml)
  assert.equal(outline.ok, true)
  assert.equal(outline.modelEditability['a/demo'].editable, false)
  assert.equal(outline.modelEditability['a/demo'].reason, 'shared-anchor')
  assert.equal(outline.modelEditability['b/demo'].editable, false)
  assert.equal(outline.modelEditability['b/demo'].reason, 'alias')
  assert.equal(outline.modelEditability['b/other'].editable, true)
  assert.equal(outline.providers.c.modelsForm, 'scalar')
  assert.equal(outline.providers.d.modelsForm, 'compat-model')

  // Cleanup refuses to mutate the shared anchored row &shared.
  const cleaned = mod.applyRedundantCleanupInYaml(yaml, [
    { scope: 'model', providerKey: 'a', modelId: 'demo', field: 'contextLimit', value: 200000, fallbackSource: 'defaults' },
  ])
  assert.equal(cleaned, yaml)

  // Adding models refuses to rebuild scalar `models: legacy-single` or compat `model: compat-single`.
  assert.equal(mod.addModelsToProviderInYaml(yaml, 'c', ['extra']), yaml)
  assert.equal(mod.addModelsToProviderInYaml(yaml, 'd', ['extra']), yaml)
})

test('pasted :8080 curl and Kimi .cn preserve exact endpoint; protocols and .env lines parse cleanly', () => {
  // 1. Pasted localhost:8080 curl must NOT turn into Ollama :11434.
  const localCurl = mod.parsePastedInput(
    `curl http://localhost:8080/v1/chat/completions -H "Authorization: Bearer sk-local-8080-token"`,
    SYNTH_SERVICES
  )
  assert.equal(localCurl?.kind, 'url')
  assert.equal(localCurl?.service, null)
  assert.equal(localCurl?.baseUrl, 'http://localhost:8080/v1')
  assert.equal(localCurl?.providerType, 'openai-completions')
  assert.equal(localCurl?.apiKey, 'sk-local-8080-token')

  // 2. Each Kimi site matches its own row: api.moonshot.cn must NOT turn into api.moonshot.ai.
  const kimiCn = mod.parsePastedInput('https://api.moonshot.cn/v1', SYNTH_SERVICES)
  assert.equal(kimiCn?.kind, 'url')
  assert.equal(kimiCn?.service?.id, 'kimi-cn')
  assert.equal(kimiCn?.baseUrl, 'https://api.moonshot.cn/v1')
  assert.equal(mod.parsePastedInput('https://api.moonshot.ai/v1', SYNTH_SERVICES)?.service?.id, 'kimi')

  // 3. Exact OpenAI Chat Completions curl matches OpenAI AND keeps Chat Completions protocol.
  const openaiChat = mod.parsePastedInput(
    `curl https://api.openai.com/v1/chat/completions -H "Authorization: Bearer sk-proj-abc123456"`,
    SYNTH_SERVICES
  )
  assert.equal(openaiChat?.kind, 'url')
  assert.equal(openaiChat?.service?.id, 'openai')
  assert.equal(openaiChat?.providerType, 'openai-completions')

  // 4. Exact DeepSeek Anthropic URL matches DeepSeek AND keeps anthropic protocol.
  const dsAnthropic = mod.parsePastedInput('https://api.deepseek.com/anthropic/v1/messages', SYNTH_SERVICES)
  assert.equal(dsAnthropic?.kind, 'url')
  assert.equal(dsAnthropic?.service?.id, 'deepseek')
  assert.equal(dsAnthropic?.providerType, 'anthropic')

  // 5. serviceAllProtocols reads server `protocols` field (3 for OpenAI, 2 for DeepSeek).
  assert.deepEqual(mod.serviceAllProtocols(SYNTH_SERVICES.find((s) => s.id === 'openai')), [
    'openai-responses',
    'openai-ws',
    'openai-completions',
  ])
  assert.deepEqual(mod.serviceAllProtocols(SYNTH_SERVICES.find((s) => s.id === 'deepseek')), [
    'openai-completions',
    'anthropic',
  ])

  // 6. Multi-line .env and single `export VAR=...` are parsed line-by-line without concatenation.
  const multiEnv = mod.parsePastedInput(
    `OPENAI_API_KEY="sk-env-secret-123456"\nOPENAI_BASE_URL=https://gateway.example/v1\n`,
    SYNTH_SERVICES
  )
  assert.equal(multiEnv?.kind, 'url')
  assert.equal(multiEnv?.baseUrl, 'https://gateway.example/v1')
  assert.equal(multiEnv?.apiKey, 'sk-env-secret-123456')

  const singleExport = mod.parsePastedInput(`export OPENAI_API_KEY=sk-proj-export-99887766`, SYNTH_SERVICES)
  assert.equal(singleExport?.kind, 'service-key')
  assert.equal(singleExport?.service.id, 'openai')
  assert.equal(singleExport?.apiKey, 'sk-proj-export-99887766')
})

test('provider, alias and advisor collisions are refused; undeclared providerType stays undeclared', () => {
  const yaml = `default: main/m1
providers:
  main:
    baseUrl: https://main.example/v1
    apiKey: k1
    models:
      - m1
  advisor:
    providerType: failover
    targets:
      - main/m1
  fast: main/m1
`
  const outline = mod.inspectModelsYaml(yaml)
  assert.equal(outline.ok, true)
  assert.equal(outline.advisorConflict, true)
  assert.deepEqual(outline.allEntryKeys, ['main', 'advisor', 'fast'])

  // Adding a provider colliding with an existing alias or virtual route is a no-op.
  assert.equal(
    mod.addProviderToYaml(yaml, {
      providerKey: 'fast',
      providerType: 'openai-responses',
      baseUrl: 'https://fast.example/v1',
      apiKey: 'k2',
      models: ['m2'],
    }),
    yaml
  )
  // Setting advisor alias refuses to overwrite the existing `advisor` failover route.
  assert.equal(mod.setAliasInYaml(yaml, 'advisor', 'main/m1'), yaml)

  // Delta-only provider update keeps undeclared providerType undeclared.
  const updated = mod.updateProviderSettingsInYaml(yaml, 'main', { contextLimit: 300000 })
  assert.match(updated, /contextLimit: 300000/)
  assert.doesNotMatch(updated.split('advisor:')[0], /providerType:/)
  // Empty patch produces byte-identical output.
  assert.equal(mod.updateProviderSettingsInYaml(yaml, 'main', {}), yaml)
})

test('export DEEPSEEK_API_KEY beats generic sk- prefix; multi-group .env never mixes URL and key; extraHeaders keep numbers/booleans', () => {
  // Variable name decides service before generic `sk-` prefix.
  const ds = mod.parsePastedInput('export DEEPSEEK_API_KEY=sk-test-deepseek-synth', SYNTH_SERVICES)
  assert.equal(ds?.kind, 'service-key')
  assert.equal(ds?.service.id, 'deepseek')
  assert.equal(ds?.apiKey, 'sk-test-deepseek-synth')

  // Multi-group `.env` must never combine OpenAI's URL with Anthropic's key.
  const multi = mod.parsePastedInput(
    'OPENAI_BASE_URL=https://proxy.example/v1\nANTHROPIC_API_KEY=sk-ant-synth-123456\n',
    SYNTH_SERVICES
  )
  assert.equal(multi?.kind, 'env-ambiguous')
  assert.equal(multi?.choices.length, 2)
  assert.equal(multi?.choices[0].kind, 'url')
  assert.equal(multi?.choices[0].baseUrl, 'https://proxy.example/v1')
  assert.equal(multi?.choices[0].apiKey, undefined)
  assert.equal(multi?.choices[1].kind, 'service-key')
  assert.equal(multi?.choices[1].service.id, 'anthropic')
  assert.equal(multi?.choices[1].apiKey, 'sk-ant-synth-123456')

  // Numeric and boolean extraHeaders + aliased baseUrl: *endpoint are preserved on inspect.
  const headerYaml = `x-endpoint: &endpoint https://gw.example/v1
default: gw/m1
providers:
  gw:
    providerType: openai-completions
    baseUrl: *endpoint
    apiKey: k1
    extraHeaders:
      X-Int: 42
      X-Bool: true
      X-Str: test
    models:
      - m1
`
  const outline = mod.inspectModelsYaml(headerYaml)
  assert.equal(outline.ok, true)
  assert.equal(outline.providers.gw.baseUrl, 'https://gw.example/v1')
  assert.equal(outline.providers.gw.fieldEditability.baseUrl.editable, false)
  assert.deepEqual(outline.providers.gw.extraHeaders, { 'X-Int': 42, 'X-Bool': true, 'X-Str': 'test' })
})

test('field-level anchors, anchored id, models:&rows definition side, providers:*t, and block-scalar splice are safe', () => {
  // 1. Field-level anchors: contextLimit: &window, apiKey: &key, pricing: &rates, id: &identifier
  const fieldAnchorsYaml = `default: a/m
providers:
  a:
    providerType: openai-completions
    baseUrl: https://a.example/v1
    apiKey: &key sk-shared-key
    models:
      - id: &identifier m
        contextLimit: &window 200000
        maxOutput: 8192
        pricing: &rates
          input: 1
          cached: 0.5
          output: 2
      - id: n
        contextLimit: *window
        pricing: *rates
  b:
    providerType: openai-completions
    baseUrl: https://b.example/v1
    apiKey: *key
    models:
      - *identifier
`
  const outline = mod.inspectModelsYaml(fieldAnchorsYaml)
  assert.equal(outline.ok, true)
  assert.equal(outline.providers.a.fieldEditability.apiKey.editable, false)
  assert.equal(outline.providers.b.fieldEditability.apiKey.editable, false)
  assert.equal(outline.modelFieldEditability['a/m'].contextLimit.editable, false)
  assert.equal(outline.modelFieldEditability['a/n'].contextLimit.editable, false)
  assert.equal(outline.modelFieldEditability['a/m'].pricing.editable, false)
  assert.equal(outline.modelFieldEditability['a/m'].id.editable, false)
  assert.equal(outline.modelFieldEditability['a/m'].maxOutput.editable, true)
  assert.equal(outline.modelRemovable['a/m'], false)

  // Editing any anchored/aliased field is refused (returns raw unchanged).
  assert.equal(mod.setModelFieldInYaml(fieldAnchorsYaml, 'a', 'm', 'contextLimit', 345678), fieldAnchorsYaml)
  assert.equal(mod.setModelFieldInYaml(fieldAnchorsYaml, 'a', 'm', 'pricing', { input: 9, cached: 4, output: 18 }), fieldAnchorsYaml)
  assert.equal(mod.updateProviderSettingsInYaml(fieldAnchorsYaml, 'a', { apiKey: 'new-key' }), fieldAnchorsYaml)

  // Resetting the ONLY override on a model with `id: &identifier m` removes the override
  // WITHOUT collapsing to scalar so `&identifier` stays intact and valid.
  const idAnchorOnlyYaml = `default: a/m
providers:
  a:
    providerType: openai-completions
    baseUrl: https://a.example/v1
    apiKey: k1
    models:
      - id: &identifier m
        maxOutput: 8192
  b:
    providerType: openai-completions
    baseUrl: https://b.example/v1
    apiKey: k2
    models:
      - *identifier
`
  const afterReset = mod.removeModelFieldInYaml(idAnchorOnlyYaml, 'a', 'm', 'maxOutput')
  assert.match(afterReset, /id:\s*&identifier\s+m/)
  assert.doesNotMatch(afterReset, /maxOutput/)
  assert.equal(mod.inspectModelsYaml(afterReset).ok, true)

  // 2. `providers: *t` at root: displayed read-only, Add provider refused (must not replace map).
  const rootAliasYaml = `template: &t
  a:
    providerType: openai-completions
    baseUrl: https://a.example/v1
    apiKey: k1
    models:
      - m1
default: a/m1
providers: *t
`
  const rootAliasOutline = mod.inspectModelsYaml(rootAliasYaml)
  assert.equal(rootAliasOutline.ok, true)
  assert.equal(rootAliasOutline.providersEditability.editable, false)
  assert.deepEqual(rootAliasOutline.providerOrder, ['a'])
  assert.equal(
    mod.addProviderToYaml(rootAliasYaml, {
      providerKey: 'b',
      providerType: 'openai-completions',
      baseUrl: 'https://b.example/v1',
      apiKey: 'k2',
      models: ['m2'],
    }),
    rootAliasYaml
  )

  // 3. Anchored definition side of `models: &rows`: modelsEditability is false, addModels refused.
  const anchoredSeqYaml = `default: a/m
providers:
  a:
    providerType: openai-completions
    baseUrl: https://a.example/v1
    apiKey: k1
    models: &rows
      - m
      - n
  b:
    providerType: openai-completions
    baseUrl: https://b.example/v1
    apiKey: k2
    models: *rows
`
  const anchoredSeqOutline = mod.inspectModelsYaml(anchoredSeqYaml)
  assert.equal(anchoredSeqOutline.ok, true)
  assert.equal(anchoredSeqOutline.providers.a.modelsEditability.editable, false)
  assert.equal(mod.addModelsToProviderInYaml(anchoredSeqYaml, 'a', ['extra']), anchoredSeqYaml)

  // 4. Block-scalar splice (`apiKey: >- # comment`): must not swallow newline or corrupt next key.
  const blockScalarYaml = `default: a/m
providers:
  a:
    providerType: openai-completions
    baseUrl: https://a.example/v1
    apiKey: >- # comment
      old-secret-value
    models: [m]
`
  const afterBlockReplace = mod.updateProviderSettingsInYaml(blockScalarYaml, 'a', { apiKey: 'replacement' })
  const blockCheck = mod.inspectModelsYaml(afterBlockReplace)
  assert.equal(blockCheck.ok, true, `block-scalar replacement must produce valid YAML, got:\n${afterBlockReplace}`)
  assert.equal(blockCheck.providers.a.apiKey, 'replacement')
  assert.deepEqual(blockCheck.providers.a.modelIds, ['m'])
})

test('YAML editor model-ID completion forwards service:, providerKey, protocol, baseUrl alias and extraHeaders', async () => {
  const compBundle = path.join(temp, 'modelsYamlCompletions.cjs')
  await esbuild.build({
    entryPoints: [path.join(root, 'src/modelsYamlCompletions.ts')],
    outfile: compBundle,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    logLevel: 'silent',
    external: ['@codemirror/*'],
  })
  const compMod = await import(pathToFileURL(compBundle).href)

  // Service shorthand with secret reference and numeric/boolean extraHeaders
  const serviceYaml = `default: ds/deepseek-chat
providers:
  ds:
    service: deepseek
    apiKey: '\${secret:ds-key}'
    extraHeaders:
      X-Int: 42
      X-Bool: true
    models:
      - deepseek-chat
`
  const offset = serviceYaml.indexOf('deepseek-chat', serviceYaml.indexOf('models:')) + 5
  const ctx = compMod.getProviderModelCompletionContext(serviceYaml, offset)
  assert.ok(ctx, 'completion context found for service: provider')
  assert.equal(ctx.providerKey, 'ds')
  assert.deepEqual(ctx.connection, {
    service: 'deepseek',
    apiKey: '${secret:ds-key}',
    extraHeaders: { 'X-Int': 42, 'X-Bool': true },
  })
  assert.equal('providerType' in ctx.connection, false, 'must not invent providerType: openai for service: deepseek')

  // Service + explicit alternate protocol (e.g. DeepSeek Anthropic)
  const altProtoYaml = `providers:
  ds:
    service: deepseek
    providerType: anthropic
    apiKey: '\${secret:ds-key}'
    models:
      - deepseek-chat
`
  const altOffset = altProtoYaml.indexOf('deepseek-chat') + 4
  const altCtx = compMod.getProviderModelCompletionContext(altProtoYaml, altOffset)
  assert.deepEqual(altCtx?.connection, {
    service: 'deepseek',
    providerType: 'anthropic',
    apiKey: '${secret:ds-key}',
  })

  // Aliased baseUrl: *endpoint resolves in completion
  const aliasUrlYaml = `x-ep: &ep https://relay.example/v1
providers:
  relay:
    providerType: openai-completions
    baseUrl: *ep
    apiKey: k1
    models:
      - custom-m
`
  const aliasOffset = aliasUrlYaml.indexOf('custom-m') + 4
  const aliasCtx = compMod.getProviderModelCompletionContext(aliasUrlYaml, aliasOffset)
  assert.deepEqual(aliasCtx?.connection, {
    providerType: 'openai-completions',
    baseUrl: 'https://relay.example/v1',
    apiKey: 'k1',
  })

  // A merged address is the one the request names, not the default the entry would have without it.
  const mergedYaml = 'base: &base {baseUrl: "https://relay.example/a%2Fb/v1", apiKey: k1}\nproviders:\n  relay:\n    <<: *base\n    providerType: openai-completions\n    models: [relay-m]\n'
  assert.deepEqual(compMod.getProviderModelCompletionContext(mergedYaml, mergedYaml.indexOf('relay-m') + 3)?.connection, {
    providerType: 'openai-completions',
    baseUrl: 'https://relay.example/a%2Fb/v1',
    apiKey: 'k1',
  })

  // Legacy provider omitting apiKey includes providerKey so backend can match saved fallback
  const legacyYaml = `providers:
  legacy:
    providerType: openai-completions
    baseUrl: https://gw.example/v1
    models:
      - legacy-m
`
  const legacyOffset = legacyYaml.indexOf('legacy-m') + 4
  const legacyCtx = compMod.getProviderModelCompletionContext(legacyYaml, legacyOffset)
  assert.deepEqual(legacyCtx?.connection, {
    providerKey: 'legacy',
    providerType: 'openai-completions',
    baseUrl: 'https://gw.example/v1',
  })
})

test('model connection overrides are read, written and reset on the model object only', () => {
  const raw = `providers:
  relay:
    service: openai
    apiKey: \${secret:relay-key}
    extraHeaders:
      X-Team: core
    models:
      - plain # keep plain
      - id: tuned
        contextLimit: 100000
`
  const before = mod.inspectModelsYaml(raw)
  assert.deepEqual(before.modelConnections, {})
  assert.equal(mod.hasConnectionOverride(before.modelConnections['relay/plain']), false)

  const withUrl = mod.setModelConnectionInYaml(raw, 'relay', 'plain', {
    baseUrl: 'https://other.example/v1',
    apiKey: '${secret:relay-plain-key}',
  })
  assert.match(withUrl, /- id: plain # keep plain\n\s+baseUrl: "https:\/\/other\.example\/v1"\n\s+apiKey: "\$\{secret:relay-plain-key\}"\n\s+- id: tuned/)
  const after = mod.inspectModelsYaml(withUrl)
  assert.deepEqual(after.modelConnections['relay/plain'], {
    baseUrl: 'https://other.example/v1',
    apiKey: '${secret:relay-plain-key}',
  })
  assert.equal(after.providers.relay.apiKey, '${secret:relay-key}')
  assert.equal(after.providers.relay.baseUrl, undefined)

  // Removing one field keeps the other; removing both collapses back to the bare ID.
  const keyOnly = mod.setModelConnectionInYaml(withUrl, 'relay', 'plain', { baseUrl: null })
  assert.deepEqual(mod.inspectModelsYaml(keyOnly).modelConnections['relay/plain'], { apiKey: '${secret:relay-plain-key}' })
  assert.equal(mod.setModelConnectionInYaml(withUrl, 'relay', 'plain', { baseUrl: null, apiKey: null }), raw)

  // A model that already has other fields keeps them across set and reset.
  const tuned = mod.setModelConnectionInYaml(raw, 'relay', 'tuned', { apiKey: 'sk-direct' })
  assert.match(tuned, /contextLimit: 100000\n\s+apiKey: sk-direct/)
  assert.equal(mod.setModelConnectionInYaml(tuned, 'relay', 'tuned', { apiKey: null }), raw)
  // Empty strings are never written.
  assert.equal(mod.setModelConnectionInYaml(raw, 'relay', 'tuned', { baseUrl: '', apiKey: '' }), raw)
})

test('model test requests merge the model connection over the provider draft', () => {
  const effectiveProvider = { serviceDeclared: 'openai', providerType: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }
  const rawProvider = { apiKey: '${secret:relay-key}', extraHeaders: { 'X-Team': 'core', 'X-Mode': 'a' } }
  const base = { providerKey: 'relay', modelId: 'fast', upstreamModelId: 'gpt-fast', rawProvider, effectiveProvider }

  // Key only: the provider's service and protocol stay.
  assert.deepEqual(mod.buildModelTestRequest({ ...base, connection: { apiKey: '${secret:fast-key}' } }), {
    providerKey: 'relay',
    modelId: 'fast',
    model: 'gpt-fast',
    service: 'openai',
    providerType: 'openai-responses',
    apiKey: '${secret:fast-key}',
    extraHeaders: { 'X-Team': 'core', 'X-Mode': 'a' },
  })

  // URL only: no service, the provider key is forwarded, model headers win per name.
  assert.deepEqual(
    mod.buildModelTestRequest({
      ...base,
      connection: { baseUrl: 'https://other.example/v1', extraHeaders: { 'X-Mode': 'b' } },
    }),
    {
      providerKey: 'relay',
      modelId: 'fast',
      model: 'gpt-fast',
      providerType: 'openai-responses',
      baseUrl: 'https://other.example/v1',
      apiKey: '${secret:relay-key}',
      extraHeaders: { 'X-Team': 'core', 'X-Mode': 'b' },
    }
  )

  // Without a service the provider URL is sent; a keyless provider sends no key; the local ID is the fallback model.
  const keyless = mod.buildModelTestRequest({
    ...base,
    upstreamModelId: '',
    rawProvider: {},
    effectiveProvider: { serviceDeclared: null, providerType: 'openai-completions', baseUrl: 'http://127.0.0.1:9/v1' },
    connection: undefined,
  })
  assert.deepEqual(keyless, {
    providerKey: 'relay',
    modelId: 'fast',
    model: 'fast',
    providerType: 'openai-completions',
    baseUrl: 'http://127.0.0.1:9/v1',
  })
  assert.equal(mod.secretNameForModel('Relay', 'gpt-5.1/fast'), 'relay-gpt-5-1-fast-key')
})

test('a key prefix several services share asks whose key it is; a distinctive one is recognized', () => {
  const generic = 'sk-' + 'a1'.repeat(16)
  const choice = mod.parsePastedInput(generic, SYNTH_SERVICES)
  assert.equal(choice?.kind, 'key-choice')
  assert.deepEqual(choice.services.map((s) => s.id), ['openai', 'deepseek', 'kimi'])
  assert.equal(choice.apiKey, generic)
  // The same key under a name that says nothing about the service is just as unclear.
  assert.equal(mod.parsePastedInput(`LLM_API_KEY=${generic}`, SYNTH_SERVICES)?.kind, 'key-choice')
  for (const [text, id] of [['sk-proj-synthetic-1234', 'openai'], ['sk-ant-synthetic-1234', 'anthropic'],
    [`MOONSHOT_API_KEY=${generic}`, 'kimi'], [`OPENAI_API_KEY=${generic}`, 'openai']]) {
    const detected = mod.parsePastedInput(text, SYNTH_SERVICES)
    assert.equal(detected?.kind, 'service-key', text)
    assert.equal(detected.service.id, id)
  }
})

test('a service with two sites starts on the one the interface language suggests', () => {
  const kimi = SYNTH_SERVICES.find((s) => s.id === 'kimi')
  assert.deepEqual(mod.serviceSites(kimi, SYNTH_SERVICES).map((s) => s.id), ['kimi-cn', 'kimi'])
  assert.equal(mod.defaultServiceSite(kimi, SYNTH_SERVICES, 'zh-CN').id, 'kimi-cn')
  assert.equal(mod.defaultServiceSite(kimi, SYNTH_SERVICES, 'en').id, 'kimi')
  const openai = SYNTH_SERVICES.find((s) => s.id === 'openai')
  assert.equal(mod.defaultServiceSite(openai, SYNTH_SERVICES, 'zh-CN').id, 'openai')
})

test('unique secret names keep room for the numeric suffix', async () => {
  const urls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    urls.push(url)
    const taken = urls.length < 3
    return new Response(JSON.stringify(taken ? { code: 'secret_exists' } : {}), { status: taken ? 409 : 200 })
  }
  try {
    const base = mod.secretNameForModel('relay-provider-with-a-long-name', 'vendor/some-really-long-model-identifier-2026')
    assert(base.length >= 64)
    const result = await mod.createUniqueSecret('/api', base, 'sk-synthetic')
    assert.equal(result.ok, true)
    assert.equal(new Set(urls).size, 3)
    assert.match(result.name, /-3$/)
    assert(result.name.length <= 64)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('model test requests use the configured provider URL, not the decoded preview URL', () => {
  const body = mod.buildModelTestRequest({
    providerKey: 'relay',
    modelId: 'fast',
    upstreamModelId: 'fast',
    rawProvider: { baseUrl: 'https://gw.example/provider%2Ftenant', apiKey: 'sk-provider' },
    effectiveProvider: { serviceDeclared: null, providerType: 'openai-responses', baseUrl: 'https://gw.example/provider/tenant' },
    connection: { apiKey: '${secret:fast-key}' },
  })
  assert.equal(body.baseUrl, 'https://gw.example/provider%2Ftenant')
  assert.equal(body.apiKey, '${secret:fast-key}')
})

test('model URLs follow the server rule for http(s) URLs', () => {
  for (const ok of ['http://127.0.0.1:8080/v1', 'https://api.example.com/v1', ' https://api.example.com ', 'HTTPS://api.example.com/v1']) {
    assert.equal(mod.isConfigHttpUrl(ok), true, ok)
  }
  for (const bad of [
    '',
    'api.example.com/v1',
    'ftp://api.example.com',
    'https://api.example.com/v1?version=2',
    'https://api.example.com/v1?',
    'https://api.example.com/v1#frag',
    'https://user:pass@api.example.com/v1',
    'https://user@api.example.com/v1',
    'https://api.example.com\\v1',
    'https://api.example.com/v\u00011',
  ]) {
    assert.equal(mod.isConfigHttpUrl(bad), false, JSON.stringify(bad))
  }
})

test('latest guards drop work that a newer start, cancel or close superseded', () => {
  const guard = mod.createLatestGuard()
  const first = guard.begin()
  assert.equal(guard.isCurrent(first), true)
  const second = guard.begin()
  assert.equal(guard.isCurrent(first), false)
  assert.equal(guard.isCurrent(second), true)
  guard.invalidate()
  assert.equal(guard.isCurrent(second), false)
})

test('model connections flag YAML merge keys on the model, the provider or their headers', () => {
  const raw = `shared: &shared
  apiKey: synthetic-model-key
headers: &headers
  X-Test: model
providers:
  merged-model:
    baseUrl: https://provider.example/v1
    models:
      - id: fast
        baseUrl: https://model.example/v1
        <<: *shared
      - id: headers
        extraHeaders:
          <<: *headers
      - plain
  merged-provider:
    <<: *shared
    baseUrl: https://provider.example/v1
    models:
      - bare
  merged-provider-headers:
    baseUrl: https://provider.example/v1
    extraHeaders:
      <<: *headers
    models:
      - bare
  direct:
    baseUrl: https://provider.example/v1
    models:
      - id: own
        apiKey: synthetic-own-key
`
  const c = mod.inspectModelsYaml(raw).modelConnections
  assert.equal(c['merged-model/fast'].merged, true)
  assert.equal(c['merged-model/headers'].merged, true)
  assert.equal(c['merged-model/plain'], undefined)
  assert.deepEqual(c['merged-provider/bare'], { merged: true })
  assert.deepEqual(c['merged-provider-headers/bare'], { merged: true })
  assert.deepEqual(c['direct/own'], { apiKey: 'synthetic-own-key' })
})

test('platform context edits preserve tenant declarations, comments and unrelated settings', () => {
  const base = '# my routes\r\nproviders: {fast: cloud/chat}\r\n'
  const key = 'cloud/chat'
  const set = (raw, value) => mod.setPlatformContextLimitInYaml(raw, key, value)
  const added = set(base, 150000)
  const outline = mod.inspectModelsYaml(added, true)
  assert.equal(outline.platformContextLimits.get(key), 150000)
  assert.deepEqual(outline.otherEntries, [])
  assert.equal(set(added, null), base)
  const raw = base + 'platformContextLimits:\r\n  cloud/chat: 100000 # short\r\n  cloud/other: 200000\r\n'
  assert.equal(set(raw, 123456), raw.replace('100000', '123456'))
  assert.equal(set(raw, null), raw.replace('  cloud/chat: 100000 # short\r\n', ''))
  const flow = base + 'platformContextLimits: {cloud/chat: 100000, cloud/other: 200000}\r\n'
  const next = mod.inspectModelsYaml(set(flow, 123456), true)
  assert.deepEqual([...next.platformContextLimits], [[key, 123456], ['cloud/other', 200000]])
  const shared = base + 'platformContextLimits: &shared {cloud/chat: 100000}\r\nextra: *shared\r\n'
  assert.equal(mod.inspectModelsYaml(shared, true).platformContextLimits, null)
  assert.equal(set(shared, 123456), shared)
})

test('removing a provider clears only child targets on that provider and preserves effort preferences', () => {
  const base = `default: a/m
defaultEffort: max
defaultChildEffort: xhigh
providers:
  a: {models: [m]}
  ab: {models: [n]}
`
  for (const key of ['a', 'a/m', 'ab/n']) {
    const next = mod.removeProviderFromYaml(`defaultChildModel: ${key}\n` + base, 'a')
    const { sessionDefaults } = mod.inspectModelsYaml(next)
    assert.equal(sessionDefaults.default.value, 'ab/n')
    assert.equal(sessionDefaults.defaultChildModel.value, key === 'ab/n' ? key : null)
    assert.equal(sessionDefaults.defaultEffort.value, 'max')
    assert.equal(sessionDefaults.defaultChildEffort.value, 'xhigh')
  }
})

test('removing the last entry of a nested block map keeps an explicit empty mapping', () => {
  // The last alias of a platform-only file: `providers:` alone would be null, which Main rejects.
  assert.equal(mod.setAliasInYaml('providers:\n  only: cloud/gpt-6-luna\n', 'only', null), 'providers: {}\n')
  assert.equal(mod.setAliasInYaml('default: only\nproviders:\n  advisor: cloud/gpt-6-luna\n', 'advisor', null), 'default: only\nproviders: {}\n')
  assert.equal(mod.setAliasInYaml('providers:\r\n  only: cloud/gpt-6-luna\r\n', 'only', null), 'providers: {}\r\n')
  // A comment between the key and the entry stays where it is.
  assert.equal(mod.setAliasInYaml('providers:\n  # kept\n  only: cloud/gpt-6-luna\n', 'only', null), 'providers:\n  # kept\n  {}\n')
  assert.equal(mod.removeProviderFromYaml('providers:\n  local:\n    baseUrl: http://127.0.0.1:9/v1\n    models: [m]\n', 'local'), 'providers: {}\n')
  // Other entries are removed by their lines only, as before.
  assert.equal(mod.setAliasInYaml('providers:\n  a: x/y\n  b: x/z\n', 'a', null), 'providers:\n  b: x/z\n')
  // The emptied document stays editable: a new alias can be added.
  const empty = mod.setAliasInYaml('providers:\n  only: cloud/gpt-6-luna\n', 'only', null)
  assert.ok(mod.inspectModelsYaml(empty).ok)
  assert.match(mod.setAliasInYaml(empty, 'fast', 'cloud/gpt-6-luna'), /fast: cloud\/gpt-6-luna/)
})

test('model key choices use the /effective preview only for the YAML it was computed from', () => {
  const before = 'providers:\n  mine:\n    baseUrl: http://127.0.0.1:9/v1\n    models: [model]\n'
  const after = 'providers:\n  mine:\n    baseUrl: http://127.0.0.1:9/v1\n    models: [changed]\n'
  const preview = { yaml: before, data: { models: [{ key: 'mine/model', providerKey: 'mine', modelId: 'model', displayName: 'Model', fields: {} }] } }
  const outline = mod.inspectModelsYaml(after)
  assert.deepEqual(mod.modelKeyChoices(outline, preview, after, ['cloud/gpt-6-luna']).map((choice) => choice.value), ['mine/changed', 'cloud/gpt-6-luna'])
  // The preview of the current text labels its models.
  const current = { yaml: after, data: { models: [{ key: 'mine/changed', providerKey: 'mine', modelId: 'changed', displayName: 'Changed', fields: {} }] } }
  assert.deepEqual(mod.modelKeyChoices(outline, current, after, []), [{ value: 'mine/changed', label: 'mine/changed · Changed' }])
  assert.deepEqual(mod.modelKeyChoices(outline, null, after, []), [{ value: 'mine/changed', label: 'mine/changed' }])
})

test('the web search switch keeps options, comments and model settings', () => {
  const yaml = `providers:
  plain:
    providerType: openai-responses # kept
    baseUrl: http://127.0.0.1:9/v1
    models:
      - a
      - id: own
        webSearch: false
  tuned:
    providerType: anthropic
    baseUrl: http://127.0.0.1:9
    webSearch: # tuned by hand
      allowedDomains: [example.com] # only this
      userLocation:
        country: NZ
    models: [b]
`
  const read = (raw, key) => mod.inspectModelsYaml(raw).providers[key]
  assert.equal(read(yaml, 'plain').webSearch, undefined)
  assert.equal(read(yaml, 'tuned').webSearch, true)
  assert.ok(!mod.inspectModelsYaml(yaml).otherEntries.some((entry) => entry.kind === 'providerExtra'))

  const on = mod.updateProviderSettingsInYaml(yaml, 'plain', { webSearch: true })
  assert.equal(read(on, 'plain').webSearch, true)
  assert.equal(on.replace('    webSearch: true\n', ''), yaml)
  assert.match(mod.updateProviderSettingsInYaml(on, 'plain', { webSearch: false }), /\n {4}webSearch: false\n/)

  const off = mod.updateProviderSettingsInYaml(yaml, 'tuned', { webSearch: false })
  assert.equal(read(off, 'tuned').webSearch, false)
  assert.equal(off.replace('      enabled: false\n', ''), yaml)
  const again = mod.updateProviderSettingsInYaml(off, 'tuned', { webSearch: true })
  assert.equal(read(again, 'tuned').webSearch, true)
  assert.equal(again, off.replace('enabled: false', 'enabled: true'))

  const flow = 'providers:\n  p:\n    webSearch: {searchContextSize: high} # kept\n    models: [m]\n'
  const flowOff = mod.updateProviderSettingsInYaml(flow, 'p', { webSearch: false })
  assert.match(flowOff, /searchContextSize: high, enabled: false .*# kept/)
  assert.equal(read(flowOff, 'p').webSearch, false)

  // A value shared through an anchor is left for the YAML editor.
  const shared = 'providers:\n  p:\n    webSearch: &search\n      searchContextSize: low\n    models: [m]\n  q:\n    webSearch: *search\n    models: [m]\n'
  assert.equal(mod.updateProviderSettingsInYaml(shared, 'p', { webSearch: false }), shared)
  assert.equal(mod.updateProviderSettingsInYaml(shared, 'q', { webSearch: false }), shared)
  assert.equal(read(shared, 'q').webSearch, true)
})

test('a new provider writes webSearch only when asked, and only some protocols offer it', () => {
  const input = { providerKey: 'chatgpt', serviceId: 'chatgpt', providerType: 'openai-responses', models: ['m'], webSearch: true }
  assert.match(mod.addProviderToYaml('', input), /service: chatgpt\n {4}webSearch: true\n {4}models:/)
  assert.doesNotMatch(mod.addProviderToYaml('', { ...input, webSearch: undefined }), /webSearch/)
  assert.deepEqual(['openai', 'openai-responses', 'openai-ws', 'anthropic', 'openai-completions'].map(mod.supportsWebSearch), [true, true, true, true, false])
})
