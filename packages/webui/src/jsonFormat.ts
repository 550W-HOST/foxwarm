// JSON text handled without a parse/serialize round trip, which would change values: numbers
// beyond double precision (`9007199254740993`, `1e400`), `-0`, and the spelling of escapes.

type Token = { text: string; start: number; end: number; punct: boolean }

/** Splits valid JSON text into its lexemes: punctuation, strings, numbers and literals. */
function tokens(text: string): Token[] {
  const result: Token[] = []
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') { index++; continue }
    const start = index
    if ('{}[]:,'.includes(char)) {
      index++
      result.push({ text: char, start, end: index, punct: true })
      continue
    }
    if (char === '"') {
      index++
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1
      index++
    } else {
      while (index < text.length && !' \n\r\t{}[]:,"'.includes(text[index])) index++
    }
    result.push({ text: text.slice(start, index), start, end: index, punct: false })
  }
  return result
}

const isValid = (text: string) => {
  try { JSON.parse(text); return true } catch { return false }
}

/**
 * Indents JSON text without changing any value: every string, number and literal keeps its exact
 * source spelling. Returns null for text that isn't valid JSON.
 */
export function formatJson(text: string, indent = 2): string | null {
  if (!isValid(text)) return null
  const list = tokens(text)
  const pad = (depth: number) => '\n' + ' '.repeat(depth * indent)
  let out = ''
  let depth = 0
  for (let index = 0; index < list.length; index++) {
    const token = list[index].text
    if (token === '{' || token === '[') {
      const next = list[index + 1]?.text
      if (next === (token === '{' ? '}' : ']')) { out += token + next; index++; continue }
      depth++
      out += token + pad(depth)
    } else if (token === '}' || token === ']') {
      depth--
      out += pad(depth) + token
    } else if (token === ',') {
      out += ',' + pad(depth)
    } else if (token === ':') {
      out += ': '
    } else {
      out += token
    }
  }
  return out
}

/**
 * The exact source text of each member of a JSON object, by decoded key, in source order (a later
 * duplicate key wins, as in `JSON.parse`). Returns null when the text isn't a valid JSON object.
 */
export function jsonObjectMembers(text: string): Map<string, string> | null {
  if (!isValid(text)) return null
  const list = tokens(text)
  if (list[0]?.text !== '{') return null
  const members = new Map<string, string>()
  let index = 1
  while (index < list.length && list[index].text !== '}') {
    const key = JSON.parse(list[index].text) as string
    index += 2
    const first = list[index]
    let depth = 0
    let last = first
    for (; index < list.length; index++) {
      const token = list[index]
      if (token.punct && depth === 0 && (token.text === ',' || token.text === '}')) break
      if (token.text === '{' || token.text === '[') depth++
      else if (token.text === '}' || token.text === ']') depth--
      last = token
    }
    members.set(key, text.slice(first.start, last.end))
    if (list[index]?.text === ',') index++
  }
  return members
}

/**
 * Fetches a JSON object and returns one member's source text, indented. A failed request or a
 * missing member throws the response's `error` text, or `failure(status)`.
 */
export async function fetchJsonMemberText(url: string, key: string, failure: (status: number) => string): Promise<string> {
  const response = await fetch(url)
  const raw = await response.text()
  const value = response.ok ? jsonObjectMembers(raw)?.get(key) : undefined
  if (value === undefined) {
    let error: unknown
    try { error = (JSON.parse(raw) as { error?: unknown } | null)?.error } catch { /* not JSON */ }
    throw new Error(typeof error === 'string' && error ? error : failure(response.status))
  }
  return formatJson(value) ?? value
}

/** A JSON object written from members whose values are already JSON text. */
export const jsonObjectText = (members: Iterable<[string, string]>): string =>
  '{' + Array.from(members, ([key, value]) => JSON.stringify(key) + ':' + value).join(',') + '}'
