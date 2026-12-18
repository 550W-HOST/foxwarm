// Reading JSON text that is still arriving, for display only: streaming tool-call arguments and ctl
// commands. Nothing here is used to run or authorize a call.

/**
 * The deepest nesting a display reads: Main parses tool-call arguments with System.Text.Json's
 * default depth limit of 64, so deeper arguments end as a parse error and keep their raw text.
 */
const MAX_DEPTH = 64

/** How much received text a recovered prefix may leave unread: a key or scalar still arriving. */
const STREAMING_TAIL_LIMIT = 256

/**
 * The arguments object a streaming call's text reads as so far, or undefined when the text
 * doesn't read as an object or stops reading as JSON well before its end, so it stays raw.
 */
export function readStreamingArguments(text: string): Record<string, unknown> | undefined {
  const read = readPartialJson(text)
  if (!read || !read.value || typeof read.value !== 'object' || Array.isArray(read.value)) return undefined
  return text.length - read.covered <= STREAMING_TAIL_LIMIT ? read.value as Record<string, unknown> : undefined
}

/**
 * The value of JSON text that may still be arriving, with the length of the received text it
 * covers: complete text as it is, otherwise the longest readable prefix with its open strings,
 * arrays and objects closed. A string value keeps the characters received so far; what follows
 * the covered length is an unfinished key, number, literal or escape, or text that no longer
 * reads as JSON. Text nested deeper than Main accepts doesn't read.
 */
export function readPartialJson(text: string): { value: unknown; covered: number } | undefined {
  const stack: Array<{ close: '}' | ']'; key: boolean }> = []
  // The end of the last complete prefix. Every push and pop marks one, so the stack at the end
  // of the text is also the stack at that point.
  let safeEnd = -1, inString = false, isKey = false, escaped = false
  // Where an unfinished `\u` escape starts, and how many hex digits it has.
  let unicodeStart = -1, unicodeDigits = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    const top = stack[stack.length - 1]
    if (inString) {
      if (unicodeStart >= 0) {
        if (/[0-9a-fA-F]/.test(char) && ++unicodeDigits < 4) continue
        unicodeStart = -1
        if (unicodeDigits === 4) continue
      }
      if (escaped) {
        escaped = false
        if (char === 'u') { unicodeStart = index - 1; unicodeDigits = 0 }
      } else if (char === '\\') escaped = true
      else if (char === '"') {
        inString = false
        if (!isKey) safeEnd = index + 1
      }
    } else if (char === '"') {
      inString = true
      isKey = top?.close === '}' && top.key
    } else if (char === '{' || char === '[') {
      if (stack.length >= MAX_DEPTH) return undefined
      stack.push({ close: char === '{' ? '}' : ']', key: char === '{' })
      safeEnd = index + 1
    } else if (char === '}' || char === ']') {
      stack.pop()
      safeEnd = index + 1
    } else if (char === ',') {
      safeEnd = index
      if (top?.close === '}') top.key = true
    } else if (char === ':' && top) top.key = false
  }
  try { return { value: JSON.parse(text), covered: text.length } } catch { /* Read the received prefix. */ }
  const closers = stack.map(frame => frame.close).reverse().join('')
  const candidates: Array<{ text: string; covered: number }> = []
  if (inString && !isKey) {
    // A half-received escape is held back rather than shown as text.
    const end = escaped ? text.length - 1 : unicodeStart >= 0 ? unicodeStart : text.length
    candidates.push({ text: text.slice(0, end) + '"' + closers, covered: end })
  } else if (!inString && /["}\]{[]\s*$/.test(text)) candidates.push({ text: text + closers, covered: text.length })
  if (safeEnd >= 0) candidates.push({ text: text.slice(0, safeEnd) + closers, covered: safeEnd })
  for (const candidate of candidates) {
    try { return { value: JSON.parse(candidate.text), covered: candidate.covered } } catch { /* Try the last complete prefix. */ }
  }
  return undefined
}
