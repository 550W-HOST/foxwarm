/**
 * One read at a time. A request waits `delayMs`, so a burst of notices makes one read; requests
 * made while a read runs make a single read after it, so a slow server never has more than one
 * of them from this reader. `stop` aborts the running read and drops everything else.
 */
export function coalescedRead<T>(read: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void, fail: (error: unknown) => void, delayMs: number) {
  let running: AbortController | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let again = false
  let stopped = false
  const run = () => {
    timer = null
    const controller = running = new AbortController()
    void read(controller.signal)
      .then(value => { if (!stopped) apply(value) })
      .catch(error => { if (!stopped) fail(error) })
      .finally(() => {
        running = null
        if (again) { again = false; request() }
      })
  }
  const request = () => {
    if (stopped) return
    if (running) again = true
    else timer ??= setTimeout(run, delayMs)
  }
  return {
    request,
    /** Reads at once, for the first read. */
    start() { if (!stopped && !running && timer === null) run() },
    busy: () => running !== null,
    stop() {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      running?.abort()
    },
  }
}

export type CoalescedRead = ReturnType<typeof coalescedRead>
