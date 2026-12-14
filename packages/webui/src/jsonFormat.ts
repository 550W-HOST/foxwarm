// JSON text handled without a parse/serialize round trip, which would change values: numbers
// beyond double precision (`9007199254740993`, `1e400`), `-0`, and the spelling of escapes.

/** Splits valid JSON text into its lexemes: punctuation, strings, numbers and literals. */
function tokens(text: string): string[] {
  const result: string[] = []
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') { index++; continue }
    const start = index
    if ('{}[]:,'.includes(char)) {
      index++
      result.push(char)
      continue
    }
    if (char === '"') {
      index++
      while (index < text.length && text[index] !== '"') index += text[index] === '\\' ? 2 : 1
      index++
    } else {
      while (index < text.length && !' \n\r\t{}[]:,"'.includes(text[index])) index++
    }
    result.push(text.slice(start, index))
  }
  return result
}

const isValid = (text: string) => {
  try { JSON.parse(text); return true } catch { return false }
}

/** The default output budget: indentation grows with depth, so deep nesting can multiply the size. */
export const formatBudget = (length: number) => 3 * length + 64 * 1024

/**
 * Indents JSON text without changing any value: every string, number and literal keeps its exact
 * source spelling. Returns null, and never throws, for text that isn't valid JSON or whose
 * indented form would exceed `budget` characters; callers then show the source text.
 */
export function formatJson(text: string, indent = 2, budget = formatBudget(text.length)): string | null {
  try {
    if (!isValid(text)) return null
    const list = tokens(text)
    const out: string[] = []
    let length = 0
    let depth = 0
    const push = (value: string) => { out.push(value); length += value.length }
    const pad = () => {
      push('\n')
      push(' '.repeat(depth * indent))
    }
    for (let index = 0; index < list.length; index++) {
      const token = list[index]
      if (token === '{' || token === '[') {
        const next = list[index + 1]
        if (next === (token === '{' ? '}' : ']')) { push(token + next); index++ } else {
          depth++
          push(token)
          pad()
        }
      } else if (token === '}' || token === ']') {
        depth--
        pad()
        push(token)
      } else if (token === ',') {
        push(',')
        pad()
      } else if (token === ':') {
        push(': ')
      } else {
        push(token)
      }
      if (length > budget) return null
    }
    return out.join('')
  } catch {
    return null
  }
}
