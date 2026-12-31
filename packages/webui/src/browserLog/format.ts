// Turns console arguments into one bounded, redacted line of the browser log.
// Part of the inline startup script, so it imports nothing.

export const MAX_MESSAGE_CHARS = 8000
const MAX_ARGUMENT_CHARS = 2000
const MAX_VALUE_CHARS = 200
const MAX_ITEMS = 20
const MAX_DEPTH = 3
const MAX_STACK_CHARS = 6000

const REDACTED = '[redacted]'
const sensitiveKey = /token|secret|passw|passwd|pwd|authorization|cookie|signature|api[-_]?key|private[-_]?key|access[-_]?key|credential|ticket/i
/** Fields that carry what people wrote or what files hold; only their size is logged. */
const contentKey = /^(content|contents|text|body|parts|messages|prompt|draft|data|html|markdown|transcript|fileData|inlineData|value)$/i

const sensitiveParameter = /([?&#;](?:[^=&#;\s"'?<>]*(?:token|sig|key|secret|passw|pwd|auth|code|ticket|cred|grant|state|cap)[^=&#;\s"'?<>]*))=[^&#\s"'<>]+/gi
const sensitivePair = /((?:token|secret|password|passwd|authorization|cookie|signature|api[-_]?key)["']?\s*[:=]\s*)(?!["']?(?:\[redacted\]|(?:present|missing|null|undefined|true|false)\b))("[^"]*"|'[^']*'|[^\s,;&}\])]+)/gi
const tokenShapes = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|[a-fA-F0-9]{32,})\b/g
const opaque = /[A-Za-z0-9_+=-]{40,}/g
/** What precedes a request's trace ID in an HTTP diagnostic. It looks like a key but finds the server's log. */
const traceLabel = /\b(?:trace=|traceId: ")$/

/** Removes credentials from free text. `known` holds values that must never appear, such as this browser's sign-in. */
export function redact(text: string, known: readonly string[] = []): string {
  let result = text
  for (const value of known) if (value.length >= 6) result = result.split(value).join(REDACTED)
  return result
    .replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1${REDACTED}`)
    .replace(/(\/\/)[^/\s:@"']+:[^/\s@"']+@/g, `$1${REDACTED}@`)
    .replace(sensitiveParameter, `$1=${REDACTED}`)
    .replace(sensitivePair, `$1${REDACTED}`)
    // Looks behind by hand: older Safari rejects a lookbehind, and with it the whole startup script.
    .replace(tokenShapes, (match: string, offset: number, whole: string) =>
      /^[a-f0-9]{32}$/i.test(match) && traceLabel.test(whole.slice(Math.max(0, offset - 16), offset)) ? match : REDACTED)
    .replace(opaque, run => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run) ? REDACTED : run)
}

export function truncate(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}… [truncated ${text.length - limit} chars]`
}

function errorText(error: Error): string {
  const head = `${error.name}: ${error.message}`
  const stack = typeof error.stack === 'string' ? error.stack : ''
  // V8 stacks begin with the head; Firefox and Safari stacks hold frames only.
  return truncate(!stack ? head : stack.includes(error.message) ? stack : `${head}\n${stack}`, MAX_STACK_CHARS)
}

function sizeOf(value: unknown): string {
  return typeof value === 'string' ? `${value.length} chars` : Array.isArray(value) ? `${value.length} items` : 'object'
}

function describe(value: unknown, depth: number, seen: Set<object>): string {
  if (typeof value === 'string') return depth ? JSON.stringify(truncate(value, MAX_VALUE_CHARS)) : truncate(value, MAX_ARGUMENT_CHARS)
  if (typeof value === 'function') return '[function]'
  if (!value || typeof value !== 'object') return String(value)
  if (value instanceof Error) return errorText(value)
  if (typeof Node !== 'undefined' && value instanceof Node) return `<${value.nodeName.toLowerCase()}>`
  if (typeof Event !== 'undefined' && value instanceof Event) return `[${value.constructor.name} ${value.type}]`
  if (typeof Response !== 'undefined' && value instanceof Response) return `[Response ${value.status} ${value.url}]`
  if (typeof ArrayBuffer !== 'undefined' && (value instanceof ArrayBuffer || ArrayBuffer.isView(value))) return `[binary ${value.byteLength} bytes]`
  if (typeof Blob !== 'undefined' && value instanceof Blob) return `[blob ${value.size} bytes]`
  if (seen.has(value)) return '[circular]'
  if (depth >= MAX_DEPTH) return Array.isArray(value) ? `[${value.length} items]` : '{…}'
  seen.add(value)
  let result: string
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map(item => describe(item, depth + 1, seen))
    if (value.length > MAX_ITEMS) items.push(`… ${value.length - MAX_ITEMS} more`)
    result = `[${items.join(', ')}]`
  } else {
    const keys = Object.keys(value)
    const fields = keys.slice(0, MAX_ITEMS).map(key => {
      const field = (value as Record<string, unknown>)[key]
      if (sensitiveKey.test(key) && field) return `${key}: ${REDACTED}`
      if (contentKey.test(key) && field && (typeof field === 'string' || typeof field === 'object')) return `${key}: [omitted ${sizeOf(field)}]`
      return `${key}: ${describe(field, depth + 1, seen)}`
    })
    if (keys.length > MAX_ITEMS) fields.push(`… ${keys.length - MAX_ITEMS} more`)
    result = `{${fields.join(', ')}}`
  }
  seen.delete(value)
  return result
}

/** Formats console arguments, including `%s`-style substitutions, within the size limits. */
export function formatArguments(args: readonly unknown[]): string {
  const rest = [...args]
  let head = ''
  if (typeof rest[0] === 'string' && rest[0].includes('%')) {
    const format = truncate(rest.shift() as string, MAX_ARGUMENT_CHARS)
    head = format.replace(/%([sdifoOc%])/g, (match, kind) => {
      if (kind === '%') return '%'
      if (!rest.length) return match
      const value = rest.shift()
      return kind === 'c' ? '' : describe(value, 0, new Set())
    })
  }
  const parts = rest.map(value => {
    try { return describe(value, 0, new Set()) } catch { return '[unreadable]' }
  })
  return (head ? [head, ...parts] : parts).join(' ')
}

/** The stored form of a message: redacted, then cut to the entry limit. */
export function cleanMessage(message: string, known: readonly string[] = []): string {
  // Cut generously before redacting, so a huge message costs a bounded amount.
  return truncate(redact(truncate(message, MAX_MESSAGE_CHARS * 2), known), MAX_MESSAGE_CHARS)
}
