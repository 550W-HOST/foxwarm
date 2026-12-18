import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

// One bundle, so the store, the draft storage and the attachment owners are the same modules.
const result = await build({
  stdin: { contents: "export * from './composerSubmissions.ts'; export * from './composerDraft.ts'; export * from './messageAttachmentDrafts.ts'", resolveDir: new URL('../src/', import.meta.url).pathname, loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
})
const {
  beginSubmission, finishSubmission, noteDraftChange, confirmDelivered, registerLiveComposer, getSessionSendState,
  makeComposerDraft, makePlainComposerDraft, loadComposerDraft, persistComposerDraft, serializeComposerDraft,
  createMessageAttachmentDrafts, getMessageAttachmentFile, removeMessageAttachmentDraft,
} = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const values = new Map()
globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) }
const text = value => makePlainComposerDraft(value)
const saved = session => serializeComposerDraft(loadComposerDraft(session))
const network = id => ({ accepted: false, failure: { kind: 'network', clientMessageId: id } })

test('one send per Session at a time, also for a composer mounted again meanwhile', () => {
  const first = beginSubmission('s-busy', text('hello'))
  assert.ok(first)
  assert.equal(getSessionSendState('s-busy').sending, true)
  assert.equal(beginSubmission('s-busy', text('hello')), null)
  finishSubmission('s-busy', first, { accepted: true })
  assert.equal(getSessionSendState('s-busy').sending, false)
})

test('an answer after unmount edits the saved draft, and a mounted composer gets it instead', () => {
  persistComposerDraft('s-saved', text('prefix tail more'))
  const unmounted = beginSubmission('s-saved', text('prefix'))
  finishSubmission('s-saved', unmounted, { accepted: true })
  assert.equal(saved('s-saved'), 'tail more')

  const released = []
  const unregister = registerLiveComposer('s-saved', submitted => released.push(serializeComposerDraft(submitted)))
  const mounted = beginSubmission('s-saved', text('tail'))
  finishSubmission('s-saved', mounted, { accepted: true })
  unregister()
  assert.deepEqual(released, ['tail'])
  assert.equal(saved('s-saved'), 'tail more', 'the live composer owns the draft')
})

test('a draft emptied during the send keeps what was typed afterwards', () => {
  const submission = beginSubmission('s-empty', text('yes'))
  noteDraftChange('s-empty', text(''))
  persistComposerDraft('s-empty', text('yesterday'))
  finishSubmission('s-empty', submission, { accepted: true })
  assert.equal(saved('s-empty'), 'yesterday')
})

test('every send without a response can still be confirmed; the notice follows the latest', () => {
  persistComposerDraft('s-two', text('letterA letterB'))
  const first = beginSubmission('s-two', text('letterA'))
  finishSubmission('s-two', first, network('id-a'))
  const second = beginSubmission('s-two', text('letterA letterB'))
  finishSubmission('s-two', second, network('id-b'))
  assert.deepEqual(getSessionSendState('s-two').unconfirmedIds, ['id-a', 'id-b'])
  assert.equal(getSessionSendState('s-two').failure.kind, 'network')

  confirmDelivered('s-two', 'id-a')
  assert.equal(saved('s-two'), 'letterB', 'only the first message leaves the draft')
  assert.deepEqual(getSessionSendState('s-two').unconfirmedIds, ['id-b'])
  assert.ok(getSessionSendState('s-two').failure, 'the notice belongs to the later send')
  confirmDelivered('s-two', 'id-b')
  assert.equal(getSessionSendState('s-two').failure, null)
  assert.equal(saved('s-two'), 'letterB', 'the later send no longer starts the draft')
})

test('emptying the draft clears the notice, and a later confirmation leaves new text alone', () => {
  persistComposerDraft('s-cleared', text('umbrella'))
  const submission = beginSubmission('s-cleared', text('umbrella'))
  finishSubmission('s-cleared', submission, network('id-c'))
  assert.ok(getSessionSendState('s-cleared').failure)
  noteDraftChange('s-cleared', text(''))
  assert.equal(getSessionSendState('s-cleared').failure, null)
  persistComposerDraft('s-cleared', text('umbrella stand'))
  confirmDelivered('s-cleared', 'id-c')
  assert.equal(saved('s-cleared'), 'umbrella stand')
})

test('attachment refs are never handed out twice in a page', () => {
  const file = name => new File(['x'], name)
  const [first] = createMessageAttachmentDrafts('s-refs', [file('public.txt')])
  assert.equal(first.ref, 'attachment1')
  removeMessageAttachmentDraft('s-refs', 'attachment1')
  const [second] = createMessageAttachmentDrafts('s-refs', [file('private.txt')])
  assert.equal(second.ref, 'attachment2', 'undo may still restore attachment1')
  assert.equal(getMessageAttachmentFile('s-refs', 'attachment1'), undefined)
  assert.ok(makeComposerDraft([{ type: 'attachment', ref: second.ref, name: 'private.txt', mimeType: '', size: 1 }]))
})
