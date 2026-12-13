import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-webui-markdown-test-'))
const bundledRendererPath = path.join(tempDir, 'markdownRenderer.mjs')

await esbuild.build({
  entryPoints: [path.join(webuiRoot, 'src/components/markdownRenderer.ts')],
  outfile: bundledRendererPath,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'silent',
})

const {
  renderAssistantMarkdownSegmentsWithSanitizer,
  renderMarkdownWithSanitizer,
} = await import(pathToFileURL(bundledRendererPath).href)
const identitySanitizer = (html) => html

test('standalone display math keeps Markdown block interrupters opaque', () => {
  const cases = [
    ['minus', '\\[\na\n-\nb\n\\]'],
    ['blank line', '\\[\na\n\nb\n\\]'],
    ['heading marker', '\\[\na\n# b\n\\]'],
    ['list marker', '\\[\na\n- b\n\\]'],
    ['blockquote marker', '\\[\na\n> b\n\\]'],
    ['fence marker', '\\[\na\n```\nb\n```\n\\]'],
  ]

  for (const [label, source] of cases) {
    const html = renderMarkdownWithSanitizer(source, identitySanitizer)
    assert.match(html, /class="(?:katex-display|katex-error)"/, `${label} should stay math-owned`)
    assert.doesNotMatch(html, /<(?:h[1-6]|ul|ol|blockquote|pre)>/, `${label} should not become a Markdown block`)
  }
})

test('math delimiters inside code span and fenced code block are not rendered', () => {
  const inlineHtml = renderMarkdownWithSanitizer('`\\(x\\)`', identitySanitizer)
  const displayInlineHtml = renderMarkdownWithSanitizer('`code\n\\[\nx+y\n\\]\n`', identitySanitizer)
  const blockHtml = renderMarkdownWithSanitizer('```\n\\(x\\)\n```', identitySanitizer)
  const displayBlockHtml = renderMarkdownWithSanitizer('```\n\\[\nx\n=\ny\n\\]\n```', identitySanitizer)

  assert.doesNotMatch(inlineHtml, /class="katex"/)
  assert.match(inlineHtml, /<code>\\\(x\\\)<\/code>/)
  assert.doesNotMatch(displayInlineHtml, /class="katex"/)
  assert.match(displayInlineHtml, /<code>code \\\[ x\+y \\\] <\/code>/)
  assert.doesNotMatch(blockHtml, /class="katex"/)
  assert.match(blockHtml, /<pre><code>\\\(x\\\)\n<\/code><\/pre>/)
  assert.doesNotMatch(displayBlockHtml, /class="katex"/)
  assert.match(displayBlockHtml, /<pre><code>\\\[\nx\n=\ny\n\\\]\n<\/code><\/pre>/)
})

test('math HTML crosses the sanitizer boundary only through placeholders', () => {
  let sanitizerInput = ''
  const html = renderMarkdownWithSanitizer('\\[\na=b\n\\]', (value) => {
    sanitizerInput = value
    return value
  })

  assert.match(sanitizerInput, /FOXWARM_MATH/)
  assert.doesNotMatch(sanitizerInput, /class="katex/)
  assert.match(html, /class="katex-display"/)
  assert.doesNotMatch(html, /FOXWARM_MATH/)
})

test('special-block extraction stays behind the ordinary Markdown sanitizer', () => {
  const sanitizerInputs = []
  const source = '<script>alert(1)</script>\n\n```mermaid\ngraph TD\nA-->B\n```\n\n[bad](javascript:alert(2))'
  const segments = renderAssistantMarkdownSegmentsWithSanitizer(source, (html) => {
    sanitizerInputs.push(html)
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/href="javascript:[^"]*"/gi, '')
  })

  assert.equal(sanitizerInputs.length, 3)
  assert.doesNotMatch(sanitizerInputs.join(''), /<pre><code class="language-mermaid"/)
  assert.deepEqual(segments.map(segment => segment.kind), ['html', 'mermaid', 'html'])
  const ordinaryHtml = segments.filter(segment => segment.kind === 'html').map(segment => segment.html).join('')
  assert.doesNotMatch(ordinaryHtml, /<script|javascript:/i)
  assert.equal(segments[1].source, 'graph TD\nA-->B')
})
