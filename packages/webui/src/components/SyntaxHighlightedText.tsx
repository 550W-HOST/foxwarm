import { createContext, memo, useContext, type ReactNode } from 'react'
import { inferSimpleLanguage, type SimpleLanguage } from '../utils/languages'
import { tokenizeYaml } from './yamlTokens'

const tokenClass = {
  comment: 'text-fw-syntax-comment italic',
  string: 'text-fw-syntax-string',
  number: 'text-fw-syntax-number',
  keyword: 'text-fw-syntax-keyword font-semibold',
  literal: 'text-fw-syntax-literal font-semibold',
  heading: 'text-fw-syntax-heading font-semibold',
  tag: 'text-fw-syntax-tag',
  attr: 'text-fw-syntax-attribute',
  property: 'text-fw-syntax-property',
} as const

type TokenKind = keyof typeof tokenClass

const keywordPattern = (words: string[]) => `\\b(?:${words.join('|')})\\b`

const JS_TS_KEYWORDS = [
  'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'declare', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'finally', 'for', 'from', 'function', 'get', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'namespace', 'new', 'of', 'private', 'protected', 'public', 'readonly', 'return', 'set', 'static', 'super', 'switch', 'throw', 'try', 'type', 'typeof', 'var', 'void', 'while', 'with', 'yield'
]
const PYTHON_KEYWORDS = ['and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield']
const GO_KEYWORDS = ['break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var']
const RUST_KEYWORDS = ['as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'type', 'unsafe', 'use', 'where', 'while']
const C_FAMILY_KEYWORDS = ['auto', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete', 'do', 'else', 'enum', 'extern', 'false', 'finally', 'for', 'friend', 'if', 'inline', 'namespace', 'new', 'operator', 'private', 'protected', 'public', 'return', 'sizeof', 'static', 'struct', 'switch', 'template', 'this', 'throw', 'true', 'try', 'typedef', 'typename', 'using', 'virtual', 'void', 'volatile', 'while']
const JAVA_KEYWORDS = ['abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final', 'finally', 'float', 'for', 'if', 'implements', 'import', 'instanceof', 'int', 'interface', 'long', 'native', 'new', 'package', 'private', 'protected', 'public', 'return', 'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'transient', 'try', 'void', 'volatile', 'while']
const SQL_KEYWORDS = ['alter', 'and', 'as', 'by', 'case', 'create', 'delete', 'desc', 'distinct', 'drop', 'else', 'end', 'from', 'group', 'having', 'in', 'insert', 'into', 'is', 'join', 'left', 'limit', 'not', 'null', 'on', 'or', 'order', 'outer', 'right', 'select', 'set', 'table', 'then', 'union', 'update', 'values', 'when', 'where']

function buildCodeRegex(language: SimpleLanguage): RegExp | null {
  if (language === 'plaintext') return null
  if (language === 'html' || language === 'xml') return /(<!--[\s\S]*?-->|<\/?[A-Za-z][^>\s/]*(?:\s+[^>]*)?\/?>|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g
  if (language === 'json') return /("(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false|null)\b)/g
  if (language === 'css') return /(\/\*[\s\S]*?\*\/|#[0-9a-fA-F]{3,8}\b|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<![\w.#-])[.#]?[A-Za-z_-][\w-]*(?=\s*:)|-?\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms)?\b|\b(?:important|inherit|initial|unset|auto|none|block|inline|flex|grid|absolute|relative|fixed|sticky)\b)/g
  if (language === 'markdown') return /(<!--[\s\S]*?-->|`[^`]*`|\*\*[^*]+\*\*|^\s{0,3}#{1,6}\s.*$|\[[^\]]+\]\([^)]*\))/gm
  if (language === 'shell' || language === 'dockerfile') return /(#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\$\{?[A-Za-z_][\w]*\}?|\b(?:ARG|CMD|COPY|DO|ELSE|ENV|EXPOSE|FI|FOR|FROM|RUN|WORKDIR|case|do|done|elif|else|esac|export|fi|for|function|if|in|local|then|while)\b|-?\b\d+(?:\.\d+)?\b)/gm

  const keywords = language === 'python'
    ? PYTHON_KEYWORDS
    : language === 'go'
      ? GO_KEYWORDS
      : language === 'rust'
        ? RUST_KEYWORDS
        : language === 'cpp' || language === 'csharp'
          ? C_FAMILY_KEYWORDS
          : language === 'java'
            ? JAVA_KEYWORDS
            : language === 'sql'
              ? SQL_KEYWORDS
              : JS_TS_KEYWORDS

  // Python and Ruby comment with `#`; in Python `//` is floor division.
  const comments = language === 'python' || language === 'ruby' ? '#.*$' : '//.*$|/\\*[\\s\\S]*?\\*/'
  return new RegExp(
    '(' + comments + '|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`|' +
      keywordPattern(keywords) +
      '|-?\\b\\d+(?:\\.\\d+)?\\b)',
    'gm'
  )
}

function classifyToken(language: SimpleLanguage, value: string): TokenKind {
  if (language === 'markdown' && /^\s{0,3}#{1,6}\s/.test(value)) return 'heading'
  if (value.startsWith('//') || value.startsWith('#') || value.startsWith('/*') || value.startsWith('<!--')) return 'comment'
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith('`')) {
    if (language === 'json' && /"$/.test(value)) return 'property'
    return 'string'
  }
  if (/^-?\d/.test(value) || /^#[0-9a-fA-F]/.test(value)) return 'number'
  if (/^<\/?/.test(value)) return 'tag'
  if (language === 'css' && /^[.#]?[A-Za-z_-][\w-]*$/.test(value)) return 'property'
  if (/^(?:true|false|null|yes|no|on|off)$/i.test(value)) return 'literal'
  if (/^\$/.test(value)) return 'property'
  return 'keyword'
}

/** Set where a part of the text can be hidden (LimitedOutput): each line is then its own element. */
export const SplitLinesContext = createContext(false)

/** Whole lines, and long ones in pieces. */
const linePieces = (text: string) => text.match(/[^\n]{0,200}\n|[^\n]{1,200}/gu) ?? []

/**
 * Lexically highlighted text in the language of `filePath`, or of `language` when given. Memoized:
 * a long source or argument text is tokenized again only when it changes.
 */
export const SyntaxHighlightedText = memo(function SyntaxHighlightedText({ text, filePath, language: explicit }: { text: string; filePath?: string; language?: SimpleLanguage }): ReactNode {
  const splitLines = useContext(SplitLinesContext)
  const plain = (value: string, key: number): ReactNode => splitLines ? linePieces(value).map((piece, index) => <span key={`${key}-${index}`}>{piece}</span>) : value
  const token = (value: string, kind: TokenKind, key: number): ReactNode => splitLines && value.includes('\n')
    ? linePieces(value).map((piece, index) => <span key={`${key}-${index}`} className={tokenClass[kind]}>{piece}</span>)
    : <span key={key} className={tokenClass[kind]}>{value}</span>
  const language = explicit ?? inferSimpleLanguage(filePath)
  if (language === 'yaml' && text) {
    return <>{tokenizeYaml(text).map((item, index) => item.kind ? token(item.text, item.kind, index) : plain(item.text, index))}</>
  }
  const regex = buildCodeRegex(language)

  if (!regex || !text) return <>{plain(text, 0)}</>

  const nodes: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = regex.exec(text)) !== null) {
    const value = match[0]
    if (match.index > lastIndex) {
      nodes.push(plain(text.slice(lastIndex, match.index), nodes.length))
    }
    nodes.push(token(value, classifyToken(language, value), nodes.length))
    lastIndex = match.index + value.length

    if (value.length === 0) regex.lastIndex++
  }

  if (lastIndex < text.length) nodes.push(plain(text.slice(lastIndex), nodes.length))
  return <>{nodes}</>
})
