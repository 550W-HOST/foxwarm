// One second is long enough to interrupt an interactive action. Use the same threshold
// as Main, but include browser queuing, network and body transfer in the browser.
const slowMs = 1000

interface RequestTiming {
  url: string
  method: string
  start: number
  signal?: AbortSignal | null
  headersAt?: number
  status?: number
  traceId?: string | null
  /** Its 404 is an ordinary answer. */
  optional?: boolean
  server?: string | null
  resource?: PerformanceResourceTiming
  timeout?: ReturnType<typeof setTimeout>
}

function report(request: RequestTiming, failed = false) {
  const { resource, start, headersAt, status, traceId, server, method, signal } = request
  const timeout = signal?.aborted && signal.reason?.name === 'TimeoutError'
  if (signal?.aborted && !timeout) return
  // A self-hosted instance has no such routes: that says it isn't a Cloud space, not that something failed.
  const absent = request.optional && status === 404
  // Nobody reads such a body, so without resource timing the fallback's wait must not count as time.
  const end = resource?.responseEnd || (absent && headersAt) || performance.now()
  const total = Math.max(end, headersAt ?? 0) - start
  if ((!failed || absent) && !timeout && total < slowMs) return
  const timings = Object.fromEntries(Array.from((server ?? '').matchAll(/([\w-]+);dur=([\d.]+)/g),
    ([, key, value]) => [key, Number(value)]))
  const first = resource?.responseStart || headersAt
  const sent = resource?.requestStart
  const path = new URL(request.url).pathname.replace(/(\/setup\/secrets\/)[^/]+/, '$1<name>')
  const ms = (value?: number) => value == null ? null : Math.max(0, Math.round(value))
  const result = timeout ? 'timeout' : failed && status && status < 400 ? 'body interrupted' : status ?? 'network error'
  console.warn(`[Foxwarm HTTP] ${method} ${path} ${result} ${ms(total)}ms trace=${traceId ?? '-'}`, {
    status, totalMs: ms(total), serverMs: timings.front ?? timings.server ?? null,
    queueAndConnectMs: sent ? ms(sent - start) : null,
    networkToHeadersMs: sent && first && (timings.front ?? timings.server) != null ? ms(first - sent - (timings.front ?? timings.server)) : null,
    downloadMs: first ? ms(end - first) : null,
    headersDispatchMs: headersAt && resource?.responseStart ? ms(headersAt - resource.responseStart) : null,
    stagesMs: timings, traceId,
  })
}

// Observe completion without cloning/buffering the body or changing when fetch resolves.
export function installHttpDiagnostics(api: string) {
  const prefix = new URL(api + '/', location.origin).href
  const optional = ['auth/methods', 'platform-usage'].map(path => new URL(path, prefix).pathname)
  const original = window.fetch.bind(window)
  const pending = new Set<RequestTiming>()
  const finish = (request: RequestTiming, interrupted = false) => {
    clearTimeout(request.timeout)
    if (pending.delete(request)) report(request, interrupted || (request.status ?? 0) >= 400)
  }
  const observer = typeof PerformanceObserver === 'undefined' ? null : new PerformanceObserver(list => {
    for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
      if (entry.initiatorType !== 'fetch' || !entry.name.startsWith(prefix)) continue
      // Resource entries have the fetch start time, even when identical URLs finish out of order.
      let match: RequestTiming | undefined
      for (const request of pending) {
        if (request.url === entry.name && !request.resource && request.start <= entry.startTime
          && (!match || request.start > match.start)) match = request
      }
      if (!match) continue
      match.resource = entry
      if (match.headersAt != null) finish(match)
    }
  })
  observer?.observe({ entryTypes: ['resource'] })
  window.fetch = async (input, init) => {
    const source = input instanceof Request ? input : undefined
    const url = new URL(source?.url ?? String(input), document.baseURI)
    if (!url.href.startsWith(prefix) || /\/(?:stream|events|upload|download|agent-transfers)(?:\/|$)/.test(url.pathname)
      || init?.body instanceof FormData || init?.body instanceof Blob || init?.body instanceof ReadableStream) {
      return original(input, init)
    }
    url.hash = ''
    const request: RequestTiming = {
      url: url.href, method: (init?.method ?? source?.method ?? 'GET').toUpperCase(),
      signal: init?.signal ?? source?.signal, start: performance.now(), optional: optional.includes(url.pathname),
    }
    pending.add(request)
    try {
      const response = await original(input, init)
      request.headersAt = performance.now()
      request.status = response.status
      request.traceId = response.headers.get('X-Foxwarm-Trace-Id')
      request.server = response.headers.get('Server-Timing')
      const type = response.headers.get('Content-Type') ?? ''
      if (/^(text\/event-stream|application\/(octet-stream|x-ndjson))\b/i.test(type) || response.headers.has('Content-Disposition')) {
        pending.delete(request)
      } else if (request.resource || !observer || !response.body) finish(request)
      else {
        // A failed body read may have neither a resource entry nor a failed fetch:
        // fetch already resolved at headers. Observe the reads the caller actually makes.
        for (const method of ['json', 'text', 'arrayBuffer', 'blob', 'formData'] as const) {
          const read = response[method].bind(response) as () => Promise<unknown>
          Object.defineProperty(response, method, { configurable: true, writable: true, value: async () => {
            clearTimeout(request.timeout)
            try {
              const value = await read()
              if (pending.has(request)) request.timeout = setTimeout(() => finish(request), 100)
              return value
            } catch (error) {
              finish(request, true)
              throw error
            }
          } })
        }
        // Unread error responses and engines that omit timing still need a verdict.
        request.timeout = setTimeout(() => finish(request), response.ok ? 30000 : 1000)
      }
      return response
    } catch (error) {
      pending.delete(request)
      if (request.signal?.aborted || !(error instanceof DOMException && error.name === 'AbortError')) report(request, true)
      throw error
    }
  }
}
