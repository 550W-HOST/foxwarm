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
    id: 'moonshot',
    name: 'Kimi',
    group: 'more',
    providerType: 'openai-completions',
    baseUrl: 'https://api.moonshot.ai/v1',
    protocols: ['openai-completions'],
    extraHosts: ['api.moonshot.cn'],
    requiresKey: true,
    keyPrefix: ['sk-'],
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
  const defEdited = mod.setDefaultModelInYaml(edited, 'other/shared-model')
  assert.equal(diffLineCount(edited, defEdited), 1)
  assert.match(defEdited, /default: "other\/shared-model" # default comment/)
  assert.match(defEdited, /extraFlags: \[yes,no\]/)

  // 3. Removing a field from a 1-extra-key model collapses back while preserving quotes & inline comment.
  const twoKey = `providers:\n  p:\n    service: openai\n    models:\n      - id: "quoted-id" # keep me\n        contextLimit: 200000\n`
  const collapsed = mod.removeModelFieldInYaml(twoKey, 'p', 'quoted-id', 'contextLimit')
  assert.match(collapsed, /- "quoted-id" # keep me/)
  assert.doesNotMatch(collapsed, /contextLimit:/)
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

  // 2. Kimi api.moonshot.cn must NOT turn into api.moonshot.ai.
  const kimiCn = mod.parsePastedInput('https://api.moonshot.cn/v1', SYNTH_SERVICES)
  assert.equal(kimiCn?.kind, 'url')
  assert.equal(kimiCn?.service, null)
  assert.equal(kimiCn?.baseUrl, 'https://api.moonshot.cn/v1')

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
  assert.deepEqual(mod.serviceAllProtocols(SYNTH_SERVICES[0]), [
    'openai-responses',
    'openai-ws',
    'openai-completions',
  ])
  assert.deepEqual(mod.serviceAllProtocols(SYNTH_SERVICES[1]), ['openai-completions', 'anthropic'])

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
