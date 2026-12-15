// Lexical YAML highlighting, line by line: keys, quoted and plain scalars, numbers, literals,
// comments, anchors and tags, flow collections, and block scalars (`|-` and its indented lines).
// It reads display text only and never parses or validates a document.

export type YamlTokenKind = 'comment' | 'string' | 'number' | 'literal' | 'property' | 'keyword'
export interface YamlToken { kind?: YamlTokenKind; text: string }

const NUMBER = /^[-+]?(?:\d[\d_]*(?:\.\d*)?(?:[eE][-+]?\d+)?|\.\d+(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/
const LITERAL = /^(?:true|True|TRUE|false|False|FALSE|null|Null|NULL|~)$/
const BLOCK_HEADER = /^([|>][-+1-9]*)(\s+#.*)?$/
const FLOW = ',[]{}'
// A plain key can't start with a YAML indicator; a quoted key is matched whole.
const PLAIN_KEY_START = /[^\s"'#{}[\],&*!|>%@`]/
const QUOTED_KEY = /^(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*')/
const SEPARATOR = /:(?=\s|$)/
const SPACE = /\s/
// Sticky patterns, matched at an index of a long line without copying its rest.
const DOUBLE_QUOTED = /"(?:\\.|[^"\\])*"?/y
const SINGLE_QUOTED = /'(?:''|[^'])*'?/y
const FLOW_KEY_COLON = /\s*:(?=\s|[,\]}]|$)/y
const NODE_PROPERTY = /[&*!][^\s,[\]{}]*/y

export function tokenizeYaml(text: string): YamlToken[] {
  const tokens: YamlToken[] = []
  const push = (value: string, kind?: YamlTokenKind) => {
    if (!value) return
    const last = tokens[tokens.length - 1]
    if (last && last.kind === kind) last.text += value
    else tokens.push(kind ? { kind, text: value } : { text: value })
  }
  // Lines indented deeper than this column belong to an open block scalar.
  let blockColumn = -1
  const lines = text.split('\n')
  lines.forEach((line, index) => {
    const newline = index < lines.length - 1 ? '\n' : ''
    const indent = line.length - line.trimStart().length
    if (blockColumn >= 0) {
      if (!line.trim() || indent > blockColumn) {
        push(line + newline, 'string')
        return
      }
      blockColumn = -1
    }
    blockColumn = tokenizeLine(line, indent, push)
    push(newline)
  })
  return tokens
}

/** One line outside a block scalar; returns the column a block scalar it opens is nested under, or -1. */
function tokenizeLine(line: string, indent: number, push: (value: string, kind?: YamlTokenKind) => void): number {
  push(line.slice(0, indent))
  let rest = line.slice(indent)
  if (rest.startsWith('#')) {
    push(rest, 'comment')
    return -1
  }
  const marker = /^(?:---|\.\.\.)(?=\s|$)/.exec(rest)
  if (marker) {
    push(marker[0], 'keyword')
    rest = rest.slice(marker[0].length)
  }
  let column = indent
  let parent = indent
  for (let item = /^-(?: +|$)/.exec(rest); item; item = /^-(?: +|$)/.exec(rest)) {
    parent = column
    push(item[0])
    column += item[0].length
    rest = rest.slice(item[0].length)
  }
  const key = readKey(rest)
  if (key) {
    parent = column
    push(key.name, 'property')
    push(rest.slice(key.name.length, key.end))
    rest = rest.slice(key.end)
  }
  const lead = rest.length - rest.trimStart().length
  push(rest.slice(0, lead))
  rest = rest.slice(lead)
  const block = BLOCK_HEADER.exec(rest)
  if (block) {
    push(block[1], 'keyword')
    if (block[2]) {
      const gap = block[2].length - block[2].trimStart().length
      push(block[2].slice(0, gap))
      push(block[2].slice(gap), 'comment')
    }
    return parent
  }
  tokenizeValue(rest, push)
  return -1
}

/**
 * The key a line starts with and the end of its colon: quoted, or plain text up to the first colon
 * followed by a space or the line end. One forward search each, so a long line stays linear.
 */
function readKey(text: string): { name: string; end: number } | undefined {
  const quoted = QUOTED_KEY.exec(text)
  if (quoted) {
    const after = /^\s*:(?=\s|$)/.exec(text.slice(quoted[0].length))
    return after ? { name: quoted[0], end: quoted[0].length + after[0].length } : undefined
  }
  if (!PLAIN_KEY_START.test(text[0] ?? '')) return undefined
  const colon = SEPARATOR.exec(text)
  if (!colon) return undefined
  const name = text.slice(0, colon.index).trimEnd()
  return name ? { name, end: colon.index + 1 } : undefined
}

/** A scalar or flow collection on one line. */
function tokenizeValue(text: string, push: (value: string, kind?: YamlTokenKind) => void) {
  let depth = 0
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (SPACE.test(char)) {
      let end = index + 1
      while (end < text.length && SPACE.test(text[end])) end++
      push(text.slice(index, end))
      index = end
      continue
    }
    if (char === '#' && (index === 0 || SPACE.test(text[index - 1]))) {
      push(text.slice(index), 'comment')
      return
    }
    if (char === '"' || char === "'") {
      const pattern = char === '"' ? DOUBLE_QUOTED : SINGLE_QUOTED
      pattern.lastIndex = index
      const quoted = pattern.exec(text)![0]
      index += quoted.length
      // A quoted key inside a flow mapping.
      FLOW_KEY_COLON.lastIndex = index
      push(quoted, depth > 0 && FLOW_KEY_COLON.test(text) ? 'property' : 'string')
      continue
    }
    if (FLOW.includes(char)) {
      if (char === '[' || char === '{') depth++
      else if (char !== ',') depth = Math.max(0, depth - 1)
      push(char)
      index++
      continue
    }
    if (char === '&' || char === '*' || char === '!') {
      NODE_PROPERTY.lastIndex = index
      const name = NODE_PROPERTY.exec(text)![0]
      push(name, 'keyword')
      index += name.length
      continue
    }
    let end = index
    while (end < text.length) {
      const next = text[end]
      if (depth > 0 && FLOW.includes(next)) break
      if (next === '#' && end > index && SPACE.test(text[end - 1])) break
      if (next === ':' && (end + 1 >= text.length || SPACE.test(text[end + 1]) || (depth > 0 && FLOW.includes(text[end + 1])))) break
      end++
    }
    if (end === index) {
      push(char)
      index++
      continue
    }
    const scalar = text.slice(index, end).trimEnd()
    const kind: YamlTokenKind = text[end] === ':' ? 'property'
      : NUMBER.test(scalar) ? 'number'
        : LITERAL.test(scalar) ? 'literal' : 'string'
    push(scalar, kind)
    index += scalar.length
  }
}
