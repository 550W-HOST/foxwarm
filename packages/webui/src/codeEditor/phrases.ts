import { t } from '../i18n/core'

/** CodeMirror's interface phrases (search panel, folding, completion and lint labels) in the active language. */
export function codeEditorPhrases(): Record<string, string> {
  return {
    Find: t('editor.phrase.find'),
    Replace: t('editor.phrase.replace'),
    next: t('editor.phrase.next'),
    previous: t('editor.phrase.previous'),
    all: t('editor.phrase.all'),
    'match case': t('editor.phrase.matchCase'),
    regexp: t('editor.phrase.regexp'),
    'by word': t('editor.phrase.byWord'),
    replace: t('editor.phrase.replaceOne'),
    'replace all': t('editor.phrase.replaceAll'),
    close: t('editor.phrase.close'),
    'current match': t('editor.phrase.currentMatch'),
    'on line': t('editor.phrase.onLine'),
    'replaced $ matches': t('editor.phrase.replacedMatches'),
    'replaced match on line $': t('editor.phrase.replacedMatchOnLine'),
    'Go to line': t('editor.phrase.goToLine'),
    go: t('editor.phrase.go'),
    'Folded lines': t('editor.phrase.foldedLines'),
    'Unfolded lines': t('editor.phrase.unfoldedLines'),
    // Between the line numbers of a folded range: "Folded lines 3 to 10."
    to: t('editor.phrase.to'),
    'Fold line': t('editor.phrase.foldLine'),
    'Unfold line': t('editor.phrase.unfoldLine'),
    'folded code': t('editor.phrase.foldedCode'),
    unfold: t('editor.phrase.unfold'),
    Completions: t('editor.phrase.completions'),
    Diagnostics: t('editor.phrase.diagnostics'),
    'No diagnostics': t('editor.phrase.noDiagnostics'),
    'Selection deleted': t('editor.phrase.selectionDeleted'),
    'Control character': t('editor.phrase.controlCharacter'),
  }
}
