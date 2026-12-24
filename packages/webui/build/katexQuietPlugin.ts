import type { Plugin } from 'vite'

/**
 * KaTeX prints what a formula says (\\message, \\errmessage, \\show and some warnings), and formulas
 * come from messages, while the browser log keeps console output. Its modules get a console that
 * does nothing, which also covers the copy Mermaid brings for diagram labels.
 */
export function katexQuietPlugin(): Plugin {
  return {
    name: 'foxwarm-katex-quiet',
    transform(code, id) {
      if (!/[\\/]node_modules[\\/]katex[\\/]dist[\\/]katex\.mjs(?:\?|$)/.test(id)) return
      return { code: `const console = { log() {}, warn() {}, error() {} };\n${code}`, map: null }
    },
  }
}
