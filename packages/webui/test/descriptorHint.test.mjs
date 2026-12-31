import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
// The timeline module reads these while it loads.
const storage = { getItem: () => null, setItem() {}, removeItem() {} }
globalThis.window ??= { location: { pathname: '/', search: '', origin: 'http://localhost', hostname: 'localhost' }, localStorage: storage, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} }
globalThis.localStorage ??= storage

const dir = await mkdtemp(join(root, 'node_modules/.descriptor-hint-'))
let timeline
try {
  const file = join(dir, 'timeline.cjs')
  const bundle = await build({
    stdin: { resolveDir: join(root, 'src'), loader: 'ts', contents: `
      export { withoutDescriptorHints } from './attachmentRefs'
      export { getTurnPreview } from './conversationTurns'
      export { findAttachmentCorrelations, getConversationUserPartText, getPartDisplayText, stripGeneratedDescriptorLines } from './components/ChatTimeline'
      export { projectSessionSearchFields } from './components/chatSessionSearch'` },
    bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'error', jsx: 'automatic', external: ['react', 'react-dom', 'vega', 'vega-*'],
    // Editor workers and charts load on demand in a browser.
    plugins: [{ name: 'no-workers', setup(plugin) {
      plugin.onResolve({ filter: /\?worker/ }, ({ path }) => ({ path, namespace: 'no-worker' }))
      plugin.onLoad({ filter: /.*/, namespace: 'no-worker' }, () => ({ contents: 'export default class {}' }))
    } }],
    loader: { '.css': 'empty', '.svg': 'dataurl', '.woff2': 'dataurl' }, define: { 'import.meta.env': '{}', 'import.meta.url': '"http://localhost/"' },
  })
  await writeFile(file, bundle.outputFiles[0].text)
  timeline = createRequire(import.meta.url)(file)
} finally { await rm(dir, { recursive: true, force: true }) }

// The sentence that the server writes.
const source = await readFile(join(root, '../../dotnet/Foxwarm/Channels/ChannelFileNames.cs'), 'utf8')
const hint = JSON.parse(source.match(/FolderHint =\s*("(?:\\.|[^"\\])*");/)[1])
const image = (name, own = hint) => `<foxwarm-image name="${name}" node="@agent" path="$fw_agentdir/.temp/channel-files/a.png"${own} />`
const file = (name, own = hint) => `<foxwarm-file name="${name}" node="@agent" path="$fw_agentdir/.temp/channel-files/a.txt" mime="text/plain"${own} />`
const picture = { inlineDataRef: { mimeType: 'image/png', blobId: 'b' } }

test('the hint of a file in the Agent folder is removed, and nothing else', () => {
  assert.equal(timeline.withoutDescriptorHints(`caption\n\n${image('a.png')}\n${file('b.txt')}`), `caption\n\n${image('a.png', '')}\n${file('b.txt', '')}`)
  assert.equal(timeline.withoutDescriptorHints(image('a.png', '')), image('a.png', ''))
})

test('a tag that a person wrote keeps its own hint', () => {
  const own = `Explain hint: ${file('a.txt', ' hint="example"')}`
  for (const text of [own, `<pasted-text>\n${own}\n</pasted-text>`]) assert.equal(timeline.withoutDescriptorHints(text), text)
  assert.match(timeline.getTurnPreview({ role: 'user', parts: [{ text: own }] }), /hint="example"/)
})

test('a user message shows, pairs and previews its files as it does without the hint', () => {
  const channel = own => ({ role: 'user', parts: [
    { system: '<foxwarm-message type="channel" channelType="telegram" conversationId="1">' },
    { text: `caption\n\n${image('a.png', own)}` }, picture, { text: file('b.txt', own) },
    { system: '</foxwarm-message>' },
  ] })
  const wrapped = own => ({ role: 'user', parts: [{ system: `<foxwarm-message type="channel" channelType="telegram">\ncaption\n\n${image('a.png', own)}\n</foxwarm-message>` }, picture] })
  const composer = own => ({ role: 'user', parts: [
    { system: '<foxwarm-message type="channel" channelType="webui">' },
    { text: 'see <attachment-ref ref="attachment1" />' }, { text: image('attachment1_a.png', own) }, picture, { text: image('loose.png', own) },
    { system: '</foxwarm-message>' },
  ] })
  for (const message of [channel, wrapped, composer]) {
    const show = ({ parts }) => {
      const correlations = timeline.findAttachmentCorrelations(parts)
      return { correlations: [...correlations], shown: parts.map(part => [
        timeline.stripGeneratedDescriptorLines(timeline.getPartDisplayText(part), correlations),
        ...[true, false].map(literal => timeline.stripGeneratedDescriptorLines(timeline.getConversationUserPartText(part, literal).text, correlations)),
      ]) }
    }
    const shown = show(message(hint))
    assert.deepEqual(shown, show(message('')))
    assert.ok(shown.correlations.length > 0)
    assert.equal(JSON.stringify(shown).includes('run_script'), false)
    assert.equal(timeline.getTurnPreview(message(hint)), timeline.getTurnPreview(message('')))
    for (const view of ['conversation', 'detailed']) {
      const fields = own => timeline.projectSessionSearchFields([{ ...message(own), __meta: { seq: 1, timestamp: 1 } }], view).map(field => field.text)
      assert.deepEqual(fields(hint), fields(''))
      assert.ok(fields(hint).length > 0)
    }
  }
})
