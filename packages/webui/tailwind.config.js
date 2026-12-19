const foxwarmColor = (name) => ({ opacityValue }) => {
  const color = `var(--foxwarm-color-${name})`
  if (opacityValue === undefined) return color
  const numericOpacity = Number(opacityValue)
  const percentage = Math.round(numericOpacity * 10_000) / 100
  return Number.isFinite(numericOpacity)
    ? `color-mix(in srgb, ${color} ${percentage}%, transparent)`
    : color
}

const foxwarmColors = Object.fromEntries([
  'sidebar-surface', 'tab-bar-surface', 'workbench-header-surface', 'status-bar-surface', 'accent-text',
  'canvas', 'canvas-edge', 'surface', 'surface-raised', 'surface-sunken', 'input', 'overlay',
  'hover', 'selected', 'border-muted', 'border', 'border-strong', 'text', 'text-muted',
  'text-subtle', 'text-strong', 'text-inverse', 'accent', 'accent-muted', 'accent-surface',
  'accent-surface-strong', 'accent-border', 'focus-ring', 'neutral', 'neutral-surface',
  'neutral-border', 'info', 'info-surface', 'info-surface-strong', 'info-border', 'success',
  'success-surface', 'success-surface-strong', 'success-border', 'tool', 'tool-surface',
  'tool-surface-strong', 'tool-border', 'warning', 'warning-surface',
  'warning-surface-strong', 'warning-border', 'danger', 'danger-surface', 'danger-surface-strong',
  'danger-border', 'special', 'special-surface', 'special-border', 'user-surface', 'user-text',
  'assistant-surface', 'assistant-text', 'thread-text', 'reasoning-surface', 'reasoning-surface-strong',
  'system-surface', 'system-surface-strong', 'system-text', 'system-accent', 'system-border', 'code-surface',
  'code-text', 'assistant-code-surface', 'assistant-code-text', 'inline-code-surface', 'inline-code-text', 'diff-added-surface',
  'diff-added-surface-strong', 'diff-added-text', 'diff-removed-surface', 'diff-removed-surface-strong', 'diff-removed-text',
  'syntax-comment', 'syntax-string', 'syntax-number', 'syntax-keyword', 'syntax-literal',
  'syntax-heading', 'syntax-tag', 'syntax-attribute', 'syntax-property',
  'scrollbar-track', 'scrollbar-thumb', 'scrollbar-thumb-hover', 'context-viewport', 'terminal-background',
  'terminal-foreground', 'terminal-cursor', 'terminal-selection',
].map(name => [name, foxwarmColor(name)]))

// Token utilities: `<utility>-fw-<role>` reads the active theme's value. The variables come from
// the theme runtime (`themeVariantCssVariables`) or are derived from them in `index.css` `:root`.
const foxwarmHeights = {
  'fw-control': 'var(--foxwarm-control-height-px)',
  'fw-control-compact': 'var(--foxwarm-control-compact-height)',
  'fw-menu-item': 'var(--foxwarm-menu-item-height)',
}

/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: { fw: foxwarmColors },
      fontFamily: {
        'fw-ui': ['var(--foxwarm-ui-font-family)'],
        'fw-message': ['var(--foxwarm-message-font-family)'],
        'fw-code': ['var(--foxwarm-code-font-family)'],
      },
      // Size keys don't collide with `fw` color names, so `text-fw-small` and `text-fw-text-muted` coexist.
      fontSize: {
        'fw-title': ['var(--foxwarm-title-font-size)', { lineHeight: '1.35' }],
        'fw-ui': ['var(--foxwarm-ui-font-size-px)', { lineHeight: 'var(--foxwarm-ui-line-height)' }],
        'fw-control': ['var(--foxwarm-control-font-size-px)', { lineHeight: '1.4' }],
        'fw-small': ['var(--foxwarm-small-font-size-px)', { lineHeight: '1.35' }],
        'fw-caption': ['var(--foxwarm-caption-font-size)', { lineHeight: '1.3' }],
      },
      borderRadius: {
        'fw-sm': 'var(--foxwarm-radius-small-px)',
        'fw-md': 'var(--foxwarm-radius-medium-px)',
        'fw-lg': 'var(--foxwarm-radius-large-px)',
        'fw-control': 'var(--foxwarm-control-radius-px)',
        'fw-tag': 'var(--foxwarm-tag-radius-px)',
      },
      height: foxwarmHeights,
      minHeight: foxwarmHeights,
      boxShadow: {
        'fw-float': 'var(--foxwarm-panel-shadow)',
      },
      transitionDuration: {
        fw: 'var(--foxwarm-transition-ms)',
      },
      // Typography marks inline code with literal backticks by default. Markdown surfaces style
      // inline code themselves (index.css), so the generated quote characters are dropped everywhere.
      typography: {
        DEFAULT: {
          css: {
            'code::before': { content: 'none' },
            'code::after': { content: 'none' },
          },
        },
      },
    },
  },
  plugins: [
    require('@tailwindcss/typography'),
  ],
}
