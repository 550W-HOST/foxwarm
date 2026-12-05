import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const sourcePath = new URL('../src/streamingAssistantDraft.ts', import.meta.url).pathname
const bundle = await build({ entryPoints: [sourcePath], bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' })
const { applyModelStreamEvent, applyModelStreamSnapshot, buildStreamingAssistantMessage, parseStreamingToolArguments, reconcileCommittedModelDraft, shouldClearDraftAfterHistory } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

test('version 2 stream events accumulate text and partial tool arguments', () => {
  let draft = applyModelStreamEvent(null, { type: 'model-stream-reset', streamId: 's', iteration: 1 })
  draft = applyModelStreamEvent(draft, {
    type: 'model-stream-update', streamVersion: 2, streamId: 's', sequence: 1,
    reasoningDelta: { offset: 0, text: 'think' }, textDelta: { offset: 0, text: 'hel' },
    toolCallDeltas: [{ index: 0, id: 'c', name: 'read', argumentsDelta: { offset: 0, text: '{"file' } }],
  })
  draft = applyModelStreamEvent(draft, {
    type: 'model-stream-update', streamVersion: 2, streamId: 's', sequence: 2,
    textDelta: { offset: 3, text: 'lo' },
    toolCallDeltas: [{ index: 0, argumentsDelta: { offset: 6, text: 'Path":"x"}' } }],
  })
  assert.equal(draft.reasoning, 'think')
  assert.equal(draft.text, 'hello')
  assert.equal(draft.toolCalls[0].arguments, '{"filePath":"x"}')
  assert.deepEqual(parseStreamingToolArguments(draft.toolCalls[0].arguments), { filePath: 'x' })
})

test('legacy cumulative events remain compatible', () => {
  const draft = applyModelStreamEvent(null, {
    type: 'model-stream-update', streamId: 'legacy', text: 'complete',
    toolCalls: [{ index: 0, id: 'c', name: 'exec' }],
  })
  assert.equal(draft.text, 'complete')
  assert.equal(draft.toolCalls[0].name, 'exec')
})

test('a committed commentary range removes only its draft prefix and late events cannot resurrect it', () => {
  const draft = applyModelStreamSnapshot({
    streamId: 'partial', iteration: 0, sequence: 3, startedAt: 100, llmRequestId: 'one-request',
    reasoning: 'before\nafter', text: 'Drawing', toolCalls: [], parts: [
      { outputIndex: 0, kind: 'reasoning', summaryIndex: 0, text: 'before' },
      { outputIndex: 1, kind: 'text', contentIndex: 0, phase: 'commentary', text: 'Drawing' },
      { outputIndex: 2, kind: 'reasoning', summaryIndex: 0, text: 'after' },
    ],
  })
  const committed = { role: 'model', parts: [{ thinking: 'before' }, { text: 'Drawing', phase: 'commentary' }],
    __meta: { llmRequestId: 'one-request', llmSegment: { outputStart: 0, outputEndExclusive: 2, complete: false }, timestamp: 101 },
  }
  const remaining = reconcileCommittedModelDraft(draft, committed)
  assert.deepEqual(buildStreamingAssistantMessage(remaining).parts, [{ thinking: 'after' }])
  assert.equal(buildStreamingAssistantMessage(remaining).__meta.llmSegment.outputStart, 2)
  assert.equal(shouldClearDraftAfterHistory({ draftAtRequestStart: draft, currentDraft: remaining,
    hasNewerStreamEvent: false, snapshotMessages: [committed] }), false)
  const late = applyModelStreamEvent(remaining, { type: 'model-stream-update', streamVersion: 2,
    streamId: 'partial', sequenceStart: 4, sequence: 4,
    partDeltas: [{ outputIndex: 1, kind: 'text', contentIndex: 0, added: true, textDelta: { offset: 0, text: 'Wrong duplicate' } }],
  })
  assert.deepEqual(buildStreamingAssistantMessage(late).parts, [{ thinking: 'after' }])
  const final = { role: 'model', parts: [{ thinking: 'after' }], __meta: {
    llmRequestId: 'one-request', llmSegment: { outputStart: 2, outputEndExclusive: 3, complete: true }, timestamp: 102,
  } }
  assert.equal(reconcileCommittedModelDraft(late, final), null)
  const nextRequest = { ...late, llmRequestId: 'next-request' }
  assert.equal(reconcileCommittedModelDraft(nextRequest, final), nextRequest)
})

test('a snapshot watermark inside a merged range rewrites safely and advances to its end', () => {
  let draft = applyModelStreamSnapshot({ streamId: 's', iteration: 1, sequence: 2, startedAt: 100, reasoning: '', text: 'ab', toolCalls: [] })
  draft = applyModelStreamEvent(draft, {
    type: 'model-stream-update', streamVersion: 2, streamId: 's', sequenceStart: 2, sequence: 3, startedAt: 100,
    textDelta: { offset: 1, text: 'bc' },
  })
  assert.equal(draft.text, 'abc')
  assert.equal(draft.sequence, 3)
  assert.notEqual(draft.incompletePrefix, true)
})

test('same-millisecond history from request A cannot clear request B, while exact B can', () => {
  const draft = applyModelStreamSnapshot({ streamId: 's', iteration: 2, sequence: 1, startedAt: 1_000, llmRequestId: 'request-B', reasoning: '', text: 'B', toolCalls: [] })
  const decide = (llmRequestId) => shouldClearDraftAfterHistory({
    draftAtRequestStart: draft,
    currentDraft: draft,
    hasNewerStreamEvent: false,
    snapshotMessages: [{ role: 'model', parts: [{ text: llmRequestId }], __meta: { timestamp: 1_000, llmRequestId } }],
  })
  assert.equal(decide('request-A'), false)
  assert.equal(decide('request-B'), true)
})


for (const [status, label] of [
  ['in_progress', 'Generating image…'],
  ['generating', 'Generating image…'],
  ['completed', 'Image ready'],
  ['failed', 'Image generation failed'],
  ['incomplete', 'Image generation incomplete'],
]) {
  test(`hosted image ${status} has an explicit live and reconnect status`, () => {
    let draft = applyModelStreamEvent(null, { type: 'model-stream-reset', streamId: 'image-status', iteration: 0 })
    draft = applyModelStreamEvent(draft, {
      type: 'model-stream-update', streamVersion: 2, streamId: 'image-status', sequence: 1,
      partDeltas: [{ outputIndex: 0, kind: 'image-generation', added: true, status: 'in_progress' }],
    })
    draft = applyModelStreamEvent(draft, {
      type: 'model-stream-update', streamVersion: 2, streamId: 'image-status', sequence: 2,
      partDeltas: [{ outputIndex: 0, kind: 'image-generation', status }],
    })
    assert.equal(buildStreamingAssistantMessage(draft).parts[0].system, label)
    const reconnected = applyModelStreamSnapshot({ ...draft })
    assert.equal(buildStreamingAssistantMessage(reconnected).parts[0].system, label)
    if (status === 'failed' || status === 'incomplete') {
      assert.equal(buildStreamingAssistantMessage(reconnected).parts[0].providerMeta.openaiResponses.imageGenerationFailure.status, status)
      assert.doesNotMatch(JSON.stringify(buildStreamingAssistantMessage(reconnected)), /Generating image|Image ready/)
    }
  })
}
