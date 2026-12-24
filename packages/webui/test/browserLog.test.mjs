import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

// The download helper pulls in the app; the tests only format lines.
const noDownload = { name: 'no-download', setup: esbuild => {
  esbuild.onResolve({ filter: /downloadShared$/ }, () => ({ path: 'download', namespace: 'stub' }))
  esbuild.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export function triggerBrowserDownload() {}' }))
} }

async function load(entry) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: [noDownload],
  })
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))
}

const { redact, formatArguments, cleanMessage, MAX_MESSAGE_CHARS } = await load('../src/browserLog/format.ts')
const { LogRing, createRecorder, entryBytes, storageName } = await load('../src/browserLog/recorder.ts')
const { formatLogLine, mergeChunks } = await load('../src/browserLog/client.ts')
const { installHttpDiagnostics } = await load('../src/httpDiagnostics.ts')

const entry = (n, size = 100) => ({ t: n, l: 'info', s: 'console', m: String(n).padEnd(size, '.'), n })

test('the ring stays within its byte limit and drops the oldest first', () => {
  const limit = entryBytes(entry(0)) * 10
  const ring = new LogRing(limit)
  for (let index = 0; index < 5000; index++) ring.push(entry(index))
  assert(ring.bytes <= limit)
  assert.deepEqual(ring.values().map(item => item.n), [4990, 4991, 4992, 4993, 4994, 4995, 4996, 4997, 4998, 4999])
})

test('long values are cut and say how much is missing', () => {
  assert.match(formatArguments(['x'.repeat(5000)]), /^x{2000}… \[truncated 3000 chars\]$/)
  const huge = cleanMessage('y '.repeat(100_000))
  assert(huge.length < MAX_MESSAGE_CHARS + 60)
  assert.match(huge, /\[truncated \d+ chars\]$/)
})

test('credentials are removed from text and URLs', () => {
  const plain = 'plainvalue12345'
  for (const text of [
    `Authorization: Bearer ${plain}`,
    `GET /api/download?path=a.txt&token=${plain}`,
    `https://host/x?sig=${plain}&page=2`,
    `https://host/#access_token=${plain}`,
    `https://host/?ticket=${plain}`,
    `https://user:${plain}@host/repo`,
    `{"password":"${plain}"}`,
    `api_key: ${plain}`,
    `foxwarm_token=${plain}`,
  ]) assert(!redact(text).includes(plain), text + ' -> ' + redact(text))
  assert.equal(redact('https://host/x?sig=abc123&page=2'), 'https://host/x?sig=[redacted]&page=2')
  // Assembled here, so no token-shaped literal is committed.
  for (const shape of ['sk-' + 'a1'.repeat(12), 'ghp_' + 'a1'.repeat(16), 'ab12'.repeat(16), 'aB3x'.repeat(12)]) assert.equal(redact(`key ${shape} end`), 'key [redacted] end')
  assert.equal(redact('the sign-in was my-instance-pass', ['my-instance-pass']), 'the sign-in was [redacted]')
  assert.equal(redact('[DELETE] Token: present'), '[DELETE] Token: present')
  assert.equal(redact('GET /assets/ManagementRuntime-Dk3abc.js 404'), 'GET /assets/ManagementRuntime-Dk3abc.js 404')
})

test('trace IDs stay, other long hex and the sign-in do not', () => {
  // Generated here, so no token-shaped literal is committed.
  const id = randomBytes(16).toString('hex')
  for (const text of [`GET /api/x 500 12ms trace=${id}`, `trace=${id}`, formatArguments([{ traceId: id }])]) assert.equal(redact(text), text)
  for (const text of [id, `key ${id}`, `traceId=${id}`, `spanId: "${id}"`, `subtrace=${id}`, `trace=${id}${id}`, `trace=${id.repeat(2).slice(0, 40)}`, `token=${id}`]) {
    assert(!redact(text).includes(id.slice(0, 32)), text + ' -> ' + redact(text))
  }
  assert.equal(redact(`trace=${id} then ${id}`), `trace=${id} then [redacted]`)
  assert.equal(redact(`trace=${id} {traceId: "${id}"}`, [id]), 'trace=[redacted] {traceId: "[redacted]"}')
})

test('the downloaded lines of a failed request keep its trace ID', async t => {
  const id = randomBytes(16).toString('hex'), log = createRecorder({ kind: 'main', indexedDB: null })
  const globals = { window: { fetch: async () => new Response('{}', { status: 500, headers: { 'X-Foxwarm-Trace-Id': id } }) },
    location: { origin: 'https://host.invalid' }, document: { baseURI: 'https://host.invalid/' }, PerformanceObserver: undefined }
  const before = Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  t.after(() => { for (const [name, descriptor] of before) if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name] })
  for (const [name, value] of Object.entries(globals)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  t.mock.method(console, 'warn', (...args) => log.record('warn', 'console', formatArguments(args)))
  installHttpDiagnostics('/api')
  await globalThis.window.fetch('/api/sessions')
  const file = mergeChunks(await log.read()).map(formatLogLine).join('\n')
  assert(file.includes(`ms trace=${id} {`) && file.includes(`traceId: "${id}"}`), file)
})

test('objects keep their shape without secrets or contents', () => {
  const circular = { name: 'x' }
  circular.self = circular
  assert.equal(formatArguments([{ password: 'hunter2hunter2', content: 'a message', parts: [1, 2], error: 'Not found' }]),
    '{password: [redacted], content: [omitted 9 chars], parts: [omitted 2 items], error: "Not found"}')
  assert.equal(formatArguments([circular]), '{name: "x", self: [circular]}')
  assert.equal(formatArguments(['%s failed after %d tries', 'upload', 3]), 'upload failed after 3 tries')
  const error = new Error('boom')
  assert.match(formatArguments(['Failed:', error]), /^Failed: Error: boom\n\s+at /)
  const hostile = { get value() { throw new Error('no') }, ok: 1 }
  assert.equal(formatArguments([hostile]), '[unreadable]')
})

test('without storage the recorder keeps a bounded log in memory and never throws', async () => {
  const log = createRecorder({ kind: 'main', page: 'aaaa', maxBytes: 2000, indexedDB: null, knownSecrets: () => { throw new Error('no cookie') } })
  log.record('info', 'console', 'lost to the failing secret reader')
  for (let index = 0; index < 100; index++) log.record('info', 'console', 'entry ' + index)
  let notified = 0
  log.subscribe(() => { notified++; throw new Error('viewer') })
  log.record('warn', 'console', 'last')
  assert.equal(notified, 1)
  const [chunk] = await log.read()
  assert(chunk.entries.reduce((sum, item) => sum + entryBytes(item), 0) <= 2000)
  assert.equal(chunk.entries.at(-1).m, 'last')
  await log.clear()
  assert.deepEqual(await log.read(), [])
  await log.clear(true)
  log.record('info', 'console', 'after sign-out')
  assert.deepEqual(await log.read(), [], 'a signed-out page records nothing')
})

test('each deployment path has its own storage', () => {
  assert.equal(storageName('/'), 'foxwarm-browser-log')
  assert.equal(storageName('/preview-enter'), 'foxwarm-browser-log')
  assert.equal(storageName('/one/'), 'foxwarm-browser-log/one')
  assert.notEqual(storageName('/one/'), storageName('/two/'))
})

test('another page signing out ends recording and reading here', async () => {
  const channel = { postMessage() {}, onmessage: null }
  const log = createRecorder({ kind: 'main', indexedDB: null, channel })
  const seen = []
  log.subscribe(cleared => seen.push(cleared))
  log.record('info', 'console', 'before')
  channel.onmessage({ data: { type: 'cleared', stop: false } })
  log.record('info', 'console', 'after a clear')
  assert.equal((await log.read())[0].entries.length, 1)
  channel.onmessage({ data: { type: 'cleared', stop: true } })
  log.record('info', 'console', 'after signing out')
  assert.deepEqual(await log.read(), [])
  assert.deepEqual(seen.filter(Boolean), [true, true])
})

test('writing ten thousand entries stays cheap', () => {
  const log = createRecorder({ kind: 'main', indexedDB: null })
  const started = performance.now()
  for (let index = 0; index < 10_000; index++) log.record('info', 'console', `request ${index} to https://host/api/sessions/main?limit=20 finished in 35 ms`)
  const elapsed = performance.now() - started
  console.log(`10000 entries: ${elapsed.toFixed(0)} ms`)
  assert(elapsed < 3000)
})
