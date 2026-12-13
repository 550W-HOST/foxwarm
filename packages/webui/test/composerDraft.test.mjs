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
