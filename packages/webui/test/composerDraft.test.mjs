import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

async function loadTypeScriptModule(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const {
  canConvertPasteToBlock,
  clearComposerDraft,
  getPlainComposerDraftText,
  loadComposerDraft,
  makeComposerDraft,
  persistComposerDraft,
  removeSubmittedDraft,
  serializeComposerDraft,
} = await loadTypeScriptModule('../src/composerDraft.ts')

function storageFixture(initial = {}) {
  const values = new Map(Object.entries(initial))
  return {
    values,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  }
}

test('plain-text paste rejects closing delimiter collisions above either threshold', () => {
  assert.equal(canConvertPasteToBlock(`${'x'.repeat(1000)}</pasted-text>`), false)
  assert.equal(canConvertPasteToBlock(`${'\n'.repeat(9)}</pasted-text>`), false)
})

test('structured storage reads old plain strings and writes only the versioned segment shape', () => {
  const previousStorage = globalThis.localStorage
  const storage = storageFixture({ 'draft_agent/main': 'old literal <pasted-text>x</pasted-text>' })
  globalThis.localStorage = storage
  try {
    const legacy = loadComposerDraft('agent/main')
    assert.equal(getPlainComposerDraftText(legacy), 'old literal <pasted-text>x</pasted-text>')
    persistComposerDraft('agent/main', makeComposerDraft([
      { type: 'text', text: 'before' },
      { type: 'pasted-text', id: 'p1', text: 'block' },
      { type: 'attachment', ref: 'attachment1', name: 'report.txt', mimeType: 'text/plain', size: 8 },
    ]))
    assert.equal(storage.values.has('draft_agent/main'), false)
    assert.deepEqual(JSON.parse(storage.values.get('composer_draft_v1_agent/main')), {
      version: 1,
      segments: [
        { type: 'text', text: 'before' },
        { type: 'pasted-text', id: 'p1', text: 'block' },
        { type: 'attachment', ref: 'attachment1', name: 'report.txt', mimeType: 'text/plain', size: 8 },
      ],
    })
    clearComposerDraft('agent/main')
    assert.equal(storage.values.size, 0)
  } finally {
    globalThis.localStorage = previousStorage
  }
})

test('an accepted send leaves only what was typed or attached while it was in flight', () => {
  const attachment = ref => ({ type: 'attachment', ref, name: ref + '.png', mimeType: 'image/png', size: 1 })
  const sent = makeComposerDraft([{ type: 'text', text: 'first message' }, attachment('attachment1')])
  const rest = current => serializeComposerDraft(removeSubmittedDraft(makeComposerDraft(current), sent) ?? { segments: [] }) || null
  // Unchanged: the box empties.
  assert.equal(rest(sent.segments), null)
  // Typed and attached afterwards: kept, without the separating whitespace.
  assert.equal(rest([...sent.segments, { type: 'text', text: '\n second draft' }, attachment('attachment2')]), 'second draft<attachment-ref ref="attachment2" />')
  // Text after the last sent text segment joins it in one segment.
  const plain = makeComposerDraft([{ type: 'text', text: 'hello' }])
  assert.equal(serializeComposerDraft(removeSubmittedDraft(makeComposerDraft([{ type: 'text', text: 'hello world' }]), plain)), 'world')
  assert.equal(serializeComposerDraft(removeSubmittedDraft(makeComposerDraft([{ type: 'text', text: 'hello  ' }]), plain)), '')
  // Edited inside the sent part, or the attachment removed: nothing is guessed.
  assert.equal(removeSubmittedDraft(makeComposerDraft([{ type: 'text', text: 'first massage' }, attachment('attachment1')]), sent), null)
  assert.equal(removeSubmittedDraft(makeComposerDraft([{ type: 'text', text: 'first message' }]), sent), null)
  assert.equal(removeSubmittedDraft(makeComposerDraft([{ type: 'text', text: 'first message' }, attachment('attachment3')]), sent), null)
  // A pasted block has to be the same block.
  const block = { type: 'pasted-text', id: 'p1', text: 'long' }
  const withBlock = makeComposerDraft([{ type: 'text', text: 'see ' }, block])
  assert.equal(serializeComposerDraft(removeSubmittedDraft(makeComposerDraft([{ type: 'text', text: 'see ' }, block, { type: 'text', text: ' and more' }]), withBlock)), 'and more')
  assert.equal(removeSubmittedDraft(makeComposerDraft([{ type: 'text', text: 'see ' }, { ...block, text: 'longer' }]), withBlock), null)
})
