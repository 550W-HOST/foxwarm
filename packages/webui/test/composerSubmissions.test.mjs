import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const values = new Map()
globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) }
// The store guards update reloads through a window event.
globalThis.window = new EventTarget()

// One bundle, so the store, the draft storage and the attachment owners are the same modules.
const result = await build({
  stdin: { contents: "export * from './composerSubmissions.ts'; export * from './composerDraft.ts'; export * from './messageAttachmentDrafts.ts'; export { BEFORE_UPDATE_RELOAD } from './updateReload.ts'", resolveDir: new URL('../src/', import.meta.url).pathname, loader: 'ts' },
  bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
})
const {
  beginSubmission, finishSubmission, noteDraftChange, noteConnectionRestored, confirmDelivered, forgetSessionSends, getSessionSendState, recoverPendingSend,
  prefillComposer, registerLiveComposer,
  makePlainComposerDraft, makeComposerDraft, loadComposerDraft, persistComposerDraft, serializeComposerDraft,
  createMessageAttachmentDrafts, getMessageAttachmentFile, removeMessageAttachmentDraft, noteMessageAttachmentRefs,
  BEFORE_UPDATE_RELOAD,
} = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

const text = value => ({ draft: makePlainComposerDraft(value), files: [] })
const saved = session => serializeComposerDraft(loadComposerDraft(session))
const network = id => ({ accepted: false, failure: { kind: 'network', clientMessageId: id } })
const updateReloadAllowed = () => window.dispatchEvent(new Event(BEFORE_UPDATE_RELOAD, { cancelable: true }))

test('one send per Session at a time, also for a composer mounted again meanwhile; an update reload waits for it', () => {
  const first = beginSubmission('s-busy', text('hello'))
  assert.ok(first)
  assert.equal(getSessionSendState('s-busy').sending, true)
  assert.equal(beginSubmission('s-busy', text('hello')), null)
  assert.equal(updateReloadAllowed(), false, 'the sent text is in no draft while in flight')
  finishSubmission('s-busy', first, { accepted: true })
  assert.equal(getSessionSendState('s-busy').sending, false)
  assert.equal(updateReloadAllowed(), true)
  assert.equal(saved('s-busy'), '', 'success leaves the draft alone')
})

test('a failure after switching away goes back in front of the saved draft, with its files', () => {
  persistComposerDraft('s-away', makePlainComposerDraft('written meanwhile'))
  const file = new File(['x'], 'a.txt')
  const content = { draft: makeComposerDraft([{ type: 'text', text: 'prefix ' }, { type: 'attachment', ref: 'attachment1', name: 'a.txt', mimeType: '', size: 1 }]), files: [{ ref: 'attachment1', file }] }
  const submission = beginSubmission('s-away', content)
  finishSubmission('s-away', submission, network('id-away'))
  assert.equal(saved('s-away'), 'prefix <attachment-ref ref="attachment1" />\nwritten meanwhile')
  assert.equal(getMessageAttachmentFile('s-away', 'attachment1'), file)
  assert.equal(getSessionSendState('s-away').failure.kind, 'network')
})

test('a resend of the same text ends the earlier record, so its late arrival removes nothing', () => {
  const first = beginSubmission('s-retry', text('yes'))
  finishSubmission('s-retry', first, network('id-1'))
  assert.equal(saved('s-retry'), 'yes')
  persistComposerDraft('s-retry', makePlainComposerDraft('')) // the composer sends it again
  const second = beginSubmission('s-retry', text('yes'))
  assert.equal(getSessionSendState('s-retry').unconfirmedId, null)
  persistComposerDraft('s-retry', makePlainComposerDraft('yesterday'))
  confirmDelivered('s-retry', 'id-1')
  finishSubmission('s-retry', second, { accepted: true })
  assert.equal(saved('s-retry'), 'yesterday')
})

test('an arrived send leaves the draft only while the draft starts with exactly it', () => {
  const first = beginSubmission('s-arrive', text('start'))
  finishSubmission('s-arrive', first, network('id-start'))
  persistComposerDraft('s-arrive', makePlainComposerDraft('start\nend'))
  confirmDelivered('s-arrive', 'id-start')
  assert.equal(saved('s-arrive'), 'end')
  assert.equal(getSessionSendState('s-arrive').failure, null)

  const again = beginSubmission('s-arrive', text('love'))
  finishSubmission('s-arrive', again, network('id-love'))
  persistComposerDraft('s-arrive', makePlainComposerDraft('lovely'))
  confirmDelivered('s-arrive', 'id-love')
  assert.equal(saved('s-arrive'), 'lovely', 'a word that starts the same is not the sent text')
})

test('a restored connection drops the connection-lost notice but still confirms a late arrival', () => {
  const submission = beginSubmission('s-online', text('ship it'))
  finishSubmission('s-online', submission, network('id-online'))
  assert.equal(getSessionSendState('s-online').failure.kind, 'network')
  noteConnectionRestored('s-online')
  assert.equal(getSessionSendState('s-online').failure, null)
  assert.equal(getSessionSendState('s-online').unconfirmedId, 'id-online')
  confirmDelivered('s-online', 'id-online')
  assert.equal(saved('s-online'), '')
  // Other failures keep their notice.
  const refused = beginSubmission('s-refused', text('no'))
  finishSubmission('s-refused', refused, { accepted: false, failure: { kind: 'rejected', status: 500 } })
  noteConnectionRestored('s-refused')
  assert.equal(getSessionSendState('s-refused').failure.kind, 'rejected')
})

test('emptying the draft or deleting the Session ends the record', () => {
  for (let index = 0; index < 500; index++) {
    const submission = beginSubmission('s-many', text('note ' + index))
    finishSubmission('s-many', submission, network('id-' + index))
    noteDraftChange('s-many', makePlainComposerDraft(''))
  }
  assert.deepEqual(getSessionSendState('s-many'), { sending: false, failure: null, unconfirmedId: null })

  const submission = beginSubmission('s-gone', text('bye'))
  finishSubmission('s-gone', submission, network('id-gone'))
  forgetSessionSends('s-gone')
  assert.equal(getSessionSendState('s-gone').failure, null)
})

test('a refused send without a failure to show still comes back', () => {
  const submission = beginSubmission('s-frozen', text('hello'))
  finishSubmission('s-frozen', submission, { accepted: false })
  assert.equal(saved('s-frozen'), 'hello')
  assert.equal(getSessionSendState('s-frozen').failure, null)
})

test('attachment refs are never handed out twice, also after loading a saved draft', () => {
  const file = name => new File(['x'], name)
  const [first] = createMessageAttachmentDrafts('s-refs', [file('public.txt')])
  assert.equal(first.ref, 'attachment1')
  removeMessageAttachmentDraft('s-refs', 'attachment1')
  const [second] = createMessageAttachmentDrafts('s-refs', [file('private.txt')])
  assert.equal(second.ref, 'attachment2', 'undo may still restore attachment1')

  // After a reload the saved chip has no File; once removed, undo can still restore it.
  noteMessageAttachmentRefs('s-reloaded', ['attachment1'])
  const [next] = createMessageAttachmentDrafts('s-reloaded', [file('private.txt')])
  assert.equal(next.ref, 'attachment2')
})

test('a send in flight is saved with its ID until it is answered', () => {
  const pending = session => values.get('composer_pending_v1_' + session)
  const ok = beginSubmission('s-pending', text('hello'), 'id-ok')
  assert.equal(JSON.parse(pending('s-pending')).clientMessageId, 'id-ok')
  finishSubmission('s-pending', ok, { accepted: true })
  assert.equal(pending('s-pending'), undefined)
  const failed = beginSubmission('s-pending', text('again'), 'id-failed')
  finishSubmission('s-pending', failed, network('id-failed'))
  assert.equal(pending('s-pending'), undefined, 'the restored draft holds it now')
  assert.equal(saved('s-pending'), 'again')
})

test('after a reload, a saved send in flight is dropped if it arrived and restored if not', () => {
  const pendingKey = session => 'composer_pending_v1_' + session
  const store = (session, id, value) => values.set(pendingKey(session), JSON.stringify({ clientMessageId: id, draft: makePlainComposerDraft(value) }))
  store('s-arrived', 'id-arrived', 'hello')
  persistComposerDraft('s-arrived', makePlainComposerDraft('later'))
  recoverPendingSend('s-arrived', id => id === 'id-arrived')
  assert.equal(saved('s-arrived'), 'later')
  assert.equal(values.has(pendingKey('s-arrived')), false)

  store('s-lost', 'id-lost', 'hello')
  persistComposerDraft('s-lost', makePlainComposerDraft('later'))
  recoverPendingSend('s-lost', () => false)
  assert.equal(saved('s-lost'), 'hello\nlater')
  assert.equal(values.has(pendingKey('s-lost')), false)
  assert.deepEqual(getSessionSendState('s-lost'), { sending: false, failure: { kind: 'unconfirmed', clientMessageId: 'id-lost' }, unconfirmedId: 'id-lost' })
  recoverPendingSend('s-lost', () => false)
  assert.equal(saved('s-lost'), 'hello\nlater', 'recovered once')
  // It may still show up in an earlier page of history later.
  confirmDelivered('s-lost', 'id-lost')
  assert.equal(saved('s-lost'), 'later')

  values.set(pendingKey('s-bad'), '{"clientMessageId":"x","draft":{"version":1,"segments":[{"type":"nope"}]}}')
  recoverPendingSend('s-bad', () => false)
  assert.equal(getSessionSendState('s-bad').failure, null, 'a malformed record is ignored')
})

test('a request aborted by the page going away is left for the next load', () => {
  const submission = beginSubmission('s-unload', text('bye'), 'id-unload')
  window.dispatchEvent(new Event('pagehide'))
  finishSubmission('s-unload', submission, network('id-unload'))
  window.dispatchEvent(new Event('pageshow'))
  assert.equal(saved('s-unload'), '', 'not put back by the page that is going away')
  assert.equal(JSON.parse(values.get('composer_pending_v1_s-unload')).clientMessageId, 'id-unload')
})

test('a prefill goes in front of the draft: the mounted composer\'s, or the saved one', () => {
  persistComposerDraft('s-prefill', makePlainComposerDraft('notes'))
  prefillComposer('s-prefill', '/timer ')
  assert.equal(saved('s-prefill'), '/timer \nnotes')
  prefillComposer('s-prefill-empty', '/timer ')
  assert.equal(saved('s-prefill-empty'), '/timer ')

  const restored = []
  const unregister = registerLiveComposer('s-prefill-live', { restore: (content, done) => { restored.push(serializeComposerDraft(content.draft)); done() }, removeConfirmed: () => {} })
  prefillComposer('s-prefill-live', '/timer ')
  unregister()
  assert.deepEqual(restored, ['/timer '])
  assert.equal(saved('s-prefill-live'), '', 'the mounted composer owns its draft')
})
