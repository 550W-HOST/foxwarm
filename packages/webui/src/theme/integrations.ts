import type { ThemeRuntimeSnapshot } from './runtime'

export function terminalThemeFromSnapshot(snapshot: ThemeRuntimeSnapshot) {
  const colors = snapshot.activeTheme.variants[snapshot.effectiveMode].colors
  return {
    background: colors.terminalBackground,
    foreground: colors.terminalForeground,
    cursor: colors.terminalCursor,
    cursorAccent: colors.terminalBackground,
    selectionBackground: colors.terminalSelection,
    black: colors.canvasEdge,
    red: colors.danger,
    green: colors.success,
    yellow: colors.warning,
    blue: colors.info,
    magenta: colors.special,
    cyan: colors.accent,
    white: colors.text,
    brightBlack: colors.textSubtle,
    brightRed: colors.danger,
    brightGreen: colors.success,
    brightYellow: colors.warning,
    brightBlue: colors.info,
    brightMagenta: colors.special,
    brightCyan: colors.accent,
    brightWhite: colors.textStrong,
  }
}

/** The code editor's (CodeMirror) palette and syntax colors for the active variant. */
export function codeEditorThemeFromSnapshot(snapshot: ThemeRuntimeSnapshot) {
  const variant = snapshot.activeTheme.variants[snapshot.effectiveMode]
  const colors = variant.colors
  return {
    dark: snapshot.effectiveMode === 'dark',
    fontFamily: variant.typography.codeFontFamily,
    colors: {
      background: colors.codeSurface,
      foreground: colors.codeText,
      caret: colors.accent,
      selection: colors.terminalSelection,
      inactiveSelection: colors.selected,
      activeLine: colors.hover,
      lineNumber: colors.textSubtle,
      activeLineNumber: colors.text,
      widgetBackground: colors.surfaceRaised,
      widgetBorder: colors.border,
      widgetText: colors.text,
      widgetMutedText: colors.textMuted,
      selectedItem: colors.accentSurface,
      selectedItemText: colors.textStrong,
      input: colors.input,
      inputText: colors.text,
      focusRing: colors.focusRing,
      searchMatch: colors.warningSurfaceStrong,
      searchMatchBorder: colors.warningBorder,
      foldPlaceholder: colors.neutralSurface,
      error: colors.danger,
      warning: colors.warning,
      info: colors.info,
    },
    syntax: {
      comment: colors.syntaxComment,
      string: colors.syntaxString,
      number: colors.syntaxNumber,
      keyword: colors.syntaxKeyword,
      literal: colors.syntaxLiteral,
      heading: colors.syntaxHeading,
      tag: colors.syntaxTag,
      attribute: colors.syntaxAttribute,
      property: colors.syntaxProperty,
    },
  }
}

export type CodeEditorTheme = ReturnType<typeof codeEditorThemeFromSnapshot>

export function mermaidThemeFromSnapshot(snapshot: ThemeRuntimeSnapshot) {
  const colors = snapshot.activeTheme.variants[snapshot.effectiveMode].colors
  return {
    theme: snapshot.effectiveMode === 'dark' ? 'dark' as const : 'neutral' as const,
    themeVariables: {
      background: colors.canvas,
      primaryColor: colors.accentSurface,
      primaryTextColor: colors.textStrong,
      primaryBorderColor: colors.accentBorder,
      secondaryColor: colors.infoSurface,
      secondaryTextColor: colors.text,
      secondaryBorderColor: colors.infoBorder,
      tertiaryColor: colors.surfaceSunken,
      tertiaryTextColor: colors.text,
      tertiaryBorderColor: colors.border,
      lineColor: colors.borderStrong,
      textColor: colors.text,
      mainBkg: colors.surface,
      nodeBorder: colors.borderStrong,
      clusterBkg: colors.surfaceSunken,
      clusterBorder: colors.border,
      edgeLabelBackground: colors.surfaceRaised,
      noteBkgColor: colors.warningSurface,
      noteTextColor: colors.text,
      noteBorderColor: colors.warningBorder,
      actorBkg: colors.surface,
      actorBorder: colors.borderStrong,
      actorTextColor: colors.textStrong,
      signalColor: colors.text,
      signalTextColor: colors.text,
      labelBoxBkgColor: colors.surface,
      labelBoxBorderColor: colors.border,
      labelTextColor: colors.text,
      loopTextColor: colors.text,
      activationBkgColor: colors.accentSurface,
      activationBorderColor: colors.accentBorder,
      sequenceNumberColor: colors.textInverse,
    },
  }
}
