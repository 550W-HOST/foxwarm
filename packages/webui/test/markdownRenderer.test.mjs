import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'
import { Marked } from 'marked'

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

test('emphasis next to CJK text may start or end with punctuation', () => {
  const html = source => renderMarkdownWithSanitizer(source, identitySanitizer).trim()
  for (const [source, expected] of [
    ['**这台电脑（master）**上', '<strong>这台电脑（master）</strong>上'],
    ['**9 点（UTC+8）**检查', '<strong>9 点（UTC+8）</strong>检查'],
    ['请打开**「设置」**页', '请打开<strong>「设置」</strong>页'],
    ['请看*「设置」*页', '请看<em>「设置」</em>页'],
    ['***（重要）***内容', '<em><strong>（重要）</strong></em>内容'],
    ['**「甲」**和**「乙」**', '<strong>「甲」</strong>和<strong>「乙」</strong>'],
    ['打开**`a.md`（可选）**后', '打开<strong><code>a.md</code>（可选）</strong>后'],
    // These already rendered.
    ['**中文**English', '<strong>中文</strong>English'],
    ['中文 **「甲」** 中文', '中文 <strong>「甲」</strong> 中文'],
  ]) assert.equal(html(source), `<p>${expected}</p>`, source)
})

test('CJK emphasis leaves code, links, plain English and unfinished text as they were', () => {
  const html = source => renderMarkdownWithSanitizer(source, identitySanitizer).trim()
  assert.equal(html('`**「甲」**乙`'), '<p><code>**「甲」**乙</code></p>')
  assert.equal(html('```\n**「甲」**乙\n```'), '<pre><code>**「甲」**乙\n</code></pre>')
  assert.match(html('[文档](http://example.test/**（甲）**乙)'), /href="http:\/\/example\.test\/\*\*%EF%BC%88%E7%94%B2%EF%BC%89\*\*%E4%B9%99">文档<\/a>/)
  assert.equal(html('**"a"**b, 2 * 3 * 4, snake_case_name and **bold (x)**y'), '<p>**&quot;a&quot;**b, 2 * 3 * 4, snake_case_name and **bold (x)**y</p>')

  // While a reply streams, no prefix shows more asterisks than plain Marked does.
  const plain = new Marked({ breaks: true, gfm: true })
  const stars = value => value.replace(/<[^>]*>/g, '').split('*').length - 1
  const reply = '**这台电脑（master）**上，*「设置」*页里 **a** 和**「乙」**：\n\n- ***（重要）***内容\n- 5 * 3，`**「丙」**丁`'
  for (let end = 1; end <= reply.length; end++) {
    const prefix = reply.slice(0, end)
    assert.ok(stars(html(prefix)) <= stars(plain.parse(prefix)), prefix)
  }
})

test('CJK emphasis pairs around formulas and bare URLs, streamed or final', () => {
  const html = (source, streaming) => renderAssistantMarkdownSegmentsWithSanitizer(source, identitySanitizer, { streaming })
    .map(segment => segment.html ?? '').join('').trim().replaceAll(' target="_blank" rel="noopener noreferrer"', '')
  const formulas = value => [...value.matchAll(/<annotation encoding="application\/x-tex">([^<]*)</g)].map(match => match[1])
  const links = value => [...value.matchAll(/href="([^"]*)"/g)].map(match => match[1])
  for (const streaming of [true, false]) {
    for (const [source, tag, formula] of [
      ['取**\\(x^* = 1\\)**为最优解。', 'strong', 'x^* = 1'],
      ['取*\\(x^*\\)*为最优解。', 'em', 'x^*'],
      ['取**\\[x^* = 1\\]**为最优解。', 'strong', 'x^* = 1'],
      ['取**「\\(a^* b\\)」**为最优解。', 'strong', 'a^* b'],
      ['取~~\\(a ~~ b\\)~~为最优解。', 'del', 'a ~~ b'],
    ]) {
      const result = html(source, streaming)
      assert.deepEqual(formulas(result), [formula], source)
      assert.match(result, new RegExp(`^<p>取<${tag}>.*</${tag}>为最优解。</p>$`, 's'), source)
      // A formula still being written shows as it did, without emphasis inside it.
      for (let end = 1; end < source.indexOf('\\', 5); end++) assert.doesNotMatch(html(source.slice(0, end), streaming), /<(em|strong|del)>/, source.slice(0, end))
    }
    assert.equal(html('读取*（https://example.test/a*b）*后', streaming), '<p>读取<em>（<a href="https://example.test/a*b">https://example.test/a*b</a>）</em>后</p>')
    assert.deepEqual(links(html('读取**「https://example.test/**/x?q=*&n=1」**后', streaming)), ['https://example.test/**/x?q=*&n=1'])
    // Emphasis that ends at a URL still ends there, and code keeps what looks like a formula.
    assert.equal(html('**https://example.test/a**后面和**「乙」**丙', streaming), '<p><strong><a href="https://example.test/a">https://example.test/a</a></strong>后面和<strong>「乙」</strong>丙</p>')
    assert.equal(html('写 `\\(` 和**「乙」**丙，再写 `\\)`', streaming), '<p>写 <code>\\(</code> 和<strong>「乙」</strong>丙，再写 <code>\\)</code></p>')
    assert.equal(html('**用 \\( 开头**，正文', streaming), '<p><strong>用 ( 开头</strong>，正文</p>')
    assert.equal(html('**用 \\( 开头**，用 \\) 结尾', streaming), '<p><strong>用 ( 开头</strong>，用 ) 结尾</p>')
    // A lone asterisk doesn't pair into a formula.
    assert.deepEqual(formulas(html('*（\\(x^* = 1\\)）为注', streaming)), ['x^* = 1'])
  }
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
