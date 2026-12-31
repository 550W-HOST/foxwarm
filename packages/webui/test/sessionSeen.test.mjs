// When the Session list marks a result as new for this viewer.
import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

globalThis.window ??= {
  location: { pathname: '/', origin: 'http://localhost', href: 'http://localhost/', search: '', hash: '' },
  setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {},
}
const result = await build({ entryPoints: [new URL('../src/sessionSeen.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', target: 'node20', write: false, logLevel: 'silent', external: ['react'] })
const code = result.outputFiles[0].text.replace(/from\s*["']react["']/g, `from ${JSON.stringify(import.meta.resolve('react'))}`)
const { hasNewResult, mergeSeen } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

const idle = { state: 'idle', busy: false, queueLength: 0 }
const session = (extra = {}) => ({ id: 'report', lastResultAt: 200, runtimeState: idle, ...extra })
const results = { since: 100, seen: {} }

test('a result is new until it is seen, and never from before the first visit', () => {
  assert.equal(hasNewResult(session(), results), true)
  assert.equal(hasNewResult(session(), null), false, 'nothing is marked before the seen results load')
  assert.equal(hasNewResult(session({ lastResultAt: undefined }), results), false, 'a Session from before the upgrade')
  assert.equal(hasNewResult(session({ lastResultAt: 90 }), results), false)
  const seen = mergeSeen(results, { report: 200 })
  assert.equal(hasNewResult(session(), seen), false)
  assert.equal(hasNewResult(session({ lastResultAt: 300 }), seen), true, 'a later result is new again')
  assert.equal(mergeSeen(seen, { report: 150 }), seen, 'a mark only moves forward')
})

test('a more pressing mark comes first', () => {
  for (const extra of [
    { runtimeState: { ...idle, state: 'requesting-model', busy: true } },
    { runtimeState: { ...idle, state: 'waiting', waiting: { waitingFor: 'input' } } },
    { runtimeState: { ...idle, state: 'llm-failed' } },
    { questions: { open: 1 } },
    { archived: true },
  ]) assert.equal(hasNewResult(session(extra), results), false, JSON.stringify(extra))
})

test('a renamed Session keeps what was seen under its former ID', () => {
  const seen = mergeSeen(results, { report: 200 })
  const renamed = session({ id: 'weekly', aliases: ['report'] })
  assert.equal(hasNewResult(renamed, seen), false)
  assert.equal(hasNewResult({ ...renamed, lastResultAt: 300 }, seen), true)
})
