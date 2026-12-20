export type LatestRequestGate = ReturnType<typeof createLatestRequestGate>

const pageRequestCache = new Map<string, Promise<unknown>>()
export const MODEL_OPTIONS_CHANGED_EVENT = 'foxwarm:models-changed'

export function refreshModelOptions(): void {
  pageRequestCache.delete('webui:models')
  window.dispatchEvent(new Event(MODEL_OPTIONS_CHANGED_EVENT))
}

export function loadPageOnce<T>(key: string, request: () => Promise<T>): Promise<T> {
  const existing = pageRequestCache.get(key)
  if (existing) return existing as Promise<T>
  const promise = Promise.resolve().then(request)
  pageRequestCache.set(key, promise)
  return promise
}

export type ModelOptionsLoadState<T> = {
  catalog?: T | null
  error?: string | null
  loading?: boolean
}

export function createLatestRequestGate() {
  let sequence = 0
  return {
    begin(): number {
      sequence += 1
      return sequence
    },
    isCurrent(requestSequence: number): boolean {
      return requestSequence === sequence
    },
    invalidate(): void {
      sequence += 1
    },
  }
}

export async function runLatestModelOptionsRequest<T>(
  gate: LatestRequestGate,
  request: () => Promise<T>,
  update: (state: ModelOptionsLoadState<T>) => void,
): Promise<void> {
  const requestSequence = gate.begin()
  update({ loading: true })
  try {
    const catalog = await request()
    if (!gate.isCurrent(requestSequence)) return
    update({ catalog, error: null })
  } catch (error) {
    if (!gate.isCurrent(requestSequence)) return
    update({
      catalog: null,
      error: error instanceof Error ? error.message : 'Failed to load models',
    })
  } finally {
    if (gate.isCurrent(requestSequence)) update({ loading: false })
  }
}
