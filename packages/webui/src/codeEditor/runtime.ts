// The code editor behind SimpleCodeEditor: CodeMirror with the WebUI theme, phrases and editing
// defaults. Loaded on first editor use (loader.ts); YAML language-server support is a separate
// module (yamlLanguageSupport.ts) passed in as an extension.
import { Annotation, Compartment, EditorSelection, EditorState, StateEffect, StateField, type Extension } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder as placeholderText,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import {
  bracketMatching,
  foldable,
  foldEffect,
  foldGutter,
  foldKeymap,
  forceParsing,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  LanguageDescription,
  syntaxHighlighting,
  type LanguageSupport,
} from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete'
import { diagnosticCount, forEachDiagnostic } from '@codemirror/lint'
import { tags } from '@lezer/highlight'
import { codeEditorThemeFromSnapshot, type CodeEditorTheme } from '../theme/integrations'
import { getThemeSnapshot, THEME_CHANGED_EVENT } from '../theme/runtime'
import { subscribeLocale } from '../i18n/core'
import { codeEditorPhrases } from './phrases'
import { lineBreakOf, normalizeLineBreaks } from './lineBreaks'

/** Marks a parent-driven value replacement, which is not reported back through `onChange`. */
const controlledValue = Annotation.define<boolean>()

const squiggle = (color: string) => `url("data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="6" height="3"><path d="m0 2.5 l2 -1.5 l1 0 l2 1.5 l1 0" stroke="${color}" fill="none" stroke-width=".7"/></svg>`,
)}")`

/** Mixes a theme color toward transparent, for highlights drawn over text and selections. */
const translucent = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`

function themeExtension(theme: CodeEditorTheme): Extension {
  const color = theme.colors
  const syntax = theme.syntax
  return [
    EditorView.theme({
      '&': { height: '100%', backgroundColor: color.background, color: color.foreground, fontSize: '13px' },
      '&.cm-focused': { outline: 'none' },
      '.cm-scroller': { fontFamily: theme.fontFamily, lineHeight: '20px', overflow: 'auto' },
      '.cm-content': { caretColor: color.caret },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: color.caret },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-content ::selection': { backgroundColor: color.selection },
      '.cm-selectionBackground': { backgroundColor: color.inactiveSelection },
      '.cm-activeLine': { backgroundColor: translucent(color.activeLine, 55) },
      '.cm-selectionMatch': { backgroundColor: translucent(color.selection, 45) },
      '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: translucent(color.selection, 60), outline: `1px solid ${color.widgetBorder}` },
      '.cm-gutters': { backgroundColor: color.background, color: color.lineNumber, border: 'none' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: color.activeLineNumber },
      '.cm-foldPlaceholder': { backgroundColor: color.foldPlaceholder, border: `1px solid ${color.widgetBorder}`, color: color.widgetMutedText },
      '.cm-tooltip': { backgroundColor: color.widgetBackground, color: color.widgetText, border: `1px solid ${color.widgetBorder}`, borderRadius: '4px' },
      '.cm-tooltip .cm-tooltip-arrow:before': { borderTopColor: color.widgetBorder, borderBottomColor: color.widgetBorder },
      '.cm-tooltip .cm-tooltip-arrow:after': { borderTopColor: color.widgetBackground, borderBottomColor: color.widgetBackground },
      '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: theme.fontFamily, maxHeight: '15em' },
      '.cm-tooltip.cm-tooltip-autocomplete > ul > li': { padding: '1px 6px' },
      '.cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: color.selectedItem, color: color.selectedItemText },
      '.cm-completionDetail': { color: color.widgetMutedText, fontStyle: 'normal', marginLeft: '1em' },
      '.cm-completionMatchedText': { textDecoration: 'none', fontWeight: '600' },
      '.cm-tooltip.cm-completionInfo, .cm-lsp-hover-tooltip': { maxWidth: '32em', padding: '4px 8px', lineHeight: '1.45' },
      '.cm-lsp-documentation code': { fontFamily: theme.fontFamily, fontSize: '12px' },
      '.cm-panels': { backgroundColor: color.widgetBackground, color: color.widgetText },
      '.cm-panels.cm-panels-top': { borderBottom: `1px solid ${color.widgetBorder}` },
      '.cm-panels.cm-panels-bottom': { borderTop: `1px solid ${color.widgetBorder}` },
      '.cm-textfield': { backgroundColor: color.input, color: color.inputText, border: `1px solid ${color.widgetBorder}`, borderRadius: '3px' },
      '.cm-textfield:focus': { outline: `1px solid ${color.focusRing}` },
      '.cm-button': { backgroundImage: 'none', backgroundColor: color.input, color: color.inputText, border: `1px solid ${color.widgetBorder}`, borderRadius: '3px' },
      '.cm-button:active': { backgroundImage: 'none', backgroundColor: color.selectedItem },
      '.cm-searchMatch': { backgroundColor: color.searchMatch, outline: `1px solid ${color.searchMatchBorder}` },
      '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: color.selection },
      '.cm-lintRange-error': { backgroundImage: squiggle(color.error) },
      '.cm-lintRange-warning': { backgroundImage: squiggle(color.warning) },
      '.cm-lintRange-info, .cm-lintRange-hint': { backgroundImage: squiggle(color.info) },
      '.cm-diagnostic-error': { borderLeftColor: color.error },
      '.cm-diagnostic-warning': { borderLeftColor: color.warning },
      '.cm-diagnostic-info, .cm-diagnostic-hint': { borderLeftColor: color.info },
    }, { dark: theme.dark }),
    syntaxHighlighting(HighlightStyle.define([
      { tag: [tags.comment, tags.meta, tags.processingInstruction], color: syntax.comment },
      { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.character, tags.url], color: syntax.string },
      { tag: [tags.number, tags.integer, tags.float], color: syntax.number },
      { tag: [tags.keyword, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword, tags.modifier, tags.self], color: syntax.keyword },
      { tag: [tags.bool, tags.null, tags.atom, tags.literal, tags.unit, tags.constant(tags.variableName), tags.labelName], color: syntax.literal },
      { tag: tags.heading, color: syntax.heading, fontWeight: 'bold' },
      { tag: [tags.tagName, tags.typeName, tags.className, tags.namespace], color: syntax.tag },
      { tag: [tags.attributeName, tags.annotation, tags.macroName], color: syntax.attribute },
      { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: syntax.property },
      { tag: tags.link, color: syntax.string, textDecoration: 'underline' },
      { tag: tags.emphasis, fontStyle: 'italic' },
      { tag: tags.strong, fontWeight: 'bold' },
      { tag: tags.strikethrough, textDecoration: 'line-through' },
      { tag: tags.invalid, color: theme.colors.error },
    ])),
  ]
}

/**
 * The language for an explicit language name, or else for a file name (by exact name, then
 * extension). Language packages load on demand; a failed load leaves plain text.
 */
export async function loadEditorLanguage(language: string | undefined, fileName: string | undefined): Promise<LanguageSupport | null> {
  const description = language
    ? LanguageDescription.matchLanguageName(languages, language, false)
    : fileName ? LanguageDescription.matchFilename(languages, fileName) : null
  if (!description) return null
  return description.load().catch((error) => {
    console.warn('Code editor language failed to load:', error)
    return null
  })
}

/** Folds every foldable range at nesting `level` (1 = outermost), like Monaco's fold-level action. */
function foldToLevel(view: EditorView, level: number) {
  // Parse the whole document into the view's state first: the initial parse stops after the
  // visible part, and `foldable` reads the tree stored in the state it is given.
  forceParsing(view, view.state.doc.length, 5000)
  const { state } = view
  const effects = []
  const openEnds: number[] = []
  for (let number = 1; number <= state.doc.lines; number += 1) {
    const line = state.doc.line(number)
    const range = foldable(state, line.from, line.to)
    if (!range) continue
    while (openEnds.length && openEnds[openEnds.length - 1] < range.from) openEnds.pop()
    if (openEnds.length + 1 === level) effects.push(foldEffect.of(range))
    openEnds.push(range.to)
  }
  if (effects.length) view.dispatch({ effects })
}

export type CodeEditorOptions = {
  parent: HTMLElement
  value: string
  readOnly: boolean
  wordWrap: boolean
  ariaLabel: string
  placeholder?: string
  language: LanguageSupport | null
  /** Further extensions, such as YAML language-server support. */
  extensions?: Extension
  onChange: (value: string) => void
  onDiagnosticCount: (count: number) => void
}

const setNotedLines = StateEffect.define<ReadonlyArray<{ start: number; end: number }>>()
const notedLine = Decoration.line({ class: 'cm-fw-note' })
const notedLines = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = value.map(transaction.changes)
    for (const effect of transaction.effects) if (effect.is(setNotedLines)) {
      const { doc } = transaction.state
      const lines = new Set(effect.value.flatMap(({ start, end }) => Array.from({ length: Math.max(0, Math.min(end, doc.lines) - start + 1) }, (_, index) => start + index)))
      next = Decoration.set([...lines].sort((a, b) => a - b).map(line => notedLine.range(doc.line(line).from)))
    }
    return next
  },
  provide: field => EditorView.decorations.from(field),
})

export type CodeEditorHandle = ReturnType<typeof createCodeEditor>

/** Diagnostics in the editor. The lint state stores a multi-line or overlapped diagnostic as several ranges. */
function countDiagnostics(state: EditorState) {
  if (diagnosticCount(state) === 0) return 0
  let count = 0
  forEachDiagnostic(state, () => { count += 1 })
  return count
}

export function createCodeEditor(options: CodeEditorOptions) {
  const theme = new Compartment()
  const phrases = new Compartment()
  const editing = new Compartment()
  const wrapping = new Compartment()
  const language = new Compartment()
  let diagnostics = 0
  // A file with Windows line endings is edited as LF text and handed back with CRLF, as it came.
  let lineBreak = lineBreakOf(options.value)

  const editingExtensions = (readOnly: boolean): Extension => readOnly
    ? EditorState.readOnly.of(true)
    : [closeBrackets(), highlightSelectionMatches(), keymap.of([...closeBracketsKeymap, indentWithTab])]

  const view = new EditorView({
    parent: options.parent,
    state: EditorState.create({
      doc: options.value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        foldGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        search({ top: true }),
        EditorState.tabSize.of(2),
        indentUnit.of('  '),
        EditorState.allowMultipleSelections.of(true),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...foldKeymap]),
        EditorView.contentAttributes.of({ 'aria-label': options.ariaLabel }),
        EditorView.editorAttributes.of({ class: 'foxwarm-code-editor' }),
        options.placeholder ? placeholderText(options.placeholder) : [],
        theme.of(themeExtension(codeEditorThemeFromSnapshot(getThemeSnapshot()))),
        phrases.of(EditorState.phrases.of(codeEditorPhrases())),
        editing.of(editingExtensions(options.readOnly)),
        wrapping.of(options.wordWrap ? EditorView.lineWrapping : []),
        language.of(options.language ?? []),
        options.extensions ?? [],
        notedLines,
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((transaction) => transaction.annotation(controlledValue))) {
            options.onChange(update.state.doc.sliceString(0, update.state.doc.length, lineBreak))
          }
          const count = countDiagnostics(update.state)
          if (count !== diagnostics) {
            diagnostics = count
            options.onDiagnosticCount(count)
          }
        }),
      ],
    }),
  })

  const syncTheme = () => view.dispatch({ effects: theme.reconfigure(themeExtension(codeEditorThemeFromSnapshot(getThemeSnapshot()))) })
  window.addEventListener(THEME_CHANGED_EVENT, syncTheme)
  const unsubscribeLocale = subscribeLocale(() => view.dispatch({ effects: phrases.reconfigure(EditorState.phrases.of(codeEditorPhrases())) }))

  return {
    view,
    /**
     * A parent-driven value: the changed span and the complete previous selection (each range's
     * anchor and head, clamped to the new length) in one transaction ([D-editor-controlled-selection]).
     * The comparison, the change and the selection all use the editor's LF text.
     */
    setValue(incoming: string) {
      lineBreak = lineBreakOf(incoming, lineBreak)
      const value = normalizeLineBreaks(incoming)
      const current = view.state.doc.toString()
      if (current === value) return
      const shorter = Math.min(current.length, value.length)
      let start = 0
      while (start < shorter && current.charCodeAt(start) === value.charCodeAt(start)) start += 1
      let end = 0
      while (end < shorter - start && current.charCodeAt(current.length - 1 - end) === value.charCodeAt(value.length - 1 - end)) end += 1
      const length = value.length
      const { ranges, mainIndex } = view.state.selection
      view.dispatch({
        changes: { from: start, to: current.length - end, insert: value.slice(start, value.length - end) },
        selection: EditorSelection.create(ranges.map((range) => EditorSelection.range(Math.min(range.anchor, length), Math.min(range.head, length))), mainIndex),
        annotations: controlledValue.of(true),
      })
    },
    setReadOnly(readOnly: boolean) {
      view.dispatch({ effects: editing.reconfigure(editingExtensions(readOnly)) })
    },
    setWordWrap(wordWrap: boolean) {
      view.dispatch({ effects: wrapping.reconfigure(wordWrap ? EditorView.lineWrapping : []) })
    },
    setLanguage(support: LanguageSupport | null) {
      view.dispatch({ effects: language.reconfigure(support ?? []) })
    },
    foldToLevel(level: number) {
      foldToLevel(view, level)
    },
    focus() {
      view.focus()
    },
    /** The selected text with its one-based lines; without a selection, the cursor's line. */
    selection() {
      const { from, to, empty } = view.state.selection.main
      const first = view.state.doc.lineAt(from), last = view.state.doc.lineAt(to)
      // A selection that ends at the start of a line doesn't include it.
      const end = !empty && to === last.from && last.number > first.number ? last.number - 1 : last.number
      return { text: empty ? first.text : view.state.sliceDoc(from, to), start: first.number, end, empty, box: view.coordsAtPos(to) }
    },
    /** Marks the lines that have notes. */
    setNotedLines(lines: ReadonlyArray<{ start: number; end: number }>) {
      view.dispatch({ effects: setNotedLines.of(lines) })
    },
    /** Puts the cursor at a one-based line and column, scrolled into view, and focuses the editor. */
    revealPosition(lineNumber: number, column: number) {
      const line = view.state.doc.line(Math.min(Math.max(1, lineNumber), view.state.doc.lines))
      const at = Math.min(line.from + Math.max(0, column - 1), line.to)
      view.dispatch({ selection: EditorSelection.cursor(at), effects: EditorView.scrollIntoView(at, { y: 'center' }) })
      view.focus()
    },
    destroy() {
      window.removeEventListener(THEME_CHANGED_EVENT, syncTheme)
      unsubscribeLocale()
      view.destroy()
    },
  }
}
