import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const source = await readFile(new URL('../src/httpDiagnostics.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText

test('API diagnostics join body completion to headers, omit queries, and skip cancelled and streaming requests', async () => {
  let observe, now = 0
  const warnings = [], origin = 'https://host.invalid', exports = {}
  const window = { fetch: async (url, init) => {
    init?.signal?.throwIfAborted()
    now += 250
    if (url.includes('cut')) return new Response(new ReadableStream({ start(controller) { controller.error(new Error('cut')) } }))
    return new Response('body', { status: url.includes('failure') ? 403 : 200, headers: {
      'X-Foxwarm-Trace-Id': String(now), 'Server-Timing': 'server;dur=123.4, build;dur=100',
      'Content-Type': url.includes('feed') ? 'text/event-stream' : 'application/json',
    } })
  } }
  runInNewContext(js, { exports, window, location: { origin }, document: { baseURI: origin },
    URL, Request, FormData, Blob, ReadableStream, DOMException, performance: { now: () => now },
    PerformanceObserver: class { constructor(callback) { observe = callback } observe() {} },
    setTimeout, clearTimeout, console: { warn: (...args) => warnings.push(args) } })
  exports.installHttpDiagnostics('/prefix/api')
  const url = '/prefix/api/list?token=hidden'
  const complete = (path, startTime, duration) => observe({ getEntries: () => [{
    name: origin + path, startTime, initiatorType: 'fetch', requestStart: startTime + 20,
    responseStart: startTime + 200, responseEnd: startTime + duration,
  }] })
  const response = await window.fetch(url, { method: 'POST' })
  assert.equal(await response.text(), 'body')
  await window.fetch(url)
  complete(url, 250, 280)
  complete(url, 0, 1200)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0][0], /POST .*200 .*trace=250/)
  assert.doesNotMatch(JSON.stringify(warnings), /hidden/)
  assert.equal(warnings[0][1].serverMs, 123.4)
  assert.equal(warnings[0][1].downloadMs, 1000)
  assert.equal(warnings[0][1].queueAndConnectMs, 20)
  await window.fetch('/prefix/api/failure')
  complete('/prefix/api/failure', 500, 300)
  assert.match(warnings[1][0], /403/)
  await window.fetch('/prefix/api/feed')
  complete('/prefix/api/feed', 750, 9000)
  await assert.rejects(window.fetch(url, { signal: AbortSignal.abort() }), { name: 'AbortError' })
  assert.equal(warnings.length, 2)
  const deadline = AbortSignal.abort(new DOMException('History deadline', 'TimeoutError'))
  await assert.rejects(window.fetch(url, { signal: deadline }), { name: 'TimeoutError' })
  assert.match(warnings[2][0], /timeout/)
  await assert.rejects((await window.fetch('/prefix/api/setup/secrets/cut')).text(), /cut/)
  assert.match(warnings[3][0], /body interrupted/)
  assert.doesNotMatch(JSON.stringify(warnings[3]), /cut/)
})

test('a 404 that only says this is no Cloud space is logged only when it was slow', async () => {
  let now = 0, delay = 10
  const warnings = [], timers = [], origin = 'https://host.invalid', exports = {}
  const window = { fetch: async () => { now += delay; return new Response('missing', { status: 404 }) } }
  runInNewContext(js, { exports, window, location: { origin }, document: { baseURI: origin + '/prefix/' },
    URL, Request, FormData, Blob, ReadableStream, DOMException, performance: { now: () => now },
    PerformanceObserver: class { observe() {} },
    setTimeout: callback => timers.push(callback), clearTimeout: () => {}, console: { warn: (...args) => warnings.push(args[0]) } })
  exports.installHttpDiagnostics('/prefix/api')
  // Nobody reads these bodies; the fallback timer settles them a second later.
  const settle = () => { now += 1000; timers.splice(0).forEach(callback => callback()) }
  await window.fetch('./api/auth/methods')
  await window.fetch('/prefix/api/platform-usage')
  settle()
  assert.deepEqual(warnings, [])
  await window.fetch('/prefix/api/sessions/platform-usage')
  settle()
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /sessions\/platform-usage 404 /)
  delay = 1500
  await window.fetch('./api/auth/methods')
  await window.fetch('/prefix/api/platform-usage')
  settle()
  assert.equal(warnings.length, 3)
  assert.match(warnings[1], /auth\/methods 404 1500ms/)
  assert.match(warnings[2], /platform-usage 404 1500ms/)
})
