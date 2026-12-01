import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as esbuild from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const webuiRoot = path.resolve(__dirname, '..')
const tempDir = await mkdtemp(path.join(tmpdir(), 'foxwarm-processing-status-test-'))
const fixturePath = path.join(tempDir, 'fixture.tsx')
const bundledPath = path.join(tempDir, 'fixture.cjs')

await writeFile(fixturePath, `
  import { createElement } from 'react'
  import { renderToStaticMarkup } from 'react-dom/server'
  import ProcessingStatus, { QueuedMessageStatus } from ${JSON.stringify(path.join(webuiRoot, 'src/components/ProcessingStatus.tsx'))}

  import CompactionDetails, { compactionSummary } from ${JSON.stringify(path.join(webuiRoot, 'src/components/CompactionDetails.tsx'))}
  export { compactionSummary }
  export function renderCompaction(compaction) {
    return renderToStaticMarkup(createElement(CompactionDetails, { compaction }))
  }
  export function renderProcessingStatus(props) {
    return renderToStaticMarkup(createElement('div', null,
      createElement(ProcessingStatus, props),
      createElement(QueuedMessageStatus, {count: props.sessionQueueLength, alignment: 'left', isMobile: props.isMobile, onRunQueued: props.onRunQueued})))
  }
`)

await esbuild.build({
  entryPoints: [fixturePath],
  outfile: bundledPath,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  jsx: 'automatic',
  nodePaths: [path.join(webuiRoot, 'node_modules')],
  logLevel: 'silent',
})

const { renderProcessingStatus, renderCompaction, compactionSummary } = await import(pathToFileURL(bundledPath).href)
const baseProps = {
  sessionBusy: false,
  sessionQueueLength: 0,
  turnIncomplete: false,
  loading: false,
  isMobile: false,
  onStop() {},
  onRunQueued() {},
  onContinue() {},
}
const render = props => renderProcessingStatus({ ...baseProps, ...props })
const activeRuntimeState = (state, extra = {}) => ({
  state,
  queueLength: 0,
  busy: state === 'requesting-model' || state === 'running-tool',
  ...extra,
})


test('model requests use the primary fox spinner and retain decorative captions', () => {
  const html = render({ sessionBusy: true, runtimeState: activeRuntimeState('requesting-model', { active: { phase: 'normal-turn' } }) })
  assert.match(html, /data-runtime-presentation="request"/)
  assert.match(html, /text-fw-accent/)
  assert.match(html, /data-fox-loader="spinner"/)
  assert.match(html, /data-fox-thinking-copy/)
  assert.doesNotMatch(html, />Stop<|>Continue</)
})

test('all tools use their real names, special ink and the working pose without decorative tool captions', () => {
  for (const name of ['exec', 'read', 'functions.exec', 'node:demo/exec', 'execute', 'exec_file']) {
    const html = render({ runtimeState: activeRuntimeState('running-tool', { tool: { name, index: 0, total: 2, executionNode: 'demo-node', startedAt: 1 } }) })
    assert.match(html, /data-runtime-presentation="tool"/)
    assert.match(html, /text-fw-special/)
    assert.match(html, /data-runtime-fox="tool"/)
    assert.match(html, /demo-node/)
    assert.match(html, /aria-haspopup="dialog"/)
    assert.doesNotMatch(html, /Working|data-fox-thinking-copy|data-processing-tool-tag/)
  }
})

test('compaction is an explicit maintenance pose and does not accidentally offer ordinary Stop', () => {
  const html = render({ sessionQueueLength: 2, runtimeState: activeRuntimeState('requesting-model', { active: { phase: 'compaction' } }) })
  assert.match(html, /data-runtime-presentation="compact"/)
  assert.match(html, /text-fw-accent/)
  assert.match(html, /data-runtime-fox="compact"/)
  assert.match(html, /Compacting context/)
  assert.match(html, /2 queued/)
  assert.doesNotMatch(html, /data-fox-thinking-copy|>Stop</)
})

test('waiting shows remaining dependencies, a sleeping fox and no Stop or Continue', () => {
  const html = render({ runtimeState: activeRuntimeState('waiting', { waiting: { waitId: 'demo', waitingFor: 'all-sessions', waitAllSessions: ['a','b'], satisfiedSessions: ['a'] } }) })
  assert.match(html, /Waiting for 1 session/)
  assert.match(html, /data-fox-loader="sleeping"/)
  assert.match(html, /text-fw-warning/)
  assert.doesNotMatch(html, />Stop<|>Continue<|data-fox-thinking-copy/)
})

test('interrupted and failed idle turns have static poses and permission-gated Continue', () => {
  const interrupted = render({ turnIncomplete: true, runtimeState: activeRuntimeState('idle') })
  assert.match(interrupted, /data-runtime-presentation="interrupted"/)
  assert.match(interrupted, />Continue</)
  assert.doesNotMatch(interrupted, /data-animated="true"/)
  const failed = render({ turnIncomplete: true, runtimeState: activeRuntimeState('idle'), failure: { title: 'Request failed', details: 'Connection closed' } })
  assert.match(failed, /data-runtime-presentation="error"/)
  assert.match(failed, /text-fw-danger/)
  const restricted = render({ turnIncomplete: true, runtimeState: activeRuntimeState('idle'), onContinue: undefined })
  assert.doesNotMatch(restricted, />Continue</)
})

test('idle is quiet, canonical state overrides legacy busy, and queued work remains separate', () => {
  const idle = render({ sessionBusy: true, runtimeState: activeRuntimeState('idle'), sessionQueueLength: 2 })
  assert.doesNotMatch(idle, /data-processing-runtime-state/)
  assert.match(idle, /2 queued/)
  assert.match(idle, />Run queued</)
  const unknown = render({ sessionBusy: true })
  assert.match(unknown, /data-runtime-presentation="unknown"/)
  assert.doesNotMatch(unknown, /data-fox-thinking-copy/)
})

test('submission, retry and stop request phases are explicit and do not look like ordinary thinking', () => {
  const sending = render({ loading: true })
  assert.match(sending, /Sending/)
  assert.match(render({loading:true,runtimeState:activeRuntimeState('running-tool',{tool:{name:'exec',startedAt:1}})}), /data-runtime-presentation="tool"/)
  assert.doesNotMatch(sending, /data-fox-thinking-copy/)
  const stopping = render({ pendingControl: 'stop', runtimeState: activeRuntimeState('running-tool') })
  assert.match(stopping, /data-runtime-presentation="stopping"/)
  assert.match(stopping, /Stopping/)
  const retry = render({ runtimeState: activeRuntimeState('requesting-model', { retry: { attempt: 1, nextAttempt: 2, maxAttempts: 6, retryAt: Date.now()+60000 } }) })
  assert.match(retry, /data-runtime-presentation="retry"/)
  assert.match(retry, /2\/6/)
  assert.doesNotMatch(retry, /data-fox-thinking-copy/)
})

test('successful control feedback is silent; failed or no-op controls stay out of chat history', () => {
  assert.doesNotMatch(render({controlFeedback:{action:'stop',status:'accepted',message:'Stop requested'}}), /data-control-feedback/)
  const failed = render({controlFeedback:{action:'stop',status:'error',message:'Action not confirmed',details:'Connection interrupted'}})
  assert.match(failed, /data-control-feedback/)
  assert.match(failed, /role="alert"/)
  assert.match(failed, /<details/)
  assert.doesNotMatch(failed, /Stop signal sent|in-flight LLM/)
})

test('settled LLM failure remains an explicit static outcome with eligible Continue and independent queue controls', () => {
  const props = { runtimeState: activeRuntimeState('llm-failed'), turnIncomplete: true, failure: { title: 'Unrelated old diagnostic' }, sessionQueueLength: 2 }
  const failed = render(props)
  assert.match(failed, /data-processing-runtime-state="llm-failed"/)
  assert.match(failed, /data-runtime-presentation="error"/)
  assert.match(failed, /Request failed/)
  assert.match(failed, /text-fw-danger/)
  assert.match(failed, />Continue</)
  assert.match(failed, />Run queued</)
  assert.doesNotMatch(failed, /Unrelated old diagnostic|data-animated="true"|data-fox-thinking-copy|>Stop</)
  assert.doesNotMatch(render({ ...props, onContinue: undefined }), />Continue</)
  assert.doesNotMatch(render({ ...props, turnIncomplete: false }), />Continue</)
  assert.match(render({ ...props, pendingControl: 'continue' }), /Continuing/)
})


test('the owner activity is the caption: the later of the reasoning heading and tool summary', () => {
  const activity = { reasoning: 'Planning <next> & steps', tool: 'Inspect <source> & tests', latest: 'reasoning' }
  for (const [name, source] of [['exec', 'node'], ['run_script', 'builtin']]) {
    const runtimeState = activeRuntimeState('running-tool', { activity, tool: { name, source, argsPreview: 'Arguments preview', executionNode: 'compute', startedAt: 1 } })
    const html = render({ runtimeState })
    assert.match(html, />Planning &lt;next&gt; &amp; steps<\/span>/)
    assert.match(html, /text-fw-special/)
    assert.match(html, /aria-label="Runtime details: (Executing exec|Running script) · compute"/)
    assert.doesNotMatch(html, /data-fox-thinking-copy|>Arguments preview</)
    assert.match(render({ runtimeState: { ...runtimeState, activity: { ...activity, latest: 'tool' } } }), />Inspect &lt;source&gt; &amp; tests<\/span>/)
  }
  // A reasoning heading alone is a caption for requests and any running tool.
  const reasoningOnly = { reasoning: 'Planning', latest: 'reasoning' }
  assert.match(render({ runtimeState: activeRuntimeState('requesting-model', { active: { phase: 'normal-turn' }, activity: reasoningOnly }) }), />Planning<\/span>/)
  const tool = render({ runtimeState: activeRuntimeState('running-tool', { activity: reasoningOnly, tool: { name: 'read', source: 'node', target: 'a.txt', startedAt: 1 } }) })
  assert.match(tool, />Planning<\/span>/)
  assert.match(tool, /aria-label="Runtime details: Reading a\.txt"/)
  // A runtime preview without owner activity is never a caption.
  assert.doesNotMatch(render({ runtimeState: activeRuntimeState('running-tool', { tool: { name: 'exec', source: 'node', argsPreview: 'Do not use as a caption', startedAt: 1 } }) }), /Do not use as a caption<\/span>|title="Do not use/)
})

test('the owner activity follows the current runtime style and yields to critical labels', () => {
  const activity = { tool: 'Doing A', latest: 'tool' }
  const request = activeRuntimeState('requesting-model', { active: { phase: 'normal-turn' }, activity })
  const html = render({ runtimeState: request })
  assert.match(html, />Doing A<\/span>/)
  assert.match(html, /aria-label="Requesting model…"/)
  assert.match(html, /text-fw-accent/)
  assert.doesNotMatch(html, /data-fox-thinking-copy/)
  const tool = render({ runtimeState: activeRuntimeState('running-tool', { activity, tool: { id: 'later', name: 'read', source: 'node', argsPreview: 'file', startedAt: 1 } }) })
  assert.match(tool, />Doing A<\/span>/)
  assert.match(tool, /text-fw-special/)
  assert.match(render({ runtimeState: { ...request, activity: undefined } }), /data-fox-thinking-copy/)
  for (const override of [
    { pendingControl: 'stop' },
    { runtimeState: { ...request, retry: { attempt: 1, maxAttempts: 3 } } },
    { runtimeState: { ...request, active: { phase: 'compaction' } } },
    { runtimeState: { ...request, stopping: true } },
    { runtimeState: activeRuntimeState('running-tool', { activity, tool: { name: 'exec', source: 'node', approval: { id: 'a', status: 'pending' }, startedAt: 1 } }) },
    { runtimeState: activeRuntimeState('waiting', { activity }) },
    { runtimeState: activeRuntimeState('llm-failed', { activity }) },
    { runtimeState: activeRuntimeState('idle', { activity }) },
  ]) assert.doesNotMatch(render({ runtimeState: request, ...override }), /Doing A/)
})


test('completion details keep tool order and distinguish rejected calls from owned repairs', () => {
  const call = (id, name) => ({role:'model', parts:[{functionCall:{id, name, args:{}}}]})
  const response = (id, name, response) => ({role:'tool', parts:[{functionResponse:{tool_use_id:id, name, response}}]})
  const calls = ['submit_compact_plan', 'edit', 'edit', 'edit', 'submit_compact_plan']
  const html = renderCompaction({ planner: { steps: 5, toolCalls: calls, messages: [
    call('1', calls[0]), response('1', calls[0], {error:'invalid plan'}),
    call('2', 'edit'), response('2', 'edit', {error:'wrong tool'}),
    call('3', 'edit'), response('3', 'edit', {output:'Compact repair failed: invalid edit'}),
    call('4', 'edit'), response('4', 'edit', {output:'Compact arguments file updated.'}),
    call('5', calls[4]),
  ], usage: {inputTokens: 891, cachedTokens: 0, outputTokens: 27, reasoningTokens: 16} } })
  assert.deepEqual([...html.matchAll(/<code[^>]*>([^<]+)<\/code>/g)].map(m => m[1]), calls)
  assert.deepEqual([...html.matchAll(/data-planner-outcome="([^"]+)"/g)].map(m => m[1]), ['rejected','rejected','repair-failed','repair'])
  assert.match(html, /0 \(0%\).*891.*27 \(16 [^)]*\)/)
  assert.doesNotMatch(html, /B#|invalid plan|wrong tool|invalid edit/)
  const older = renderCompaction({planner:{steps:1, toolCalls:['edit']}})
  assert.doesNotMatch(older, /data-planner-outcome|B#|>edit</)
  const inContext = renderCompaction({trigger:'in-context', blocks:[{id:23, level:2}]})
  assert.match(inContext, /B#23/)
  assert.doesNotMatch(inContext, /submit_compact_plan|[0-9] rounds?/)
})

test('completion headers abbreviate cached, uncached input and output counts independently of missing metadata', () => {
  const summary = usage => compactionSummary({planner: {steps: 1, usage}})
  assert.match(summary({inputTokens:218939, cachedTokens:32218, outputTokens:5579}), /^32k [^%]*219k [^%]*5\.6k [^·%]+$/)
  assert.match(summary({inputTokens:999, outputTokens:32111}), /^999 [^%]*32k/)
  assert.match(summary({outputTokens:1234000}), /^1\.2M/)
  assert.doesNotMatch(renderCompaction({planner:{usage:{inputTokens:0, cachedTokens:0}}}), /NaN|Infinity|%/)
  assert.equal(summary(undefined), '')
  const partial = renderCompaction({planner:{usage:{cachedTokens:32, reasoningTokens:7}}})
  assert.match(partial, /32.*7 /)
  assert.doesNotMatch(partial, /%/)
})
