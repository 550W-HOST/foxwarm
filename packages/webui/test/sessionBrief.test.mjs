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
const { nextSeen, briefReferences, renderAssistantMarkdownSegmentsWithSanitizer } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)
const render = (text, decorate = briefReferences) => renderAssistantMarkdownSegmentsWithSanitizer(text, value => value, undefined, false,
  href => href.includes('.ts:') ? { href: 'https://example.test/code', attributes: { 'data-code-label': href } } : undefined, decorate).map(s => s.html).join('')

test('brief links use the copied and natural message forms, Task IDs and file lines', () => {
  const html = render('- task_123456abcdef, sessionId=alpha/dev msg#1-4\n- alpha/test msg#42, msg#11 and `msg#6`, src/app.ts:28')
  assert.deepEqual([...html.matchAll(/data-brief-ref="([^"]+)"/g)].map(m => m[1]),
    ['task_123456abcdef', 'sessionId=alpha/dev msg#1-4', 'alpha/test msg#42', 'msg#11', 'msg#6'])
  assert.match(html, /data-code-label="src\/app.ts:28"/)
})

test('IDs inside links and fenced code, hashes, invalid ranges and ordinary text stay literal', () => {
  const raw = '[msg#8](https://example.test) [task_123456abcdef](https://example.test) q-c7cd4be3cd 0987abc 123456789 deadline msg#9-4 msg#0 task_123456abcdef0\n\n```\nmsg#5\n```'
  assert.doesNotMatch(render(raw), /data-brief-ref/)
  assert.doesNotMatch(render('msg#8 task_123456abcdef', null), /data-brief-ref/)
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
