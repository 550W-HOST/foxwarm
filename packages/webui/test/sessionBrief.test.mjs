import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const bundle = await build({
  stdin: {
    contents: `export * from './components/briefMarkdown'; export * from './components/markdownRenderer'; export * from './sessionBrief'`,
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
  },
  bundle: true, platform: 'node', format: 'esm', write: false,
})
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }
const { nextSeen, renderBrief, renderAssistantMarkdownSegmentsWithSanitizer } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
const fileLink = href => href.includes('.ts:') ? { href: 'https://example.test/code', attributes: { 'data-code-label': href } } : undefined
const render = (text, work = true) => renderBrief(text, undefined, work, fileLink, html => html).parts.flatMap(part => part.rendered.map(segment => segment.html)).join('')

test('brief links use the copied and natural message forms, Task IDs and file lines', () => {
  const html = render('- task_123456abcdef, sessionId=alpha/dev msg#1-4\n- alpha/test msg#42, msg#11 and `msg#6`, src/app.ts:28')
  assert.deepEqual([...html.matchAll(/data-reference="([^"]+)"/g)].map(m => m[1]),
    ['task_123456abcdef', 'sessionId=alpha/dev msg#1-4', 'alpha/test msg#42', 'msg#11', 'msg#6'])
  assert.match(html, /data-code-label="src\/app.ts:28"/)
  assert.match(render('参考：sessionId=alpha/发布 msg#42'), /data-reference="sessionId=alpha\/发布 msg#42"/)
  assert.doesNotMatch(render('See <a href="https://example.test">msg#1</a>.'), /data-reference/)
})

test('prose before a bare message reference stays outside the link', () => {
  const html = render('见 msg#12。用户的决定见 msg#95629。decided in msg#95629. Answer: q-1 msg#3.\n参考：sessionId=main msg#7-9 和 alpha/简报 msg#18。')
  assert.deepEqual([...html.matchAll(/data-reference="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(([, target, label]) => [target, label]),
    ['msg#12', 'msg#95629', 'msg#95629', 'msg#3', 'sessionId=main msg#7-9', 'alpha/简报 msg#18'].map(value => [value, value]))
})

test('IDs inside links and fenced code, hashes, invalid ranges and ordinary text stay literal', () => {
  const raw = '[msg#8](https://example.test) [task_123456abcdef](https://example.test) q-c7cd4be3cd 0987abc 123456789 deadline msg#9-4 msg#0 task_123456abcdef0\n\n```\nmsg#5\n```'
  assert.doesNotMatch(render(raw), /data-reference/)
  const chat = renderAssistantMarkdownSegmentsWithSanitizer('msg#8 task_123456abcdef', html => html)
  assert.doesNotMatch(chat[0].html, /data-reference/)
})

test('block changes ignore moves, compare child bullets and table rows independently and count deletions', () => {
  const old = '## Plan\n\n- Release\n  - Friday\n- Review\n\n| Stage | Version |\n| --- | --- |\n| Test | 3 |\n| Live | 2 |'
  const next = old.replace('Friday', 'Monday').replace('Test | 3', 'Test | 4').replace('- Review\n', '').replace('- Release', '- Review\n- Release')
  const diff = (after, before) => renderBrief(after, before, true, undefined, html => html)
  const result = diff(next, old)
  assert.equal(result.changes, 2)
  const html = result.parts.flatMap(part => part.rendered.map(segment => segment.html)).join('')
  assert.equal((html.match(/data-brief-changed/g) ?? []).length, 2)
  assert.match(html, /<li data-brief-changed=""[^>]*>Monday/)
  assert.match(html, /<tr[^>]* data-brief-changed=""/)
  assert.equal(diff('One', 'One\n\nTwo').changes, 1)
  assert.equal(diff('One\n\nOne', 'One').changes, 1)
  assert.equal(diff(next, undefined).changes, 0)
})

test('a changed parent highlights only its own text above an unchanged nested list', () => {
  for (const bullet of ['-', '1.']) {
    const before = `- **Parent**\n  ${bullet} First\n  ${bullet} Second`
    const result = renderBrief(before.replace('Parent', 'Revised'), before, true, undefined, html => html)
    assert.equal(result.changes, 1)
    const html = result.parts[0].rendered[0].html
    assert.match(html, /<li[^>]*><div data-brief-changed=""><strong>Revised<\/strong><\/div><[uo]l>/)
    assert.equal((html.match(/data-brief-changed/g) ?? []).length, 1)
  }
})

test('blocks name their lines in the brief, across commit markers', () => {
  const marker = '<foxwarm-commit node="box" path="/work" id="1234567" />'
  const { parts } = renderBrief(`# Plan\n${marker}\n\n${marker}\n\n- One\n- Two\n<foxwarm-commit />\nEnd`, undefined, true, undefined, html => html)
  const html = parts.flatMap(part => part.rendered ?? []).map(segment => segment.html).join('')
  assert.deepEqual([...html.matchAll(/<(\w+) data-source-lines="([^"]+)"/g)].map(match => match.slice(1).join(' ')), ['h1 1', 'li 6', 'li 7', 'pre 7-9', 'p 9'])
})

test('only standalone commit markers outside code are projected; simple readers omit work links', () => {
  const marker = '<foxwarm-commit node="master" path="/project" id="123456abcdef" />'
  const text = `msg#1 task_123456abcdef\n\n${marker}\n\n\`\`\`\n${marker}\n\`\`\``
  const { parts } = renderBrief(text, undefined, false, undefined, html => html)
  assert.deepEqual(parts.map(part => part.kind), ['markdown', 'commit', 'markdown'])
  assert.equal(parts[1].target.path, '/project')
  assert.doesNotMatch(parts[0].rendered[0].html, /data-reference/)
  const simple = render('`msg#8` task_123456abcdef src/app.ts:28', false)
  assert.doesNotMatch(simple, /data-reference/)
  assert.match(simple, /data-code-label="src\/app.ts:28"/)
})

test('seen records keep the fifty most recent Sessions and omit text over 64 KiB', () => {
  let records = {}
  for (let i = 0; i < 50; i++) records = nextSeen(records, `s/${i}`, '1', 'old')
  records = nextSeen(records, 's/0', '2', 'x'.repeat(65536))
  records = nextSeen(records, 's/new', '3', '汉'.repeat(22000))
  assert.equal(Object.keys(records).length, 50)
  assert.equal(records['s/1'], undefined)
  assert.equal(records['s/0'].text.length, 65536)
  assert.deepEqual(records['s/new'], { generation: '3' })
})
