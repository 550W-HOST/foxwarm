import { API_BASE_PATH } from './config'

/** A model the hosted deployment provides; prices are USD per million tokens. */
export type PlatformModel = {
  key: string
  label: string
  contextLimit: number | null
  pricing: { cached: number | null; input: number; output: number }
  /** A higher rate above an input size, when the provider bills one. */
  longContext: { aboveInputTokens: number; input: number; output: number } | null
}

/** This budget period of a hosted tenant's platform models (`GET /platform-usage`). */
export type PlatformUsage = {
  budgetUsd: number
  spentUsd: number
  periodStart: string
  periodEnd: string
  models: PlatformModel[]
}

const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

function readModel(value: unknown): PlatformModel | null {
  if (!value || typeof value !== 'object') return null
  const model = value as Record<string, unknown>
  const pricing = (model.pricing && typeof model.pricing === 'object' ? model.pricing : {}) as Record<string, unknown>
  const input = finite(pricing.input), output = finite(pricing.output)
  if (typeof model.key !== 'string' || input === null || output === null) return null
  // Other pricing fields (cache writes, further long-context rates) aren't shown.
  const long = (pricing.longContext && typeof pricing.longContext === 'object' ? pricing.longContext : {}) as Record<string, unknown>
  const above = finite(long.aboveInputTokens ?? long.above), longInput = finite(long.input), longOutput = finite(long.output)
  return {
    key: model.key,
    label: typeof model.label === 'string' && model.label.trim() ? model.label : model.key,
    contextLimit: finite(model.contextLimit),
    pricing: { cached: finite(pricing.cached), input, output },
    longContext: above !== null && longInput !== null && longOutput !== null ? { aboveInputTokens: above, input: longInput, output: longOutput } : null,
  }
}

export function readPlatformUsage(value: unknown): PlatformUsage | null {
  if (!value || typeof value !== 'object') return null
  const data = value as Record<string, unknown>
  const budgetUsd = finite(data.budgetUsd), spentUsd = finite(data.spentUsd)
  if (budgetUsd === null || spentUsd === null || typeof data.periodStart !== 'string' || typeof data.periodEnd !== 'string') return null
  const models = Array.isArray(data.models) ? data.models.map(readModel).filter((model): model is PlatformModel => !!model) : []
  return { budgetUsd, spentUsd, periodStart: data.periodStart, periodEnd: data.periodEnd, models }
}

/**
 * The tenant's platform models and budget, or null where the deployment has none (404, and file
 * mode, which has no such route). Other failures throw.
 */
export async function loadPlatformUsage(): Promise<PlatformUsage | null> {
  const response = await fetch(`${API_BASE_PATH}/platform-usage`)
  if (response.status === 404) return null
  const data = await response.json().catch(() => null)
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : `Request failed (${response.status})`)
  return readPlatformUsage(data)
}
