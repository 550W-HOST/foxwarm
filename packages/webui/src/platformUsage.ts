import { useEffect, useState, useSyncExternalStore } from 'react'
import { API_BASE_PATH } from './config'

/**
 * Which half of Management › Models shows when the tenant has platform models: the platform's
 * catalog (default) or the tenant's own models file. A browser-local view choice.
 */
export type ModelsSource = 'platform' | 'own'

const MODELS_SOURCE_KEY = 'foxwarm_models_source_v1'
const MODELS_SOURCE_EVENT = 'foxwarm-models-source'

// This page's latest choice, so the switch works even when storage refuses the write.
let chosenSource: ModelsSource | null = null

export const readModelsSource = (): ModelsSource => {
  if (chosenSource) return chosenSource
  try { return localStorage.getItem(MODELS_SOURCE_KEY) === 'own' ? 'own' : 'platform' } catch { return 'platform' }
}

export const writeModelsSource = (source: ModelsSource) => {
  chosenSource = source
  try { localStorage.setItem(MODELS_SOURCE_KEY, source) } catch { /* storage unavailable: the choice lasts until reload */ }
  window.dispatchEvent(new Event(MODELS_SOURCE_EVENT))
}

const subscribeModelsSource = (notify: () => void) => {
  // Another window's choice replaces this page's.
  const storage = (event: StorageEvent) => { if (event.key === null || event.key === MODELS_SOURCE_KEY) { chosenSource = null; notify() } }
  window.addEventListener(MODELS_SOURCE_EVENT, notify)
  window.addEventListener('storage', storage)
  return () => {
    window.removeEventListener(MODELS_SOURCE_EVENT, notify)
    window.removeEventListener('storage', storage)
  }
}

export const useModelsSource = (): ModelsSource => useSyncExternalStore(subscribeModelsSource, readModelsSource, () => 'platform')

/** A model the hosted deployment provides; prices are USD per million tokens. */
export type PlatformModel = {
  key: string
  label: string
  contextLimit: number | null
  defaultContextLimit: number | null
  maxContextLimit: number | null
  pricing: { cached: number | null; input: number; output: number }
  /** A higher rate above an input size, when the provider bills one. */
  longContext: { aboveInputTokens: number; input: number; output: number } | null
  /** The model searches the web itself. */
  webSearch?: boolean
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
    defaultContextLimit: finite(model.defaultContextLimit),
    maxContextLimit: finite(model.maxContextLimit),
    pricing: { cached: finite(pricing.cached), input, output },
    longContext: above !== null && longInput !== null && longOutput !== null ? { aboveInputTokens: above, input: longInput, output: longOutput } : null,
    ...(model.webSearch === true ? { webSearch: true } : {}),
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

/** The share of this week's allowance already used, rounded down so it reads 100% only when used up. */
export function allowanceUsedShare(usage: Pick<PlatformUsage, 'budgetUsd' | 'spentUsd'>): number {
  if (usage.budgetUsd <= 0) return 0
  // The tolerance only absorbs floating-point rounding (1.4 of 20 is 7%, not 6%). Anything short of
  // the budget shows at most 99%: 100% means used up.
  const percent = Math.floor((usage.spentUsd / usage.budgetUsd) * 100 + 1e-9)
  return Math.min(usage.spentUsd < usage.budgetUsd ? 99 : 100, percent) / 100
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

// The page's latest successful answer, shared by Models and Usage so a refresh in one is what the
// other shows. Undefined until the first answer; null means the deployment has no platform models.
let snapshot: PlatformUsage | null | undefined
const snapshotListeners = new Set<() => void>()
const subscribeSnapshot = (notify: () => void) => {
  snapshotListeners.add(notify)
  return () => { snapshotListeners.delete(notify) }
}

/** Loads the platform usage and, when it answers, makes it the page's shared snapshot. */
export async function refreshPlatformUsage(): Promise<PlatformUsage | null> {
  const next = await loadPlatformUsage()
  snapshot = next
  for (const notify of snapshotListeners) notify()
  return next
}

export const usePlatformUsageSnapshot = () => useSyncExternalStore(subscribeSnapshot, () => snapshot, () => undefined)

/** Checks after a reset that still found the outgoing week (an early clock, a failed read). */
const ROLLOVER_RETRIES = [5_000, 15_000, 30_000, 60_000, 120_000]

/**
 * The platform budget for Management › Usage: undefined until the first answer, null without
 * platform models or when it can't be loaded. It reloads when `revision` changes (a new usage
 * report) and when the budget week ends, checking again a few times while the outgoing week is
 * still the answer. A 404 is final: the deployment has no platform models.
 */
export function usePlatformBudget(revision: unknown): PlatformUsage | null | undefined {
  const usage = usePlatformUsageSnapshot()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (snapshot === null) return
    let current = true
    void refreshPlatformUsage().then(() => { if (current) setFailed(false) }, () => { if (current) setFailed(true) })
    return () => { current = false }
  }, [revision])
  const periodEnd = usage?.periodEnd
  const [retry, setRetry] = useState({ periodEnd: '', count: 0 })
  const retries = retry.periodEnd === periodEnd ? retry.count : 0
  useEffect(() => {
    if (!periodEnd) return
    const remaining = Date.parse(periodEnd) - Date.now()
    if (remaining <= 0 && retries > ROLLOVER_RETRIES.length) return
    let current = true
    const timer = window.setTimeout(() => {
      // A new week replaces periodEnd and starts over; the outgoing week, or a failure, checks again later.
      void refreshPlatformUsage().then(next => next?.periodEnd === periodEnd, () => true).then(again => {
        if (current && again) setRetry({ periodEnd, count: retries + 1 })
      })
    }, remaining > 0 ? remaining + 1000 : retries === 0 ? 1000 : ROLLOVER_RETRIES[retries - 1])
    return () => { current = false; window.clearTimeout(timer) }
  }, [periodEnd, retries])
  return usage !== undefined ? usage : failed ? null : undefined
}
