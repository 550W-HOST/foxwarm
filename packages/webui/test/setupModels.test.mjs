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

const SYNTH_SERVICES = [
  {
    id: 'alpha',
    name: 'Alpha AI',
    group: 'major',
    providerType: 'openai-responses',
    baseUrl: 'https://api.alpha.example/v1',
    alternateProtocols: ['openai-completions'],
    requiresKey: true,
    keyPrefix: ['sk-alpha-'],
    listModels: true,
    supports: ['perMessageEffort'],
    recommendedModels: ['alpha-pro'],
  },
  {
    id: 'beta',
    name: 'Beta Cloud',
    group: 'major',
    providerType: 'anthropic',
    baseUrl: 'https://api.beta.example',
    requiresKey: true,
    keyPrefix: ['sk-beta-'],
    listModels: false,
    supports: [],
    recommendedModels: ['beta-opus'],
  },
  {
    id: 'localbox',
    name: 'LocalBox',
    group: 'local',
    providerType: 'openai-completions',
    baseUrl: 'http://localhost:11434/v1',
    requiresKey: false,
    keyPrefix: [],
    listModels: true,
    supports: [],
    recommendedModels: [],
  },
]

test('surgical model edits preserve comments, order, aliases and unknown fields', () => {
  const original = `# Top file comment
default: relay/alpha-pro
# Keep root defaults intact
defaults:
  idleCompactMinutes: 55
providers:
  # Primary relay comment
  relay:
    providerType: openai-responses
    baseUrl: https://relay.example/v1
    apiKey: \${secret:relay-key}
    extraHeaders:
      X-Trace: "1"
    models:
      # Main reasoning model
      - alpha-pro # inline model comment
      - id: custom-model
        xCustomFlag: keep-me
        contextLimit: 272000
  advisor: relay/alpha-pro
  fast: relay/custom-model
`
  // 1. Set a model field on a string entry -> promotes to mapping and preserves comments
  const edited = mod.setModelFieldInYaml(original, 'relay', 'alpha-pro', 'contextLimit', 340000)
  assert.match(edited, /# Top file comment/)
  assert.match(edited, /# Keep root defaults intact/)
  assert.match(edited, /# Primary relay comment/)
  assert.match(edited, /# Main reasoning model/)
  assert.match(edited, /# inline model comment/)
  assert.match(edited, /X-Trace: "1"/)
  assert.match(edited, /xCustomFlag: keep-me/)
  assert.match(edited, /contextLimit: 340000/)

  // 2. Removing the only field collapses alpha-pro back to scalar while preserving comments
  const reverted = mod.removeModelFieldInYaml(edited, 'relay', 'alpha-pro', 'contextLimit')
  assert.match(reverted, /- alpha-pro\s+# inline model comment/)
  assert.match(reverted, /# Top file comment/)
  assert.match(reverted, /xCustomFlag: keep-me/)

  // 3. Redundant cleanup removes contextLimit on custom-model without dropping xCustomFlag
  const cleaned = mod.applyRedundantCleanupInYaml(reverted, [
    { scope: 'model', providerKey: 'relay', modelId: 'custom-model', field: 'contextLimit', currentValue: 272000, reason: 'matches' },
  ])
  assert.doesNotMatch(cleaned, /contextLimit: 272000/)
  assert.match(cleaned, /xCustomFlag: keep-me/)
  assert.match(cleaned, /# Top file comment/)

  // 4. Inspect outline reads advisor, aliases and other entries cleanly
  const outline = mod.inspectModelsYaml(cleaned)
  assert.equal(outline.ok, true)
  assert.equal(outline.defaultModel, 'relay/alpha-pro')
  assert.equal(outline.advisorTarget, 'relay/alpha-pro')
  assert.deepEqual(outline.aliases, [{ key: 'fast', target: 'relay/custom-model' }])
  assert.ok(outline.otherEntries.some((e) => e.kind === 'defaults'))
  assert.ok(outline.otherEntries.some((e) => e.kind === 'providerExtra' && e.key === 'relay'))
})

test('addProviderToYaml writes minimal service shorthand and preserves existing content', () => {
  const initial = `# Existing header\ndefault: old/m1\nproviders:\n  old:\n    service: beta\n    apiKey: \${secret:old-key}\n    models:\n      - beta-opus\n`
  const updated = mod.addProviderToYaml(initial, {
    providerKey: 'alpha',
    serviceId: 'alpha',
    serviceDefaultProtocol: 'openai-responses',
    providerType: 'openai-responses',
    apiKey: mod.secretReference('alpha-key'),
    requiresKey: true,
    models: ['alpha-pro'],
    defaultModelId: 'alpha-pro',
    setAsDefault: true,
  })
  assert.match(updated, /# Existing header/)
  assert.match(updated, /default: alpha\/alpha-pro/)
  assert.match(updated, /service: alpha/)
  assert.doesNotMatch(updated, /baseUrl:/)
  assert.doesNotMatch(updated, /providerType:/)
  assert.match(updated, /old:/)
})

test('parsePastedInput detects API key prefixes, URLs and curl commands', () => {
  const keyResult = mod.parsePastedInput('sk-alpha-1234567890abcdef', SYNTH_SERVICES)
  assert.equal(keyResult?.kind, 'service-key')
  assert.equal(keyResult?.service.id, 'alpha')
  assert.equal(keyResult?.apiKey, 'sk-alpha-1234567890abcdef')

  const urlResult = mod.parsePastedInput('https://relay.custom.example/v1/chat/completions', SYNTH_SERVICES)
  assert.equal(urlResult?.kind, 'url')
  assert.equal(urlResult?.service, null)
  assert.equal(urlResult?.baseUrl, 'https://relay.custom.example/v1')
  assert.equal(urlResult?.providerType, 'openai-completions')

  const curlResult = mod.parsePastedInput(
    `curl https://api.beta.example/v1/messages -H "x-api-key: sk-beta-xyz123456" -d '{"model":"beta-opus"}'`,
    SYNTH_SERVICES
  )
  assert.equal(curlResult?.kind, 'url')
  assert.equal(curlResult?.service?.id, 'beta')
  assert.equal(curlResult?.apiKey, 'sk-beta-xyz123456')
  assert.equal(curlResult?.modelHint, 'beta-opus')
})

test('requiresApiKey uses runtime services and masks secret references cleanly', () => {
  assert.equal(mod.requiresApiKey('https://api.alpha.example/v1', SYNTH_SERVICES), true)
  assert.equal(mod.requiresApiKey('https://api.alpha.example:8443/v1', SYNTH_SERVICES), true)
  assert.equal(mod.requiresApiKey('http://localhost:11434/v1', SYNTH_SERVICES), false)
  assert.deepEqual(mod.maskApiKey('${secret:alpha-key}'), { kind: 'secret', text: 'alpha-key' })
  assert.deepEqual(mod.maskApiKey('your-openai-api-key'), { kind: 'placeholder', text: 'your-openai-api-key' })
})
