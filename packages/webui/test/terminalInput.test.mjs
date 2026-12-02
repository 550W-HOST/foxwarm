import assert from 'node:assert/strict'
import test from 'node:test'
import xterm from '@xterm/xterm'
import { build } from 'esbuild'

const result = await build({ entryPoints: [new URL('../src/terminalInput.ts', import.meta.url).pathname], bundle: true, platform: 'node', format: 'esm', write: false })
const { attachTerminalInput, replayTerminalBacklog } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)

function fixture(t) {
  const term = new xterm.Terminal()
  t.after(() => term.dispose())
  const sent = []
  const socket = { readyState: WebSocket.OPEN, send: raw => sent.push(JSON.parse(raw).data) }
  return { term, sent, socket }
}

test('user input survives the scheduled replay, but only live cursor queries receive a reply', async t => {
  const { term, sent, socket } = fixture(t)
  let parsing = false
  const input = attachTerminalInput(term, () => parsing, assert.fail)
  const replayed = new Promise(resolve => replayTerminalBacklog(term, 'old\x1b[6n', value => { parsing = value }, () => {
    assert.ok(input.connect(socket))
    resolve()
  }))
  // write() is scheduled on a fresh xterm. These are real xterm input events before its parser runs.
  term.input('a', true)
  term.input('β', true)
  assert.deepEqual(sent, [])
  await replayed
  term.input('c', true)
  await new Promise(resolve => term.write('\x1b[6n', resolve))
  assert.deepEqual(sent, ['aβ', 'c', '\x1b[1;4R'])
})

test('an abandoned attach never sends its buffer, including on a later reconnect', t => {
  const { term, sent, socket } = fixture(t)
  const first = attachTerminalInput(term, () => false, assert.fail)
  term.input('abandoned\r')
  first.failAttach()
  term.input('disconnected\r')
  const next = attachTerminalInput(term, () => false, assert.fail)
  term.input('retry\r')
  assert.equal(first.connect(socket), false)
  assert.ok(next.connect(socket))
  next.failAttach() // a live remote PTY can report an individual operation error
  term.input('live\r')
  assert.deepEqual(sent, ['retry\r', 'live\r'])
})

test('overflow drops the entire pending batch without executing a partial command', t => {
  const { term, sent, socket } = fixture(t)
  let overflow = 0
  const input = attachTerminalInput(term, () => false, () => overflow++)
  term.input('x'.repeat(16 * 1024))
  assert.equal(overflow, 0)
  term.input('y')
  term.input('\r')
  assert.equal(overflow, 1)
  assert.ok(input.connect(socket))
  term.input('fresh\r')
  assert.deepEqual(sent, ['fresh\r'])
})
