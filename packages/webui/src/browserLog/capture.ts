// Runs as its own inline script before the app (build/browserLogHtml.ts), so startup failures are
// recorded too. DevTools ignore-lists this script, which keeps console call sites at their callers.
import { formatArguments } from './format'
import { createRecorder, storageName, type BrowserLog, type LogLevel } from './recorder'

declare global {
  interface Window { foxwarmLog?: BrowserLog }
}

const LONG_TASK_MS = 500

function pageKind(): string {
  const params = new URLSearchParams(location.search)
  const popup = params.get('foxwarmPopup')
  if (popup) return `popup:${popup.slice(0, 20)}`
  const embedded = params.get('foxwarmEmbed')
  if (embedded) return `code:${embedded.slice(0, 20)}`
  return 'main'
}

function signInValues(): string[] {
  const values: string[] = []
  try {
    const cookie = /(?:^|;\s*)foxwarm_token=([^;]+)/.exec(document.cookie)?.[1]
    if (cookie) values.push(cookie, decodeURIComponent(cookie))
    const stored = localStorage.getItem('foxwarm_token')
    if (stored) values.push(stored)
  } catch { /* Storage and cookies are optional. */ }
  return values
}

function install() {
  if (window.foxwarmLog) return
  let factory: IDBFactory | null = null
  try { factory = window.indexedDB } catch { /* Storage can be disabled. */ }
  let channel: BroadcastChannel | null = null
  const name = storageName(location.pathname)
  try { channel = new BroadcastChannel(name) } catch { /* Optional. */ }
  const log = createRecorder({ kind: pageKind(), indexedDB: factory, database: name, knownSecrets: signInValues, channel })
  window.foxwarmLog = log

  // Anything logged while an entry is being written is left out, so the log can't feed itself.
  let writing = false
  const write = (level: LogLevel, source: string, message: () => string) => {
    if (writing) return
    writing = true
    try { log.record(level, source, message()) } catch { /* Never affects the page. */ } finally { writing = false }
  }

  // console.debug stays untouched: it carries tooling chatter, not the app's messages.
  for (const method of ['log', 'info', 'warn', 'error'] as const) {
    const original = console[method]
    const level: LogLevel = method === 'log' ? 'info' : method
    console[method] = function (...args: unknown[]) {
      original.apply(console, args)
      write(level, 'console', () => formatArguments(args))
    }
  }

  window.addEventListener('error', (event: Event) => {
    if (event instanceof ErrorEvent) {
      write('error', 'error', () => event.error instanceof Error
        ? formatArguments([event.error])
        : `${event.message} (${event.filename}:${event.lineno}:${event.colno})`)
      return
    }
    const target = event.target
    if (target instanceof HTMLScriptElement) write('error', 'error', () => `Failed to load script ${target.src}`)
    else if (target instanceof HTMLLinkElement) write('error', 'error', () => `Failed to load ${target.rel} ${target.href}`)
  }, true)
  window.addEventListener('unhandledrejection', event => write('error', 'promise', () => `Unhandled rejection: ${formatArguments([event.reason])}`))

  write('info', 'page', () => `Page opened (${pageKind()}, ${document.visibilityState}${navigator.onLine ? '' : ', offline'})`)
  document.addEventListener('visibilitychange', () => {
    write('info', 'page', () => document.visibilityState === 'hidden' ? 'Page hidden' : 'Page visible')
    if (document.visibilityState === 'hidden') void log.flush()
  })
  window.addEventListener('pagehide', () => { write('info', 'page', () => 'Page closed'); void log.flush() })
  window.addEventListener('pageshow', event => { if (event.persisted) write('info', 'page', () => 'Page restored') })
  window.addEventListener('offline', () => write('warn', 'network', () => 'Network offline'))
  window.addEventListener('online', () => write('info', 'network', () => 'Network online'))
  try {
    if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) new PerformanceObserver(list => {
      for (const task of list.getEntries()) {
        if (task.duration >= LONG_TASK_MS) write('warn', 'performance', () => `Main thread blocked for ${Math.round(task.duration)} ms`)
      }
    }).observe({ type: 'longtask', buffered: true })
  } catch { /* Long task timing is optional. */ }
}

try { install() } catch { /* The page starts without a log. */ }
