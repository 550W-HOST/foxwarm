import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const temp = await mkdtemp(path.join(tmpdir(), 'foxwarm-brand-marks-'))
const bundle = path.join(temp, 'brandMarks.cjs')
await esbuild.build({
  entryPoints: [path.join(root, 'src/brandMarks.ts')],
  outfile: bundle,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})
const { BRAND_MARKS, modelFamilyMarkId, serviceMarkId } = await import(pathToFileURL(bundle).href)
test.after(() => rm(temp, { recursive: true, force: true }))

test('service marks follow the built-in service only', () => {
  assert.equal(serviceMarkId('openrouter'), 'openrouter')
  assert.equal(serviceMarkId('openai'), 'openai')
  assert.equal(serviceMarkId('anthropic'), 'anthropic')
  assert.equal(serviceMarkId('google'), 'gemini')
  assert.equal(serviceMarkId('lmstudio'), 'lmstudio')
  // Custom endpoints and provider labels never borrow a vendor mark.
  for (const id of [null, undefined, '', 'openai-proxy', 'team-gateway', 'OpenAI', 'constructor', 'toString', '__proto__']) {
    assert.equal(serviceMarkId(id), null, String(id))
  }
})

test('model family marks come from the model ID prefix', () => {
  const cases = {
    // Vendor-qualified and bare IDs.
    'openai/gpt-6.2-sol': 'openai',
    'gpt-6.3-astra': 'openai',
    'o3-mini': 'openai',
    o4: 'openai',
    'chatgpt-4o-latest': 'openai',
    'codex-mini-latest': 'openai',
    'anthropic/claude-opus-5-5': 'claude',
    'claude-sonnet-5-5': 'claude',
    'google/gemini-4-neon': 'gemini',
    'models/gemini-3.6-flash': 'gemini',
    'deepseek/deepseek-v4-pro': 'deepseek',
    'deepseek-flash': 'deepseek',
    'x-ai/grok-4.7': 'grok',
    'qwen3.8-max': 'qwen',
    'qwen/qwq-32b': 'qwen',
    'moonshotai/kimi-k3': 'kimi',
    'moonshot-v1-128k': 'kimi',
    'z-ai/glm-5.4': 'zhipu',
    'MiniMax-M4': 'minimax',
    'mistralai/mixtral-8x22b-instruct': 'mistral',
    'codestral-latest': 'mistral',
    'meta-llama/llama-4-maverick': 'meta',
    'accounts/fireworks/models/llama-v3p1-70b-instruct': 'meta',
    // Unlisted variants, alias spellings and new releases need no catalog entry.
    'google/gemini-4.1-flash-preview': 'gemini',
    'claude-sonnet-5-5-thinking': 'claude',
    'Claude-Sonnet-5.5': 'claude',
    'deepseek/deepseek-v4-pro:free': 'deepseek',
    '  gpt-6.2-sol-fast  ': 'openai',
    // A vendor segment covers names that do not carry the family prefix.
    'anthropic/next-preview': 'claude',
    'mistralai/saba': 'mistral',
  }
  for (const [id, mark] of Object.entries(cases)) assert.equal(modelFamilyMarkId(id), mark, id)
})

test('unrecognized model IDs have no family mark', () => {
  // Vendor segments that name inherited object members are ordinary unknown vendors.
  for (const id of [null, undefined, '', '   ', 'team-coder-v2', 'writer', 'google/gemma-3-27b', 'gpt4all-j', 'o1x', 'acme/lumen-13b', 'ollama-mistral', 'constructor/model', 'toString/x', '__proto__/x', 'hasOwnProperty/v1']) {
    assert.equal(modelFamilyMarkId(id), null, String(id))
  }
})

test('bundled marks are self-contained static artwork', () => {
  const referenced = new Set([
    ...['openai', 'anthropic', 'google', 'deepseek', 'openrouter', 'xai', 'kimi', 'kimi-cn', 'zhipu', 'zai', 'qwen', 'qwen-cn', 'minimax', 'minimax-cn', 'mistral', 'groq', 'ollama', 'lmstudio'].map(serviceMarkId),
    ...['gpt-x', 'claude-x', 'gemini-x', 'deepseek-x', 'grok-x', 'qwen-x', 'kimi-x', 'glm-x', 'minimax-x', 'mistral-x', 'llama-x'].map(modelFamilyMarkId),
  ])
  assert.deepEqual([...referenced].sort(), Object.keys(BRAND_MARKS).sort(), 'every bundled mark is used and every used mark is bundled')
  for (const [id, mark] of Object.entries(BRAND_MARKS)) {
    const tags = new Set([...mark.body.matchAll(/<([a-zA-Z]+)/g)].map((m) => m[1]))
    for (const tag of tags) assert.ok(['path', 'defs', 'linearGradient', 'stop'].includes(tag), `${id}: <${tag}>`)
    assert.doesNotMatch(mark.body, /href|url\((?!#%ID%)|\son[a-z]+=|lobe-icons/i, id)
    const ids = [...mark.body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])
    for (const value of ids) assert.match(value, /^%ID%(-\d+)?$/, `${id}: gradient id is per instance`)
  }
})
