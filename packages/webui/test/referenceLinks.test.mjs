import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents: `export { decorateReferences } from './components/referenceLinks'; export * from './components/markdownRenderer'`,
    resolveDir: path.resolve(import.meta.dirname, '../src'), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'node', write: false,
})
globalThis.window ??= { location: { pathname: '/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {} }
const { decorateReferences, renderAssistantMarkdownSegmentsWithSanitizer } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const render = (text, accepts = () => true) => renderAssistantMarkdownSegmentsWithSanitizer(text, html => html, undefined, {}, undefined,
  (renderer, inLink) => decorateReferences(renderer, inLink, accepts, false)).map(segment => segment.html).join('')
const links = (text, accepts) => [...render(text, accepts).matchAll(/data-reference="([^"]+)"/g)].map(match => match[1])

test('references stand next to Chinese and English punctuation and characters', () => {
  assert.deepEqual(links('见 msg#100513，然后 msg#90597和见msg#3。（msg#4-9）、B#12的摘要，任务task_123456abcdef完成；(msg#5), msg#6.'),
    ['msg#100513', 'msg#90597', 'msg#3', 'msg#4-9', 'B#12', 'task_123456abcdef', 'msg#5', 'msg#6'])
})

test('a reference keeps its Session, whole inline code included', () => {
  assert.deepEqual(links('见 sessionId=alpha/dev msg#100656，和 alpha/dev B#3。`sessionId=main msg#7` `B#8` **msg#9**\n\n| 来源 |\n|---|\n| msg#10 |'),
    ['sessionId=alpha/dev msg#100656', 'alpha/dev B#3', 'sessionId=main msg#7', 'B#8', 'msg#9', 'msg#10'])
})

test('links, code and math stay as written', () => {
  const text = '[msg#1](https://example.test) <a href="https://example.test">msg#2</a> `see msg#3` `#4` #5 AB#6 C/msg#7\n\n```\nmsg#8\n```\n\n\\(msg#9\\) 和 $B\\#1$\n\n\\[\nmsg#10\n\\]'
  assert.deepEqual(links(text), [])
})

test('a file line and a reference share a line', () => {
  assert.deepEqual(links('改了 src/app.ts:18，见 msg#5；`src/app.ts:28` 和 msg#6'), ['msg#5', 'msg#6'])
})

test('only the references the surface can open are linked, with their text kept', () => {
  const html = render('msg#1 alpha/other msg#2 task_123456abcdef', ref => ref.kind === 'message' && ref.sessionId === null)
  assert.deepEqual([...html.matchAll(/data-reference="([^"]+)" class="foxwarm-ref">([^<]+)<\/a>/g)].map(match => match.slice(1)), [['msg#1', 'msg#1']])
  assert.equal(html.replace(/<[^>]+>/g, '').trim(), 'msg#1 alpha/other msg#2 task_123456abcdef')
})
