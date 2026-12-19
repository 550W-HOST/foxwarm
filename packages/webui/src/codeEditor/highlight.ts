// Static syntax highlighting for read-only code, such as code blocks in Markdown replies: the code
// editor's language data and parsers, without an editor. Loaded on demand (loader.ts). Tokens get
// `fw-syntax-*` classes, colored from the active theme's syntax palette in index.css.
import { LanguageDescription, type Language } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { highlightCode, tagHighlighter, tags } from '@lezer/highlight'

const highlighter = tagHighlighter([
  { tag: [tags.comment, tags.meta, tags.processingInstruction], class: 'fw-syntax-comment' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character, tags.url], class: 'fw-syntax-string' },
  { tag: [tags.number, tags.integer, tags.float], class: 'fw-syntax-number' },
  { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.modifier, tags.self], class: 'fw-syntax-keyword' },
  { tag: [tags.bool, tags.null, tags.atom, tags.literal, tags.unit, tags.constant(tags.variableName), tags.labelName], class: 'fw-syntax-literal' },
  { tag: tags.heading, class: 'fw-syntax-heading' },
  { tag: [tags.tagName, tags.typeName, tags.className, tags.namespace], class: 'fw-syntax-tag' },
  { tag: [tags.attributeName, tags.annotation, tags.macroName], class: 'fw-syntax-attribute' },
  { tag: [tags.propertyName, tags.definition(tags.propertyName)], class: 'fw-syntax-property' },
])

const loaded = new Map<string, Promise<Language | null>>()

function languageFor(name: string): Promise<Language | null> {
  const key = name.toLowerCase()
  let language = loaded.get(key)
  if (!language) {
    const description = LanguageDescription.matchLanguageName(languages, key, false)
    language = description ? description.load().then(support => support.language, () => null) : Promise.resolve(null)
    loaded.set(key, language)
  }
  return language
}

/** The code as highlighted nodes, or null when the language is unknown or fails to load. */
export async function highlightToFragment(code: string, languageName: string): Promise<DocumentFragment | null> {
  const language = await languageFor(languageName)
  if (!language) return null
  const fragment = document.createDocumentFragment()
  highlightCode(code, language.parser.parse(code), highlighter, (text, classes) => {
    if (!classes) { fragment.append(text); return }
    const span = document.createElement('span')
    span.className = classes
    span.textContent = text
    fragment.append(span)
  }, () => { fragment.append('\n') })
  return fragment
}
