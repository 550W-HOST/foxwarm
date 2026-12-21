// The status bar's Waiting list and its row labels, the edit card's line counts, Conversation
// Activity's timer source line and approval outcomes, and inline code file links in replies.
import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {},
}

async function load(relativePath) {
  const result = await build({ entryPoints: [new URL(relativePath, import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { statusBarWaiting, statusBarWaitingSummary } = await load('../src/statusBarWaiting.ts')
const { getLegacyEditLineCounts } = await load('../src/components/legacyEditCounts.ts')
const { inlineCodeFileHref } = await load('../src/inlineCodePaths.ts')
const { renderAssistantMarkdownSegmentsWithSanitizer } = await load('../src/components/markdownRenderer.ts')
const { buildTimelineRows } = await load('../src/components/timelineRows.ts')

const runtime = (state, extra = {}) => ({ state, busy: state !== 'idle', queueLength: 0, ...extra })

test('a question wait says it waits for the answer, and every pending approval counts as waiting', () => {
  const question = { id: 'main/ask', runtimeState: runtime('waiting', { waiting: { waitId: 'w', waitingFor: 'question', waitQuestionIds: ['q-1'] } }) }
  const command = { id: 'main/cmd', runtimeState: runtime('waiting', { waiting: { waitId: 'w', waitingFor: 'exec', waitExecIds: ['e1'] } }) }
  const held = { id: 'main/held', questions: { open: 1, approvals: 1 }, runtimeState: runtime('running-tool', { tool: { name: 'exec', approval: { id: 'a-1', status: 'pending' }, startedAt: 1 } }) }
  // A batch whose last asking call was rejected: the settling runtime names no call, one remains.
  const batch = { id: 'main/batch', questions: { open: 1, approvals: 1 }, runtimeState: runtime('running-tool') }
  const running = { id: 'main/run', runtimeState: runtime('running-tool', { tool: { name: 'exec', startedAt: 1 } }) }
  // A background script's approval while the foreground runs a call that needs none.
  const background = { id: 'main/bg', questions: { open: 1, approvals: 1 }, runtimeState: runtime('running-tool', { tool: { id: 'ongoing', name: 'exec', total: 1, startedAt: 1 } }) }
  // A background script's approval while the turn waits on a question.
  const askedToo = { id: 'main/both', questions: { open: 2, approvals: 1, waiting: true }, runtimeState: runtime('waiting', { waiting: { waitId: 'w', waitingFor: 'question', waitQuestionIds: ['q-2'] } }) }
  const { waiting, awaitingApproval } = statusBarWaiting([question, command, held, batch, running, background, askedToo])
  assert.deepEqual(waiting.map(session => session.id), ['main/ask', 'main/cmd', 'main/both', 'main/held', 'main/batch'])
  assert.deepEqual(awaitingApproval.map(session => session.id), ['main/held', 'main/batch'])
  assert.equal(statusBarWaitingSummary(askedToo), 'Waiting for your answer')
  assert.equal(statusBarWaitingSummary(question), 'Waiting for your answer')
  assert.equal(statusBarWaitingSummary(command), 'Waiting for command')
  assert.equal(statusBarWaitingSummary(held), 'Waiting for approval · exec')
  assert.equal(statusBarWaitingSummary(batch), 'Tool call waiting for approval')
})

test('edit counts follow the line diff, not the sizes of the replaced blocks', () => {
  const oldText = 'function pages(total, size) {\n  return Math.floor(total / size)\n}\n'
  const newText = 'function pages(total, size) {\n  return Math.ceil(total / size)\n}\n'
  assert.deepEqual(getLegacyEditLineCounts(oldText, newText), { removed: 1, added: 1 })
  assert.deepEqual(getLegacyEditLineCounts('a\nb\n', 'a\nb\nc\nd\n'), { removed: 0, added: 2 })
  assert.deepEqual(getLegacyEditLineCounts('', 'x\n'), { removed: 0, added: 1 })
  assert.deepEqual(getLegacyEditLineCounts('same', 'same'), { removed: 0, added: 0 })
})

test('inline code names a file only when it clearly reads as one', () => {
  for (const text of ['src/cart.js:12', 'src/cart.js:12-14', 'src/cart.js:18:5', 'packages/webui/src/App.tsx', '/etc/nginx/nginx.conf', './README.md', 'cart.js:18', 'C:\\work\\app.cs:3', '文档/说明.md'])
    assert.equal(inlineCodeFileHref(text), text, text)
  for (const text of ['console.log', 'README.md', 'example.com:443', '127.0.0.1:3002', '/api/timers', 'application/json', 'origin/testing', 'node:fs/promises',
    'src/**/*.ts', 'https://example.com/a.js', 'docs/code-index/', 'npm run build', 'a = b/c.d', '{id}/x.ts', 'Next.js', 'v1.2.3', 'foo/bar.baz:qux',
    // Images and addresses that start with a host name.
    'docker.io/library/redis:7', 'ghcr.io/acme/api:1', 'example.com/app.js', 'registry.k8s.io/pause:3.9', 'cdn.example.org/lib/app.min.js:2',
    '127.0.0.1:8080', 'localhost:3000', '12:30', 'x:Foo'])
    assert.equal(inlineCodeFileHref(text), null, text)
})

test('reply inline code links through the file link renderer; fenced code and link labels stay code', () => {
  const resolved = []
  const fileLink = href => {
    // Like the real renderer: a URL isn't a file link, a path it can't resolve renders plain.
    if (/^https?:/.test(href)) return undefined
    resolved.push(href)
    return href.startsWith('missing/') ? null : { href: `code:${href}`, attributes: { 'data-code-label': href } }
  }
  const source = 'See `src/cart.js:18`, `missing/a.ts:3`, `console.log` and [`src/x.ts`](https://example.com/).\n\n```\nsrc/cart.js:18\n```'
  const html = renderAssistantMarkdownSegmentsWithSanitizer(source, value => value, undefined, undefined, fileLink).map(segment => segment.html).join('')
  assert.match(html, /<a [^>]*href="code:src\/cart\.js:18" class="foxwarm-code-link" data-code-label="src\/cart\.js:18"><code>src\/cart\.js:18<\/code><\/a>/)
  // Unresolved stays plain code; the label of another link isn't linked again.
  assert.match(html, /<code>missing\/a\.ts:3<\/code>/)
  assert.doesNotMatch(html, /<a[^>]*><code>missing/)
  assert.match(html, /<a [^>]*href="https:\/\/example\.com\/"><code>src\/x\.ts<\/code><\/a>/)
  assert.match(html, /<pre><code>src\/cart\.js:18\n<\/code><\/pre>/)
  assert.deepEqual(resolved, ['src/cart.js:18', 'missing/a.ts:3'])
})

let seq = 0
const row = (role, parts) => ({ role, parts, __meta: { seq: ++seq, timestamp: 1_700_000_000_000 + seq * 1000 } })
const timerInput = message => row('user', [{ system: `<foxwarm-message type="timer" timerId="t1" mode="once" firedAt="2026-12-21T03:00:00.000Z" time="2026-12-21 11:00:00 +0800" hint="Timer fired">\n${message}\n</foxwarm-message>` }])
const conversation = messages => buildTimelineRows({ messages, timelineView: 'conversation', showUsageBadge: false, showTimeDividers: false, nestedDepth: 0, expandedGroupKeys: new Set() }, null).rows

test('a timer-started Activity carries the timer message; a timer later in an Activity does not', () => {
  const started = conversation([
    row('user', [{ text: 'Remind me later.' }]),
    row('model', [{ text: 'Done.' }]),
    timerInput('Check the  nightly\nbuild'),
    row('model', [{ text: 'The nightly build passed.' }]),
  ])
  const activity = started.find(item => item.activity)
  assert.equal(activity.activity.timer, 'Check the nightly build')
  // The reply follows its Activity.
  assert.equal(started.at(-1).msg.parts[0].text, 'The nightly build passed.')

  const later = conversation([
    row('user', [{ text: 'Run it.' }]),
    row('model', [{ functionCall: { id: 'c1', name: 'exec', args: { command: 'true' } } }]),
    timerInput('Unrelated reminder'),
    row('tool', [{ functionResponse: { tool_use_id: 'c1', name: 'exec', response: { output: 'ok' } } }]),
    row('model', [{ text: 'Finished.' }]),
  ])
  assert.equal(later.find(item => item.activity).activity.timer, null)

  // The turn ended in `wait`; the timer started the next one, which replies directly.
  const waited = conversation([
    row('user', [{ text: 'Check the report in a moment.' }]),
    row('model', [{ functionCall: { id: 't1', name: 'create_timer', args: { message: 'Check report' } } }]),
    row('tool', [{ functionResponse: { tool_use_id: 't1', name: 'create_timer', response: { output: 'ok' } } }]),
    row('model', [{ functionCall: { id: 'w1', name: 'wait', args: { waitForInput: true } } }]),
    row('tool', [{ functionResponse: { tool_use_id: 'w1', name: 'wait', response: { output: 'waiting' } } }]),
    timerInput('Check report'),
    row('model', [{ text: 'The report is ready.' }]),
  ])
  assert.equal(waited.filter(item => item.activity).length, 1)
  assert.equal(waited.find(item => item.activity).activity.timer, 'Check report')

  // A later wake by something else started the replying turn: no timer line.
  const woken = conversation([
    row('user', [{ text: 'Go.' }]),
    row('model', [{ functionCall: { id: 'w2', name: 'wait', args: { waitExecIds: ['e1'] } } }]),
    row('tool', [{ functionResponse: { tool_use_id: 'w2', name: 'wait', response: { output: 'waiting' } } }]),
    timerInput('First reminder'),
    row('model', [{ functionCall: { id: 's1', name: 'send_to_session', args: { sessionId: 'x', message: 'hi', currentSessionTurnAction: 'end_turn' } } }]),
    row('tool', [{ functionResponse: { tool_use_id: 's1', name: 'send_to_session', response: { output: 'sent' } } }]),
    row('user', [{ system: '<foxwarm-system kind="event" type="background-process-finished">\n[e1] Finished: exit code 0\n</foxwarm-system>' }]),
    row('model', [{ text: 'The command finished.' }]),
  ])
  assert.equal(woken.filter(item => item.activity).at(-1).activity.timer, null)
})

test('an Activity summarizes how its approvals were decided', () => {
  const approval = (id, status) => ({ __meta: { approval: { id, status } } })
  const rows = conversation([
    row('user', [{ text: 'Run both.' }]),
    row('model', [{ functionCall: { id: 'c1', name: 'exec', args: { command: 'echo one' } } }, { functionCall: { id: 'c2', name: 'exec', args: { command: 'echo two' } } }]),
    row('tool', [
      { functionResponse: { tool_use_id: 'c1', name: 'exec', response: { output: 'one' }, ...approval('a-1', 'approved') } },
      { functionResponse: { tool_use_id: 'c2', name: 'exec', response: { error: 'Rejected' }, ...approval('a-2', 'rejected') } },
    ]),
    row('model', [{ text: 'One ran, one was rejected.' }]),
  ])
  assert.deepEqual(rows.find(item => item.activity).activity.approvals, { approved: 1, rejected: 1 })
  const plain = conversation([row('user', [{ text: 'Hi' }]), row('model', [{ functionCall: { id: 'c3', name: 'read', args: { filePath: 'a' } } }]), row('tool', [{ functionResponse: { tool_use_id: 'c3', name: 'read', response: { output: 'a' } } }]), row('model', [{ text: 'Read.' }])])
  assert.equal(plain.find(item => item.activity).activity.approvals, null)
})
