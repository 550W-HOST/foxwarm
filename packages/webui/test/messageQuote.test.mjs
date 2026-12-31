import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: `
      export * from './src/messageQuote.ts'
      export * from './src/composerDraft.ts'
      export * from './src/composerEditorModel.ts'
      export { getTurnPreview, mergeTurnPages } from './src/conversationTurns.ts'
      export { combineQuoteSources, placeSelectionBar } from './src/components/timelineSelection.ts'
      export { Transaction } from '@codemirror/state'
      export { undo, redo, history } from '@codemirror/commands'`,
    resolveDir: new URL('..', import.meta.url).pathname, loader: 'ts',
  },
  bundle: true, platform: 'node', format: 'esm', write: false, jsx: 'automatic', logLevel: 'silent',
})
const quote = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`)
const { serializeQuote, parseUserTextSegments, parseQuoteReference, clipQuoteText, withoutQuotes } = quote

test('a quote names one message, a range or a block, and round-trips any excerpt', () => {
  assert.equal(serializeQuote('97372', 'a < b & c'), '<quote msg="97372">a < b & c</quote>')
  assert.equal(serializeQuote('97370-97372', 'x'), '<quote msg="97370-97372">x</quote>')
  assert.equal(serializeQuote('B#2324', 'x'), '<quote block="B#2324">x</quote>')
  for (const text of ['plain', '', 'ends </quote> early', '<quote msg="1">nested</quote>', 'literal &lt;/quote> and &amp;lt;quote', '&lt;b&gt; &amp; <b>', '<pasted-text>open only', '<attachment-ref ref="attachment1" />', '<quotes> </quoted>']) {
    const raw = serializeQuote('5', text)
    assert.deepEqual(parseUserTextSegments(`before ${raw} after`), [
      { kind: 'text', text: 'before ' }, { kind: 'quote', reference: '5', text, raw }, { kind: 'text', text: ' after' },
    ], text)
  }
})

test('text that only resembles a quote stays text', () => {
  for (const text of [
    '<quote>x</quote>', '<quote msg="">x</quote>', '<quote msg="0">x</quote>', '<quote msg="9-3">x</quote>', '<quote msg="7-7">x</quote>', '<quote msg="abc">x</quote>',
    '<quote msg="B#1">x</quote>', '<quote block="12">x</quote>', '<quote msg="1" block="B#1">x</quote>', '<quote msg="1">never closed', "<quote msg='1'>x</quote>",
  ]) assert.deepEqual(parseUserTextSegments(text), [{ kind: 'text', text }], text)
  // A failed opening doesn't hide a good quote after it.
  assert.deepEqual(parseUserTextSegments('<quote msg="x"> <quote msg="2">ok</quote>').map(segment => segment.kind), ['text', 'quote'])
  assert.equal(parseQuoteReference('99999999999999999'), null)
})

test('pasted blocks and quotes are opaque to each other', () => {
  const pasted = '<pasted-text><quote msg="1">inside</quote></pasted-text>'
  assert.deepEqual(parseUserTextSegments(`${pasted}<quote msg="2">q</quote>`), [
    { kind: 'pasted-text', text: '<quote msg="1">inside</quote>' },
    { kind: 'quote', reference: '2', text: 'q', raw: '<quote msg="2">q</quote>' },
  ])
  assert.deepEqual(parseUserTextSegments('<quote msg="2"></pasted-text></quote><pasted-text>p</pasted-text>').map(segment => segment.kind), ['quote', 'pasted-text'])
  // A malformed pasted block is text, as before; the quote beside it still counts.
  assert.deepEqual(parseUserTextSegments('<quote msg="2">q</quote><pasted-text>open').map(segment => segment.kind), ['quote', 'text'])
})

test('excerpts are tidied, cut by characters and marked', () => {
  assert.equal(clipQuoteText('\n\n  a  \r\nb\n\n\n\nc \n', 100), '  a\nb\n\nc')
  assert.equal(clipQuoteText('🦊'.repeat(5), 5), '🦊'.repeat(5))
  assert.equal(clipQuoteText('🦊'.repeat(6), 5), `${'🦊'.repeat(5)}…`)
})

test('previews show the user\'s own words, or the quotes when there is nothing else', () => {
  assert.equal(withoutQuotes('<quote msg="1">long</quote>\nreply').trim(), 'reply')
  assert.equal(withoutQuotes('<quote msg="1">long</quote>'), 'long')
  assert.equal(withoutQuotes('<quote msg="1"></quote>'), 'msg#1')
  // WebUiTurnPreviewTests holds the server to the same cases.
  assert.equal(withoutQuotes('Check <quote msg="x">LOOKALIKE</quote> here'), 'Check <quote msg="x">LOOKALIKE</quote> here')
  assert.equal(withoutQuotes('See <pasted-text>a <quote msg="1">b</quote></pasted-text>'), 'See <pasted-text>a <quote msg="1">b</quote></pasted-text>')
  assert.equal(withoutQuotes('<quote msg="2">ends &lt;/quote> &amp;lt;quote</quote>'), 'ends </quote> &lt;quote')
  assert.equal(quote.getTurnPreview({ role: 'user', parts: [{ text: '<quote msg="12">earlier\ntext</quote>\nNo, use the other one.' }] }), 'No, use the other one.')
})

test('a selection across rows becomes one reference; unsaved rows have none', () => {
  const { combineQuoteSources } = quote
  assert.equal(combineQuoteSources(new Set(['7'])), '7')
  assert.equal(combineQuoteSources(new Set(['9', '7', '8'])), '7-9')
  assert.equal(combineQuoteSources(new Set(['B#12:100-180'])), 'B#12')
  assert.equal(combineQuoteSources(new Set(['B#12:100-180', '181'])), '100-181')
  assert.equal(combineQuoteSources(new Set(['7', ''])), null)
  assert.equal(combineQuoteSources(new Set()), null)
})

test('the bar sits past the released end, within the visible timeline, and leaves with the text', () => {
  const region = { left: 0, top: 50, right: 400, bottom: 600 }
  const line = (left, top) => ({ left, top, right: left + 100, bottom: top + 20 })
  const place = (start, end, options = {}) => quote.placeSelectionBar({ start, end, region, width: 80, height: 32, backward: false, touch: false, ...options })
  assert.deepEqual(place(line(50, 200), line(50, 240)), { left: 110, top: 266 })
  assert.deepEqual(place(line(50, 200), line(50, 240), { backward: true }), { left: 10, top: 162 })
  assert.equal(place(line(50, 200), line(50, 570)).top, 162, 'no room below: above the selection')
  assert.equal(place(line(50, 200), line(50, 240), { touch: true }).top, 288, 'clear of the handles')
  assert.equal(place(line(50, 200), line(50, 570), { touch: true }).top, 104, 'no room below: above, past the system callout')
  assert.equal(place(line(50, 60), line(50, 570), { touch: true }).top, 530, 'no room either side: within, clear of the last line')
  assert.deepEqual(place(line(50, -900), line(350, 1200)), { left: 312, top: 560 })
  assert.equal(place(line(50, -40), line(50, 20)), null)
  assert.equal(place(line(50, 600), line(50, 700)), null)
})

test('a saved block survives dictation and undo/redo in the shifted document', () => {
  const block = { type: 'pasted-text', id: 'p', text: 'original long text' }
  const saved = { ...block, text: 'short' }
  let state = quote.createComposerState(quote.makeComposerDraft([block]), [quote.composerChipExtensions, quote.history()])
  state = state.update(quote.insertChipsSpec(state, [saved], 0, state.doc.length)).state
  const dictate = (from, insert) => {
    state = state.update({ changes: { from, insert }, annotations: quote.Transaction.addToHistory.of(false) }).state
  }
  dictate(state.doc.length, 'after')
  dictate(0, 'before')
  const dispatch = transaction => { state = transaction.state }
  quote.undo({ state, dispatch })
  const prefix = { type: 'text', text: 'before' }
  const suffix = { type: 'text', text: 'after' }
  assert.deepEqual(quote.documentToDraft(state).segments, [prefix, block, suffix])
  dictate(0, 'more ')
  quote.redo({ state, dispatch })
  assert.deepEqual(quote.documentToDraft(state).segments, [{ ...prefix, text: 'more before' }, saved, suffix])
})

test('quotes persist, restore after a failed send and undo as whole chips', () => {
  const segments = [{ type: 'text', text: 'see ' }, { type: 'quote', id: 'q1', reference: 'B#3', text: 'has </quote> in it' }, { type: 'text', text: ' ok' }]
  const draft = quote.makeComposerDraft(segments)
  assert.deepEqual(quote.parseStoredComposerDraft(JSON.parse(JSON.stringify(draft))), draft)
  assert.equal(quote.parseStoredComposerDraft({ version: 1, segments: [{ type: 'quote', id: 'q1', reference: 'nope', text: '' }] }), null)
  const { draft: restored } = quote.prependSubmittedDraft(draft, quote.makePlainComposerDraft('later'))
  assert.deepEqual(quote.removeSubmittedDraft(restored, draft).segments, [{ type: 'text', text: 'later' }])

  let state = quote.createComposerState(draft, [quote.composerChipExtensions, quote.history()])
  assert.deepEqual(quote.documentToDraft(state), draft)
  const [chip] = quote.getComposerChips(state)
  state = state.update({ changes: { from: chip.to - 1, to: chip.to }, userEvent: 'delete.backward' }).state
  assert.equal(state.doc.toString(), 'see  ok')
  quote.undo({ state, dispatch: transaction => { state = transaction.state } })
  assert.deepEqual(quote.documentToDraft(state), draft)
})

test('a newer page of turns joins the loaded ones only when nothing can be missing between them', () => {
  const page = (seqs, hasEarlier) => ({ turns: seqs.map(seq => ({ seq, timestamp: seq, kind: 'user', preview: '' })), latestSeq: seqs.at(-1) ?? 0, hasEarlier })
  const merged = (...pages) => { const { turns, hasEarlier } = quote.mergeTurnPages(...pages); return [turns.map(turn => turn.seq), hasEarlier] }
  assert.deepEqual(merged(page([1, 5, 9], false), page([5, 9, 13], true)), [[1, 5, 9, 13], false])
  assert.deepEqual(merged(page([5, 9], true), page([9, 13], true)), [[5, 9, 13], true])
  assert.deepEqual(merged(page([1, 5], false), page([21, 25], true)), [[21, 25], true], 'the turns between are loaded on request')
  assert.deepEqual(merged(page([1, 5], false), page([1, 5, 9], false)), [[1, 5, 9], false])
})
