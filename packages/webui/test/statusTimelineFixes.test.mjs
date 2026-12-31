// The status bar's Waiting list and its row labels, the edit card's line counts, and inline
// code file links in replies.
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

const { statusBarWaiting } = await load('../src/statusBarWaiting.ts')
const { getSessionRuntimeSummary } = await load('../src/sessionRuntimeState.ts')
const { matchesArchitectureStatus } = await load('../src/architectureOperations.ts')
const { getLegacyEditLineCounts } = await load('../src/components/legacyEditCounts.ts')
const { inlineCodeFileHref } = await load('../src/inlineCodePaths.ts')
const { renderAssistantMarkdownSegmentsWithSanitizer } = await load('../src/components/markdownRenderer.ts')

const runtime = (state, extra = {}) => ({ state, busy: state !== 'idle', queueLength: 0, ...extra })

test('a question wait says it waits for the answer, and every pending approval counts as waiting', () => {
  const question = { id: 'main/ask', runtimeState: runtime('waiting', { waiting: { waitId: 'w', waitingFor: 'question', waitQuestionIds: ['q-1'] } }) }
  const command = { id: 'main/cmd', runtimeState: runtime('waiting', { waiting: { waitId: 'w', waitingFor: 'exec', waitExecIds: ['e1'] } }) }
  const held = { id: 'main/held', questions: { open: 1, approvals: 1 }, runtimeState: runtime('running-tool', { awaitingApproval: true, tool: { name: 'exec', approval: { id: 'a-1', status: 'pending' }, startedAt: 1 } }) }
  // A batch whose last asking call was rejected: the settling runtime names no call, one remains.
  const batch = { id: 'main/batch', questions: { open: 1, approvals: 1 }, runtimeState: runtime('running-tool', { awaitingApproval: true }) }
  const running = { id: 'main/run', runtimeState: runtime('running-tool', { tool: { name: 'exec', startedAt: 1 } }) }
  // A background script's approval while the foreground runs a call that needs none.
  const background = { id: 'main/bg', questions: { open: 1, approvals: 1 }, runtimeState: runtime('running-tool', { tool: { id: 'ongoing', name: 'exec', total: 1, startedAt: 1 } }) }
  // A background script's approval while the turn waits on a question.
  const askedToo = { id: 'main/both', questions: { open: 2, approvals: 1, waiting: true }, runtimeState: runtime('waiting', { waiting: { waitId: 'w', waitingFor: 'question', waitQuestionIds: ['q-2'] } }) }
  const waiting = statusBarWaiting([question, command, held, batch, running, background, askedToo])
  assert.deepEqual(waiting.map(session => session.id), ['main/ask', 'main/cmd', 'main/held', 'main/batch', 'main/both'])
  assert.equal(getSessionRuntimeSummary(askedToo), 'Waiting for your answer')
  assert.equal(getSessionRuntimeSummary(question), 'Waiting for your answer')
  assert.equal(getSessionRuntimeSummary(command), 'Waiting for command')
  assert.equal(getSessionRuntimeSummary(held), 'Waiting for approval · Run a command')
  // Another tool, or an MCP tool of the same name, keeps its name.
  for (const tool of [{ name: 'set_agent_rules' }, { name: 'exec', source: 'mcp', server: 'ops' }]) assert.equal(getSessionRuntimeSummary({ ...held, runtimeState: { ...held.runtimeState, tool } }), `Waiting for approval · ${tool.name}`)
  assert.equal(getSessionRuntimeSummary(batch), 'Waiting for approval')
})

test('waiting counts and the Waiting filter leave out waits without a message for three days', () => {
  const day = 86_400_000, now = Date.now(), old = now - 4 * day
  const wait = (id, lastMessageTime, extra = {}, session = {}) => ({ id, lastMessageTime, runtimeState: runtime('waiting', { waiting: { waitId: 'w', waitingFor: 'any-session', ...extra } }), ...session })
  const sessions = [
    wait('old', old), wait('recent', now - 2 * day),
    wait('wake', old, { timeoutAt: now + day }), wait('woken', old, { timeoutAt: now - day }),
    wait('command', old, { waitingFor: 'exec', waitExecIds: ['e1'] }),
    wait('question', old, { waitingFor: 'question' }, { questions: { open: 1 } }),
    { id: 'approval', lastMessageTime: old, runtimeState: runtime('running-tool', { awaitingApproval: true }) },
  ]
  const shown = ['recent', 'wake', 'command', 'question', 'approval']
  assert.deepEqual(statusBarWaiting(sessions).map(session => session.id), shown)
  assert.deepEqual(sessions.filter(session => matchesArchitectureStatus(session, 'waiting')).map(session => session.id), shown)
  // Its own row still says that it waits.
  assert.equal(getSessionRuntimeSummary(sessions[0]), 'Waiting for a session reply')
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
