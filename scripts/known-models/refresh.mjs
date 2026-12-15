#!/usr/bin/env node
/**
 * Refresh dotnet/Foxwarm/Models/KnownModels/known-models.json from models.dev.
 *
 * Reads the hand-kept known-models.overlay.json for services, policy caps, families,
 * recommended IDs and aliases, fetches https://models.dev/api.json (or reads --source),
 * and writes the generated model facts and suggested default settings.
 *
 * Usage:
 *   node scripts/known-models/refresh.mjs [--source path/to/api.json] [--as-of YYYY-MM-DD] [--since YYYY-MM-DD] [--out path] [--check]
 */
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const OVERLAY_PATH = path.join(REPO_ROOT, 'dotnet/Foxwarm/Models/KnownModels/known-models.overlay.json')
const DEFAULT_OUT_PATH = path.join(REPO_ROOT, 'dotnet/Foxwarm/Models/KnownModels/known-models.json')
const DEFAULT_SOURCE_URL = 'https://models.dev/api.json'
const FOXWARM_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max']

function parseArgs(argv) {
  const options = {
    source: null,
    asOf: new Date().toISOString().slice(0, 10),
    since: null,
    out: DEFAULT_OUT_PATH,
    check: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--source') options.source = argv[++i]
    else if (arg === '--as-of') options.asOf = argv[++i]
    else if (arg === '--since') options.since = argv[++i]
    else if (arg === '--out') options.out = path.resolve(argv[++i])
    else if (arg === '--check') options.check = true
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/known-models/refresh.mjs [--source file] [--as-of YYYY-MM-DD] [--since YYYY-MM-DD] [--out file] [--check]')
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

async function loadSource(sourcePath) {
  if (sourcePath) {
    return JSON.parse(await readFile(path.resolve(sourcePath), 'utf8'))
  }
  const response = await fetch(DEFAULT_SOURCE_URL, {
    headers: { 'User-Agent': 'foxwarm-known-models-refresh/1' },
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch ${DEFAULT_SOURCE_URL}: HTTP ${response.status}`)
  }
  return response.json()
}

function buildEfforts(model) {
  let values = []
  let toggle = false
  for (const option of model.reasoning_options || []) {
    if (option?.type === 'effort') values = Array.isArray(option.values) ? option.values : []
    if (option?.type === 'toggle') toggle = true
  }
  const allowed = FOXWARM_EFFORTS.filter((level) => values.includes(level) || (level === 'none' && toggle))
  if (allowed.length === 0) return null
  const defaultLevel = allowed.includes('high') ? 'high' : allowed[allowed.length - 1]
  return { allowed, default: defaultLevel }
}

function rates(cost) {
  return {
    input: typeof cost.cache_write === 'number' && cost.cache_write > 0 ? cost.cache_write : cost.input,
    cached: typeof cost.cache_read === 'number' ? cost.cache_read : cost.input,
    output: cost.output,
  }
}

export function buildPricing(model) {
  const cost = model.cost
  if (!cost || typeof cost.input !== 'number' || typeof cost.output !== 'number') {
    return { pricing: null, longContext: null }
  }
  const pricing = rates(cost)
  let longContext = null
  for (const tier of cost.tiers || []) {
    if (tier?.tier?.type === 'context' && typeof tier.tier.size === 'number' && tier.tier.size > 0) {
      longContext = { above: tier.tier.size, ...rates(tier) }
      break
    }
  }
  if (longContext) pricing.longContext = longContext
  return { pricing, longContext }
}

function isEligibleModel(model, service) {
  const outputs = model.modalities?.output || []
  if (!model.tool_call || outputs.length !== 1 || outputs[0] !== 'text') return false
  if (model.id.endsWith('-healthcare')) return false
  if (Array.isArray(service.modelPrefix) && service.modelPrefix.length > 0) {
    const lower = model.id.toLowerCase()
    if (!service.modelPrefix.some((prefix) => lower.startsWith(prefix.toLowerCase()))) return false
  }
  return true
}

function familyOf(modelId, compiledFamilies) {
  for (const family of compiledFamilies) {
    if (family.regex.test(modelId)) return family.id
  }
  return null
}

function buildRow(model, serviceId, policy, compiledFamilies) {
  const limit = model.limit || {}
  const window = limit.input || limit.context
  if (typeof window !== 'number' || window <= 0) return null
  const outputLimit = typeof limit.output === 'number' && limit.output > 0 ? limit.output : null
  const { pricing, longContext } = buildPricing(model)

  let working = window
  if (longContext) working = Math.min(working, longContext.above)
  working = Math.min(working, policy.workingWindowCap)

  const inputs = model.modalities?.input || []
  const settings = {
    contextLimit: Math.floor(working),
    maxOutput: Math.floor(Math.min(outputLimit || 32768, policy.outputCap)),
    imageInput: inputs.includes('image'),
  }
  if (inputs.includes('audio')) settings.audioInput = true
  const effort = buildEfforts(model)
  if (effort) settings.effort = effort
  if (pricing) settings.pricing = pricing
  const interleaved = model.interleaved?.field
  if (interleaved === 'reasoning_content' || interleaved === 'reasoning') {
    settings.historyReasoningField = interleaved
  }

  const row = {
    id: model.id,
    service: serviceId,
    name: model.name || model.id,
  }
  const family = familyOf(model.id, compiledFamilies) || model.family || null
  if (family) row.family = family
  if (model.release_date) row.released = model.release_date
  row.window = Math.floor(window)
  if (outputLimit) row.outputLimit = Math.floor(outputLimit)
  row.settings = settings
  return row
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const overlay = JSON.parse(await readFile(OVERLAY_PATH, 'utf8'))
  const source = await loadSource(options.source)
  const policy = {
    workingWindowCap: overlay.policy?.workingWindowCap ?? 400000,
    outputCap: overlay.policy?.outputCap ?? 128000,
    since: options.since || overlay.policy?.since || '2026-06-01',
  }
  const compiledFamilies = (overlay.families || []).map((family) => ({
    id: family.id,
    regex: new RegExp(family.match, 'i'),
  }))
  const recommendedByService = overlay.recommended || {}
  const recommendedAll = new Set(Object.values(recommendedByService).flat())
  const seen = new Set()
  const models = []

  for (const [serviceId, service] of Object.entries(overlay.services || {})) {
    if (!service.sourceProvider) continue
    const provider = source[service.sourceProvider]
    if (!provider?.models) {
      throw new Error(`Source provider "${service.sourceProvider}" (for service "${serviceId}") not found in models.dev data.`)
    }
    for (const model of Object.values(provider.models)) {
      if (!model?.id) continue
      const isRecommended = recommendedAll.has(model.id)
      if (!isRecommended) {
        if (model.status === 'deprecated') continue
        if ((model.release_date || '') < policy.since) continue
      }
      if (!isEligibleModel(model, service)) continue
      const dedupeKey = model.id.toLowerCase()
      if (seen.has(dedupeKey)) continue
      const row = buildRow(model, serviceId, policy, compiledFamilies)
      if (!row) continue
      seen.add(dedupeKey)
      models.push(row)
    }
  }

  models.sort((a, b) =>
    a.service.localeCompare(b.service)
    || (a.released || '').localeCompare(b.released || '')
    || a.id.localeCompare(b.id)
  )

  const idSet = new Set(models.map((row) => row.id))
  const missingRefs = []
  for (const [serviceId, ids] of Object.entries(recommendedByService)) {
    for (const id of ids) {
      if (!idSet.has(id)) missingRefs.push(`recommended.${serviceId}: ${id}`)
    }
  }
  for (const id of Object.keys(overlay.aliases || {})) {
    if (!idSet.has(id)) missingRefs.push(`aliases: ${id}`)
  }
  for (const id of Object.keys(overlay.modelOverrides || {})) {
    if (!idSet.has(id)) missingRefs.push(`modelOverrides: ${id}`)
  }
  if (missingRefs.length > 0) {
    throw new Error(`Overlay references models missing from generated table:\n  - ${missingRefs.join('\n  - ')}`)
  }

  const output = {
    version: 1,
    asOf: options.asOf,
    models,
  }
  const serialized = JSON.stringify(output, null, 2) + '\n'

  if (options.check) {
    const existing = await readFile(options.out, 'utf8')
    if (existing !== serialized) {
      console.error(`${path.relative(REPO_ROOT, options.out)} is out of date. Run scripts/known-models/refresh.mjs.`)
      process.exit(1)
    }
    console.log(`OK: ${models.length} models match ${path.relative(REPO_ROOT, options.out)}.`)
    return
  }

  await writeFile(options.out, serialized, 'utf8')
  console.log(`Wrote ${models.length} models (asOf ${options.asOf}) to ${path.relative(REPO_ROOT, options.out)}.`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
