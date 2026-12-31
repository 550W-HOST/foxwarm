import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

const bundle = await build({ entryPoints: [new URL('../src/connectionNeed.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
const { findConnectionNeed } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

const user = text => ({ role: 'user', parts: [{ text }] })
const said = text => ({ role: 'model', parts: [{ text }] })
const event = { role: 'user', parts: [{ system: '<foxwarm-system kind="event" type="timer">Check</foxwarm-system>' }] }
const list = (id, response) => ({ role: 'tool', parts: [{ functionResponse: { name: 'ctl', tool_use_id: id, response: { provider: 'cloudflare', ...response } } }] })
const none = id => list(id, { connections: [], reason: 'none' })

test('the card follows the turn of the latest result and knows whether anything is left to continue', () => {
  assert.deepEqual(findConnectionNeed([user('publish'), none('a'), said('stopped'), event], true), { provider: 'cloudflare', key: 'connection:a', endIndex: 3, answered: false })
  assert.deepEqual(findConnectionNeed([user('publish'), none('a'), said('stopped'), user('later'), said('ok')], true), { provider: 'cloudflare', key: 'connection:a', endIndex: 2, answered: true })
  assert.equal(findConnectionNeed([user('publish'), none('a'), user('again'), none('b')], true).key, 'connection:b')
  assert.equal(findConnectionNeed([none('a'), list('b', { connections: [{ id: 'c' }] })], true).answered, true)
})

test('a working fallback to another service replaces a missing connection within the same turn', () => {
  const github = list('b', { provider: 'github', connections: [{ id: 'g' }] })
  assert.equal(findConnectionNeed([none('a'), github, said('done')], true), null)
  assert.equal(findConnectionNeed([{ role: 'tool', parts: [...none('a').parts, ...github.parts] }], true), null)
  assert.equal(findConnectionNeed([none('a'), user('next'), github], true).answered, true)
})

test('an available service does not hide a failed command on another service', () => {
  const failed = { role: 'tool', parts: [{ functionResponse: { name: 'functions.exec', tool_use_id: 'a',
    response: { provider: 'github', code: 'connection_unavailable', reason: 'paused', repositoryId: '31' } } }] }
  const fallback = list('b', { connections: [{ id: 'c' }] })
  assert.deepEqual(findConnectionNeed([failed, fallback], true), {
    provider: 'github', repositoryId: '31', key: 'connection:a', endIndex: 1, answered: false,
  })
})

test('a window that stops before the latest message offers nothing to continue and never ends the turn early', () => {
  assert.equal(findConnectionNeed([user('publish'), none('a'), said('stopped')], false), null)
  assert.deepEqual(findConnectionNeed([user('publish'), none('a'), said('stopped'), user('later')], false), { provider: 'cloudflare', key: 'connection:a', endIndex: 2, answered: true })
})
