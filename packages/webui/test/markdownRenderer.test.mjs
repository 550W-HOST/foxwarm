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
  configureMarkdownImages,
  markdownBlobImageSource,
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

test('task list items render a box instead of a form control', () => {
  const html = renderMarkdownWithSanitizer('- [ ] Draft\n- [x] Review\n- Plain', identitySanitizer)
  assert.doesNotMatch(html, /<input/)
  assert.match(html, /<li class="foxwarm-task-item"><span class="foxwarm-task-checkbox" role="img" aria-label="Not done"><\/span> Draft<\/li>/)
  assert.match(html, /<li class="foxwarm-task-item"><span class="foxwarm-task-checkbox foxwarm-task-checkbox-checked" role="img" aria-label="Done"><\/span> Review<\/li>/)
  assert.match(html, /<li>Plain<\/li>/)
})

test('only this server\'s image blobs render as images; other images become links', () => {
  configureMarkdownImages({ origin: 'http://app.test', blobBase: 'http://app.test/team/api/blobs/' })
  try {
    assert.equal(markdownBlobImageSource('/api/blobs/abc.png'), 'http://app.test/team/api/blobs/abc.png')
    assert.equal(markdownBlobImageSource('http://app.test/team/api/blobs/abc.png'), 'http://app.test/team/api/blobs/abc.png')
    assert.equal(markdownBlobImageSource('https://elsewhere.test/api/blobs/abc.png'), null)
    assert.equal(markdownBlobImageSource('/api/blobs/abc.png/../../secret'), null)
    const html = renderMarkdownWithSanitizer('![Chart](/api/blobs/abc.png "Weekly") and ![Logo](https://elsewhere.test/logo.png)', identitySanitizer)
    assert.match(html, /<img src="http:\/\/app\.test\/team\/api\/blobs\/abc\.png" alt="Chart" title="Weekly" class="foxwarm-markdown-image" loading="lazy">/)
    assert.match(html, /<a target="_blank" rel="noopener noreferrer" href="https:\/\/elsewhere\.test\/logo\.png" class="foxwarm-markdown-image-link">Image: Logo<\/a>/)
    assert.doesNotMatch(html, /src="https:\/\/elsewhere/)
  } finally {
    configureMarkdownImages(null)
  }
})

test('bare autolinks stop at full-width punctuation', () => {
  const html = renderMarkdownWithSanitizer('http://example.test/（中文括号…）', identitySanitizer)
  assert.match(html, /<a target="_blank" rel="noopener noreferrer" href="http:\/\/example\.test\/">http:\/\/example\.test\/<\/a>（中文括号…）<\/p>/)
  assert.doesNotMatch(html, /href="[^"]*%EF%BC%88/)

  const segments = renderAssistantMarkdownSegmentsWithSanitizer('http://example.test/（中文括号…）', identitySanitizer)
  assert.equal(segments.length, 1)
  assert.match(segments[0].html, /href="http:\/\/example\.test\/">http:\/\/example\.test\/<\/a>（中文括号…）<\/p>/)

  const punctuation = ['（', '）', '「', '」', '『', '』', '《', '》', '【', '】', '，', '。', '；', '：', '！', '？', '、', '…', '—', '～', '·']
  for (const mark of punctuation) {
    const result = renderMarkdownWithSanitizer(`http://example.test/a${mark}tail`, identitySanitizer)
    assert.ok(
      result.includes(`href="http://example.test/a">http://example.test/a</a>${mark}tail</p>`),
      `${mark} should end the autolink`,
    )
  }
})

test('autolinks keep path text and existing ASCII URL behavior', () => {
  const chinesePath = renderMarkdownWithSanitizer('http://example.test/wiki/中文。下一句', identitySanitizer)
  assert.match(chinesePath, /href="http:\/\/example\.test\/wiki\/%E4%B8%AD%E6%96%87">http:\/\/example\.test\/wiki\/中文<\/a>。下一句<\/p>/)

  const www = renderMarkdownWithSanitizer('www.example.test/a，b', identitySanitizer)
  assert.match(www, /href="http:\/\/www\.example\.test\/a">www\.example\.test\/a<\/a>，b<\/p>/)

  const pair = renderMarkdownWithSanitizer('https://example.test/a, and http://example.test/b。', identitySanitizer)
  assert.match(pair, /href="https:\/\/example\.test\/a">https:\/\/example\.test\/a<\/a>, and <a target="_blank" rel="noopener noreferrer" href="http:\/\/example\.test\/b">/)

  const balanced = renderMarkdownWithSanitizer('http://example.test/path(ok)_test。', identitySanitizer)
  assert.match(balanced, /href="http:\/\/example\.test\/path\(ok\)_test">http:\/\/example\.test\/path\(ok\)_test<\/a>。<\/p>/)
})

test('Markdown after an autolink still parses', () => {
  const html = renderMarkdownWithSanitizer('http://example.test/a。**粗体**', identitySanitizer)
  assert.match(html, /href="http:\/\/example\.test\/a">http:\/\/example\.test\/a<\/a>。<strong>粗体<\/strong><\/p>/)
})

test('explicit links and code keep full-width punctuation inside their boundaries', () => {
  const explicit = renderMarkdownWithSanitizer('[显式](http://example.test/（中文括号）)', identitySanitizer)
  assert.match(explicit, /href="http:\/\/example\.test\/%EF%BC%88%E4%B8%AD%E6%96%87%E6%8B%AC%E5%8F%B7%EF%BC%89">显式<\/a>/)

  const angled = renderMarkdownWithSanitizer('<http://example.test/a（x）>', identitySanitizer)
  assert.match(angled, /href="http:\/\/example\.test\/a%EF%BC%88x%EF%BC%89">http:\/\/example\.test\/a（x）<\/a>/)

  const inlineCode = renderMarkdownWithSanitizer('`http://example.test/（中文括号）`', identitySanitizer)
  assert.equal(inlineCode.trim(), '<p><code>http://example.test/（中文括号）</code></p>')

  const fenced = renderMarkdownWithSanitizer('```\nhttp://example.test/（中文括号）\n```', identitySanitizer)
  assert.equal(fenced.trim(), '<pre><code>http://example.test/（中文括号）\n</code></pre>')
})
